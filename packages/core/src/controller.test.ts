import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type {
  CodingHostBridge,
  GatewayToCompanionMessage,
  HostEventCallbacks,
  HostWorkspaceStatus,
} from "@stepvoice/protocol";
import { VoiceSessionController } from "./controller.js";
import { StepFunRealtimeDriver } from "./drivers/stepfun.js";
import { MockRealtimeDriver } from "./drivers/types.js";

function createFakeHost() {
  const listeners = new Set<HostEventCallbacks>();
  const sentMessages: Array<{ text: string; deliverAs: "steer" | "followUp" }> = [];
  const notifications: string[] = [];
  const statusHistory: Array<string | undefined> = [];
  let abortedCount = 0;

  const status: HostWorkspaceStatus = {
    cwd: "d:\\stepvoice",
    mode: "tui",
    modelId: "step-5",
    thinkingLevel: "medium",
    isBusy: false,
    isBlockedByDialog: false,
    isCompacting: false,
    activeTool: null,
    recentFiles: [],
  };

  const host: CodingHostBridge = {
    getStatus: () => ({ ...status }),
    async resolveStepFunAuth() {
      return {
        providerId: "step",
        apiKey: "test-key-never-leak",
        baseUrl: "https://api.stepfun.com/v1",
        source: "stepcode-registry",
      };
    },
    async sendUserMessage(text, options) {
      sentMessages.push({ text, deliverAs: options.deliverAs });
      return { accepted: true };
    },
    async abortCurrentTurn() {
      abortedCount++;
      status.isBusy = false;
      return { aborted: true };
    },
    setStatusBar(text) {
      statusHistory.push(text);
    },
    setWidgetLines() {},
    notify(msg) {
      notifications.push(msg);
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  return {
    host,
    status,
    sentMessages,
    notifications,
    statusHistory,
    getAbortedCount: () => abortedCount,
    emitAgentStart: (p: string) => listeners.forEach((l) => l.onAgentStart?.(p)),
    emitToolStart: (t: string) => listeners.forEach((l) => l.onToolStart?.(t)),
    emitAgentSettled: (txt: string) => listeners.forEach((l) => l.onAgentSettled?.(txt)),
    emitDecision: (req: Parameters<NonNullable<HostEventCallbacks["onDecision"]>>[0]) =>
      listeners.forEach((l) => l.onDecision?.(req)),
  };
}

test("VoiceSessionController handles dispatch_task, mid-run steer, barge-in truncate, approval, and agent_settled", async () => {
  const fake = createFakeHost();
  const driver = new MockRealtimeDriver();
  const outbound: GatewayToCompanionMessage[] = [];

  const controller = new VoiceSessionController({
    host: fake.host,
    config: { idleTimeoutSeconds: 0 },
    driverFactory: () => driver,
  });
  controller.onCompanionOutbound((m) => outbound.push(m));

  await controller.start();
  assert.equal(controller.getSnapshot().state, "LISTENING");

  // 1. Idle dispatch_task -> followUp
  driver.emitFunctionCall({
    callId: "call_1",
    name: "dispatch_task",
    argumentsJson: JSON.stringify({ prompt: "Add JWT expiry tests" }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(fake.sentMessages[0], { text: "Add JWT expiry tests", deliverAs: "followUp" });
  assert.equal(controller.getSnapshot().state, "DELEGATING");

  // 2. Busy mid-run steer
  fake.status.isBusy = true;
  driver.emitFunctionCall({
    callId: "call_2",
    name: "dispatch_task",
    argumentsJson: JSON.stringify({ prompt: "Also cover refresh tokens", mode: "auto" }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(fake.sentMessages[1], { text: "Also cover refresh tokens", deliverAs: "steer" });

  // 3. Speaking + exact playedMs + Barge-in -> audio.clear + cancelResponse + truncateAssistantItem
  driver.emitAudioDelta("item_abc", Buffer.from([1, 2, 3, 4]).toString("base64"));
  assert.equal(controller.getSnapshot().state, "SPEAKING");
  controller.handleCompanionMessage({ type: "audio.played", itemId: "item_abc", playedMs: 420 });
  driver.emitSpeechStarted();

  assert.ok(outbound.some((m) => m.type === "audio.clear" && m.reason === "barge_in"));
  assert.ok(driver.sentCalls.some((c) => c.method === "cancelResponse"));
  assert.ok(
    driver.sentCalls.some(
      (c) => c.method === "truncateAssistantItem" && c.args[0] === "item_abc" && c.args[1] === 420,
    ),
  );
  assert.equal(controller.getSnapshot().state, "LISTENING");

  // 4. First-Wins approval mirrored & resolved by voice tool
  const ac = new AbortController();
  let picked = "";
  fake.emitDecision({
    title: "Run npm test?",
    message: "Executes test suite",
    options: ["Allow", "Cancel"],
    signal: ac.signal,
    choose: (o) => {
      picked = o;
    },
  });
  const activeApproval = controller.getSnapshot().pendingApproval;
  assert.ok(activeApproval);
  driver.emitFunctionCall({
    callId: "call_3",
    name: "resolve_approval",
    argumentsJson: JSON.stringify({ token: activeApproval.token, choiceIndex: 0 }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(picked, "Allow");
  assert.equal(controller.getSnapshot().pendingApproval, null);

  // 5. agent_settled distills reply & injects spoken summary
  fake.status.isBusy = false;
  fake.emitAgentSettled("Done!\n```ts\nconst x = 1;\n```\nAll 5 tests passed.");
  const settledInject = driver.sentCalls.find(
    (c) => c.method === "injectSystemNote" && String(c.args[0]).includes("Step Code 任务已完成"),
  );
  assert.ok(settledInject);
  assert.ok(!String(settledInject.args[0]).includes("const x = 1"));

  await controller.stop();
  assert.equal(controller.getSnapshot().state, "OFF");
});

test("StepFunRealtimeDriver sends Authorization header, nested function tools, waits for session.updated ACK, and flushes queued audio", async () => {
  const receivedFrames: Array<Record<string, unknown>> = [];
  let seenAuthHeader = "";

  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws, req) => {
    seenAuthHeader = String(req.headers.authorization ?? "");
    ws.send(JSON.stringify({ type: "session.created", session: { id: "sf_sess_1" } }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      receivedFrames.push(msg);
      if (msg.type === "session.update") {
        // Verify StepFun's required nested function tool schema
        const session = msg.session as { tools?: Array<{ type?: string; function?: { name?: string } }> };
        if (!session.tools?.[0]?.function?.name) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: { code: 400, message: "session.tools[0].function.name missing" },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ type: "session.updated", session: { id: "sf_sess_1" } }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  let readySessionId = "";
  const driver = new StepFunRealtimeDriver({
    wsUrl: `ws://127.0.0.1:${port}/v1/realtime?model=stepaudio-3-realtime`,
    apiKey: "sk-step-secret-123",
  });

  await driver.connect(
    {
      modalities: ["text", "audio"],
      instructions: "test",
      voice: "qingchunshaonv",
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      turn_detection: { type: "server_vad", threshold: 0.5, prefix_padding_ms: 350, silence_duration_ms: 650 },
      tools: [
        {
          type: "function",
          name: "dispatch_task",
          description: "Dispatch task to Step Code",
          parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        },
      ],
      tool_choice: "auto",
    },
    {
      onSessionReady: (id) => {
        readySessionId = id ?? "";
      },
    },
  );

  driver.commitAudioAndRespond(); // No audio appended yet -> must NOT send empty commit!
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!receivedFrames.some((f) => f.type === "input_audio_buffer.commit"));

  driver.appendAudio("AQIDBA==");
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(seenAuthHeader, "Bearer sk-step-secret-123");
  assert.equal(readySessionId, "sf_sess_1");
  const updateFrame = receivedFrames.find((f) => f.type === "session.update") as {
    session?: { tools?: Array<{ type: string; function?: { name: string } }> };
  };
  assert.equal(updateFrame?.session?.tools?.[0]?.function?.name, "dispatch_task");
  const types = receivedFrames.map((f) => f.type);
  assert.ok(types.indexOf("input_audio_buffer.append") > types.indexOf("session.update"));

  // Verify injectSystemNote uses role="user" for StepAudio vLLM chat template compatibility
  driver.injectSystemNote("[系统同步] 测试完成", false);
  await new Promise((r) => setTimeout(r, 30));
  const injectedItem = receivedFrames.find((f) => f.type === "conversation.item.create") as {
    item?: { role?: string };
  };
  assert.equal(injectedItem?.item?.role, "user");

  await driver.disconnect();
  for (const c of wss.clients) c.terminate();
  wss.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("StepFunRealtimeDriver rejects connect() immediately when server returns error on session.update", async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "session.created", session: { id: "sf_err" } }));
    ws.on("message", () => {
      ws.send(JSON.stringify({ type: "error", error: { code: 400, message: "bad session param" } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  const driver = new StepFunRealtimeDriver({
    wsUrl: `ws://127.0.0.1:${port}/v1/realtime?model=stepaudio-3-realtime`,
    apiKey: "sk-test",
  });

  await assert.rejects(
    driver.connect(
      {
        modalities: ["text", "audio"],
        instructions: "test",
        voice: "qingchunshaonv",
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        turn_detection: null,
        tools: [],
        tool_choice: "auto",
      },
      {},
    ),
    /bad session param/,
  );

  for (const c of wss.clients) c.terminate();
  wss.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
