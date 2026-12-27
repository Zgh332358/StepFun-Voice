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
    // 1. Missing token -> 401
    const unauth = await httpGet(info.port, "/");
    assert.equal(unauth.status, 401);

    // 2. Evil Origin -> 403
    const evilOrigin = await httpGet(info.port, `/?token=${info.token}`, {
      Origin: "https://evil.example.com",
    });
    assert.equal(evilOrigin.status, 403);

    // 3. Valid request -> serves single-file zero-CDN capsule with AEC & zero secret leakage
    const ok = await httpGet(info.port, `/?token=${info.token}`);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.includes("echoCancellation: true"));
    assert.ok(ok.body.includes("stepvoice-playout-processor"));
    assert.ok(!ok.body.includes("TOP_SECRET_KEY_XYZ"));
    assert.ok(!ok.body.includes("https://cdn"));

    // 4. WebSocket round-trip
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
