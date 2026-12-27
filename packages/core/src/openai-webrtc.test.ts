import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import WebSocket from "ws";
import type { CodingHostBridge } from "@stepvoice/protocol";
import { resolveCompatAuth, resolveOpenAIAuth } from "./auth.js";
import { VoiceSessionController } from "./controller.js";
import { OpenAIWebRTCDriver } from "./drivers/openai-webrtc.js";
import { LocalVoiceGateway } from "./gateway.js";

test("resolveOpenAIAuth and resolveCompatAuth resolve credentials from Step Code registry and env", async () => {
  const oai = await resolveOpenAIAuth({
    env: {},
    modelRegistry: {
      async getProviderAuth(p) {
        if (p === "openai") return { auth: { apiKey: "sk-oai-from-stepcode", baseUrl: "https://api.openai.com/v1" } };
        return undefined;
      },
    },
  });
  assert.equal(oai?.apiKey, "sk-oai-from-stepcode");
  assert.equal(oai?.source, "stepcode-registry");

  const compat = await resolveCompatAuth({
    env: { STEPVOICE_COMPAT_WS_URL: "ws://127.0.0.1:8765/v1/realtime" },
  });
  assert.equal(compat?.baseUrl, "ws://127.0.0.1:8765/v1/realtime");
  assert.equal(compat?.apiKey, "local-no-auth");
});

test("OpenAIWebRTCDriver exchanges multipart SDP for openai and JSON + Instant Connect for openai-live", async () => {
  const seenRequests: Array<{ url: string; auth: string; contentType: string }> = [];
  const dcSent: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenRequests.push({
      url,
      auth: headers.get("authorization") ?? "",
      contentType: headers.get("content-type") ?? "",
    });
    if (url.endsWith("/realtime/calls")) {
      return new Response("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=realtime-answer\r\n", {
        status: 201,
        headers: { "Content-Type": "application/sdp" },
      });
    }
    if (url.endsWith("/live/connections")) {
      return new Response(
        JSON.stringify({
          id: "conn_instant_1",
          sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=instant-answer\r\n",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ id: "sess_live_1", sdp: "v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\ns=live-answer\r\n" }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );
  };

  // 1. Standard OpenAI Realtime
  const rtDriver = new OpenAIWebRTCDriver({
    variant: "openai",
    model: "gpt-realtime",
    apiKey: "sk-test-openai",
    sendDataChannelEvent: (p) => dcSent.push(p),
    fetchFn: mockFetch,
  });
  await rtDriver.connect(
    {
      modalities: ["text", "audio"],
      instructions: "test",
      voice: "marin",
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      turn_detection: null,
      tools: [],
      tool_choice: "auto",
    },
    {},
  );
  const rtAns = await rtDriver.exchangeSdp("v=0\r\ns=offer\r\n");
  assert.ok(rtAns.answerSdp.includes("realtime-answer"));
  assert.equal(seenRequests[0]?.auth, "Bearer sk-test-openai");
  assert.ok(seenRequests[0]?.url.endsWith("/v1/realtime/calls"));

  // 2. OpenAI Live with Instant Connect pre-warm ticket
  const liveDriver = new OpenAIWebRTCDriver({
    variant: "openai-live",
    model: "gpt-live-1.2",
    apiKey: "sk-test-live",
    sendDataChannelEvent: (p) => dcSent.push(p),
    fetchFn: mockFetch,
  });
  await liveDriver.connect(
    {
      modalities: ["text", "audio"],
      instructions: "test",
      voice: "marin",
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      turn_detection: null,
      tools: [],
      tool_choice: "auto",
    },
    {},
  );
  const prep = await liveDriver.prepareInstantConnection("v=0\r\ns=pre-offer\r\n");
  assert.equal(prep.connectionId, "conn_instant_1");

  // exchangeSdp consumes prepared ticket without a second HTTP call
  const countBefore = seenRequests.length;
  const liveAns = await liveDriver.exchangeSdp("v=0\r\ns=pre-offer\r\n");
  assert.equal(seenRequests.length, countBefore);
  assert.ok(liveAns.answerSdp.includes("instant-answer"));
  assert.equal(liveAns.connectionId, "conn_instant_1");
});

test("LocalVoiceGateway proxies POST /webrtc/sdp and bridges oai-events DataChannel tool calls", async () => {
  const dispatched: string[] = [];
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
    async resolveProviderAuth() {
      return { providerId: "openai", apiKey: "sk-never-in-browser", source: "env" };
    },
    async sendUserMessage(text) {
      dispatched.push(text);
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

  let createdDriver: OpenAIWebRTCDriver | null = null;
  const controller = new VoiceSessionController({
    host,
    config: { provider: "openai", idleTimeoutSeconds: 0 },
    driverFactory: ({ config, apiKey }) => {
      createdDriver = new OpenAIWebRTCDriver({
        variant: "openai",
        model: config.model,
        apiKey,
        sendDataChannelEvent: (payload) => {
          // Verified via controller outbound listener below
          void payload;
        },
        fetchFn: async () =>
          new Response("v=0\r\ns=proxied-answer\r\n", {
            status: 201,
            headers: { "Content-Type": "application/sdp" },
          }),
      });
      return createdDriver;
    },
  });

  const gateway = new LocalVoiceGateway(controller);
  const info = await gateway.start(0);
  await controller.start();

  try {
    // 1. POST /webrtc/sdp proxies offer -> answer SDP server-side
    const sdpResp = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: info.port,
          path: `/webrtc/sdp?token=${info.token}`,
          method: "POST",
          headers: { "Content-Type": "application/sdp", Connection: "close" },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end("v=0\r\ns=browser-offer\r\n");
    });
    assert.equal(sdpResp.status, 200);
    assert.ok(sdpResp.body.includes("proxied-answer"));

    // 2. Capsule WS relays webrtc.connected + oai-events tool call into Step Code
    const ws = new WebSocket(info.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "webrtc.connected" }));
    ws.send(
      JSON.stringify({
        type: "webrtc.dc_event",
        event: {
          type: "response.function_call_arguments.done",
          call_id: "oai_call_1",
          name: "dispatch_task",
          arguments: JSON.stringify({ prompt: "Refactor router middleware" }),
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(dispatched, ["Refactor router middleware"]);
    assert.equal(controller.getSnapshot().transportMedia, "webrtc");
    ws.close();
  } finally {
    await controller.stop();
    await gateway.stop();
  }
});
