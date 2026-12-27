import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import WebSocket from "ws";
import type { CodingHostBridge } from "@stepvoice/protocol";
import { CompanionPairingManager } from "./companion.js";
import { VoiceSessionController } from "./controller.js";
import { MockRealtimeDriver } from "./drivers/types.js";
import { StepCodeRpcBridge } from "./rpc-bridge.js";
import { HeadlessSidecarBridge } from "./sidecar.js";

function httpPostJson(port: number, path: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Connection: "close",
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(data) }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function minimalHost(): CodingHostBridge {
  return {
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
      return { providerId: "step", apiKey: "test", source: "stepcode-registry" };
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
}

test("Tier 3 CompanionPairingManager enforces single-use 6-digit code and bridges ESP32 binary PCM16 + 255B captions", async () => {
  const driver = new MockRealtimeDriver();
  const controller = new VoiceSessionController({
    host: minimalHost(),
    config: { provider: "mock", idleTimeoutSeconds: 0 },
    driverFactory: () => driver,
  });
  await controller.start();

  const companion = new CompanionPairingManager(controller);
  const summary = await companion.start(0);
  const port = Number(new URL(summary.lanUrl).port);

  try {
    assert.match(summary.code, /^\d{6}$/);
    assert.ok(companion.formatTerminalCard().includes(summary.code));

    // 1. Valid claim succeeds & invalidates code immediately
    const claim1 = await httpPostJson(port, "/pair/claim", { code: summary.code });
    assert.equal(claim1.status, 200);
    assert.equal(claim1.json.ok, true);
    const deviceToken: string = claim1.json.token;
    assert.equal(deviceToken.length, 64);

    // 2. Reusing same code fails
    const claim2 = await httpPostJson(port, "/pair/claim", { code: summary.code });
    assert.equal(claim2.status, 401);

    // 3. Connect ESP32 binary PCM16 WebSocket
    const espWs = new WebSocket(`ws://127.0.0.1:${port}/esp32/ws?token=${deviceToken}`);
    const receivedText: any[] = [];
    const receivedBin: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      espWs.once("error", reject);
      espWs.on("message", (raw, isBinary) => {
        if (isBinary) {
          receivedBin.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        } else {
          const parsed = JSON.parse(raw.toString("utf8"));
          receivedText.push(parsed);
          if (parsed.type === "hello") resolve();
        }
      });
    });

    assert.equal(receivedText[0]?.sampleRate, 24000);

    // Send raw 20ms binary PCM16 frame from ESP32 -> forwarded to driver
    espWs.send(Buffer.alloc(960, 0x11), { binary: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(driver.sentCalls.some((c) => c.method === "appendAudio"));

    // Emit audio delta + huge CJK transcript -> ESP32 gets raw binary PCM16 + <=255B UTF-8 caption
    const pcmOut = Buffer.from([10, 20, 30, 40]);
    driver.emitAudioDelta("esp_item_1", pcmOut.toString("base64"));
    driver.emitAssistantTranscript("esp_item_1", "中文超长字幕测试".repeat(40), true);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(receivedBin.some((b) => b.equals(pcmOut)));
    const caption = receivedText.find((m) => m.type === "caption");
    assert.ok(caption);
    assert.ok(Buffer.byteLength(caption.text, "utf8") <= 255);

    espWs.close();
  } finally {
    await companion.stop();
    await controller.stop();
  }
});

test("Tier 2 HeadlessSidecarBridge speaks strict LF JSONL audio/flush protocol with child daemon", async () => {
  const mockSidecarScript = `
    process.stdout.write(JSON.stringify({ type: "ready", sampleRate: 24000, aec: true, device: "mock-mic" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "pcm_in", audioBase64: "AQIDBA==", rms: 0.12 }) + "\\n");
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      buf += c;
      for (const line of buf.split("\\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "flush") {
          process.stdout.write(JSON.stringify({ type: "flushed", itemId: "s_item", playedMs: 280 }) + "\\n");
        }
        if (msg.type === "shutdown") process.exit(0);
      }
      buf = "";
    });
  `;

  const sidecar = new HeadlessSidecarBridge({
    binaryPath: process.execPath,
    args: ["-e", mockSidecarScript],
  });

  const events: string[] = [];
  let flushedMs = -1;

  sidecar.start({
    onReady: (info) => events.push(`ready:${info.sampleRate}:${info.aec}`),
    onPcmIn: (b64) => events.push(`pcm:${b64}`),
    onFlushed: (_id, ms) => {
      flushedMs = ms;
      events.push(`flushed:${ms}`);
    },
  });

  await new Promise((r) => setTimeout(r, 120));
  sidecar.send({ type: "flush" });
  await new Promise((r) => setTimeout(r, 80));
  await sidecar.stop();

  assert.ok(events.includes("ready:24000:true"));
  assert.ok(events.includes("pcm:AQIDBA=="));
  assert.equal(flushedMs, 280);
});

test("StepCodeRpcBridge uses strict LF framing (safe with U+2028) and relays prompt/tool/agent_settled", async () => {
  const mockRpcScript = `
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      buf += c;
      let idx = buf.indexOf("\\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const cmd = JSON.parse(line);
          process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true }) + "\\n");
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "bash" }) + "\\n");
            process.stdout.write(JSON.stringify({
              type: "message_end",
              message: { role: "assistant", content: [{ type: "text", text: "Line1\\u2028Line2 done" }] }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
          }
        }
        idx = buf.indexOf("\\n");
      }
    });
  `;

  const rpc = new StepCodeRpcBridge({
    command: process.execPath,
    rawArgs: ["-e", mockRpcScript],
  });

  const tools: string[] = [];
  let settledText = "";
  rpc.subscribe({
    onToolStart: (t) => tools.push(t),
    onAgentSettled: (txt) => {
      settledText = txt;
    },
  });

  rpc.start();
  try {
    const res = await rpc.sendUserMessage("Run checks", { deliverAs: "followUp" });
    assert.equal(res.accepted, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(tools, ["bash"]);
    assert.equal(settledText, "Line1\u2028Line2 done");
  } finally {
    rpc.stop();
  }
});
