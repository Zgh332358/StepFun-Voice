import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import WebSocket from "ws";
import type { CodingHostBridge } from "@stepvoice/protocol";
import { VoiceSessionController } from "./controller.js";
import { LocalVoiceGateway } from "./gateway.js";

function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: "127.0.0.1", port, path, method: "GET", headers: { Connection: "close", ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("LocalVoiceGateway enforces loopback Host/Origin, 256-bit token auth, and serves offline AEC capsule", async () => {
  const host: CodingHostBridge = {
    getStatus: () => ({
      cwd: "d:\\stepvoice",
      mode: "tui",
      modelId: "step-5",
      thinkingLevel: null,
      isBusy: false,
      isBlockedByDialog: false,
      isCompacting: false,
      activeTool: null,
      recentFiles: [],
    }),
    async resolveStepFunAuth() {
      return { providerId: "step", apiKey: "TOP_SECRET_KEY_XYZ", source: "stepcode-registry" };
    },
    async sendUserMessage() {
      return { accepted: true };
    },
    async abortCurrentTurn() {
      return { aborted: true };
    },
    setStatusBar() {},
    setWidgetLines() {},
    notify() {},
    subscribe: () => () => {},
  };

  const controller = new VoiceSessionController({ host, config: { provider: "mock", idleTimeoutSeconds: 0 } });
  const gateway = new LocalVoiceGateway(controller);
  const info = await gateway.start(0);
  await controller.start();

  try {
    // 1. Explicit wrong token -> 401
    const badTok = await httpGet(info.port, "/?token=invalid");
    assert.equal(badTok.status, 401);

    // 2. Evil Origin or cross-site fetch -> 403
    const evilOrigin = await httpGet(info.port, "/", {
      Origin: "https://evil.example.com",
    });
    assert.equal(evilOrigin.status, 403);
    const crossSite = await httpGet(info.port, "/", {
      "Sec-Fetch-Site": "cross-site",
    });
    assert.equal(crossSite.status, 403);

    // 3. Clean bare loopback GET / -> 200 with injected WS token, AEC, and zero API key leakage
    const ok = await httpGet(info.port, "/");
    assert.equal(ok.status, 200);
    assert.ok(ok.body.includes("window.__STEPVOICE_TOKEN__="));
    assert.ok(ok.body.includes("echoCancellation: true"));
    assert.ok(ok.body.includes("stepvoice-playout-processor"));
    assert.ok(!ok.body.includes("TOP_SECRET_KEY_XYZ"));
    assert.ok(!ok.body.includes("https://cdn"));

    // 4. WebSocket without token -> rejected; with valid token -> connected
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${info.port}/ws`);
        badWs.once("open", () => {
          badWs.close();
          resolve();
        });
        badWs.once("error", reject);
      }),
    );

    const ws = new WebSocket(info.wsUrl);
    const firstMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("message", (d) => resolve(JSON.parse(d.toString("utf8")) as Record<string, unknown>));
    });
    assert.equal(firstMsg.type, "snapshot");
    assert.equal(controller.getSnapshot().companionConnected, true);

    ws.send(JSON.stringify({ type: "control.mute", muted: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(controller.getSnapshot().muted, true);

    ws.close();
  } finally {
    await controller.stop();
    await gateway.stop();
  }
});

test("LocalVoiceGateway multi-client sync routes audio exclusively to role=audio while keeping Ctrl+T monitor synced", async () => {
  const openedExternal: string[] = [];
  const host: CodingHostBridge = {
    getStatus: () => ({
      cwd: "d:\\stepvoice",
      mode: "tui",
      modelId: "step-5",
      thinkingLevel: null,
      isBusy: false,
      isBlockedByDialog: false,
      isCompacting: false,
      activeTool: null,
      recentFiles: [],
    }),
    async resolveStepFunAuth() {
      return null;
    },
    async sendUserMessage() {
      return { accepted: true };
    },
    async abortCurrentTurn() {
      return { aborted: true };
    },
    setStatusBar() {},
    setWidgetLines() {},
    notify() {},
    subscribe: () => () => {},
  };

  const { MockRealtimeDriver } = await import("./drivers/types.js");
  const driver = new MockRealtimeDriver();
  const controller = new VoiceSessionController({
    host,
    config: { provider: "mock", idleTimeoutSeconds: 0 },
    driverFactory: () => driver,
  });
  const gateway = new LocalVoiceGateway(controller, {
    onOpenExternal: (url) => openedExternal.push(url),
  });
  const info = await gateway.start(0);
  await controller.start();

  const monitorMsgs: any[] = [];
  const audioMsgs: any[] = [];

  try {
    const monitorWs = new WebSocket(`${info.wsUrl}&role=monitor`);
    const audioWs = new WebSocket(`${info.wsUrl}&role=audio`);
    await Promise.all([
      new Promise<void>((r) => monitorWs.once("open", () => r())),
      new Promise<void>((r) => audioWs.once("open", () => r())),
    ]);
    monitorWs.on("message", (d) => monitorMsgs.push(JSON.parse(d.toString("utf8"))));
    audioWs.on("message", (d) => audioMsgs.push(JSON.parse(d.toString("utf8"))));

    // Ctrl+T monitor asks to open system browser audio bridge
    monitorWs.send(JSON.stringify({ type: "control.open_external" }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(openedExternal.length, 1);
    assert.ok(openedExternal[0]?.includes("role=audio"));

    // Emit audio + transcript: transcript reaches BOTH, audio reaches ONLY role=audio (no double echo!)
    driver.emitAudioDelta("it_1", "AQIDBA==");
    driver.emitAssistantTranscript("it_1", "同步测试成功", true);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(audioMsgs.some((m) => m.type === "audio.delta"));
    assert.ok(!monitorMsgs.some((m) => m.type === "audio.delta"));
    assert.ok(monitorMsgs.some((m) => m.type === "transcript.assistant" && m.text === "同步测试成功"));
    assert.ok(audioMsgs.some((m) => m.type === "transcript.assistant" && m.text === "同步测试成功"));

    monitorWs.close();
    audioWs.close();
  } finally {
    await controller.stop();
    await gateway.stop();
  }
});
