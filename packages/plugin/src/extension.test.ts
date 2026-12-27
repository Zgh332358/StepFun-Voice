import test from "node:test";
import assert from "node:assert/strict";
import { createStepVoiceExtension } from "./extensions/voice.js";
import type { StepExtensionAPI, StepExtensionContext } from "./step-types.js";

test("Step Code pi-package extension registers /voice, detects Step Plan login, and cleans up on session_shutdown", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: StepExtensionContext) => any>();
  const sentUserMsgs: Array<{ content: unknown; options: unknown }> = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const notices: string[] = [];
  let statusBar: string | undefined;
  let widget: string[] | undefined;

  const mockPi: StepExtensionAPI = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name, opts) {
      commands.set(name, opts.handler);
    },
    sendUserMessage(content, options) {
      sentUserMsgs.push({ content, options });
    },
    appendEntry(customType, data) {
      entries.push({ type: customType, data });
    },
  };

  const mockCtx: StepExtensionContext = {
    cwd: "d:\\stepvoice",
    mode: "tui",
    hasUI: true,
    model: { id: "step-5", provider: "step" },
    thinkingLevel: "medium",
    modelRegistry: {
      async getProviderAuth(provider) {
        if (provider === "step") {
          return { auth: { apiKey: "step-plan-oauth-key", baseUrl: "https://api.stepfun.com/v1" } };
        }
        return undefined;
      },
    },
    ui: {
      notify(msg) {
        notices.push(msg);
      },
      setStatus(_k, txt) {
        statusBar = txt;
      },
      setWidget(_k, lines) {
        widget = lines;
      },
    },
  };

  const ext = createStepVoiceExtension({
    initialConfig: { provider: "mock", idleTimeoutSeconds: 0 },
    disableAutoLaunch: true,
  });
  ext(mockPi);

  const voiceCmd = commands.get("voice");
  assert.ok(voiceCmd, "/voice command should be registered");

  try {
    // 1. /voice doctor detects Step Plan login
    await voiceCmd("doctor", mockCtx);
    assert.ok(notices.some((n) => n.includes("StepFun 登录态: OK") && n.includes("provider=step")));

    // 2. /voice starts session and updates status bar + widget + prefs entry
    await voiceCmd("on", mockCtx);
    assert.ok(statusBar && statusBar.startsWith("voice · listening"));
    assert.ok(widget && widget.length > 0);
    assert.ok(entries.some((e) => e.type === "stepvoice:prefs"));

    // 3. before_agent_start appends voice-friendly nudge while active
    const beforeHandlers = handlers.get("before_agent_start") ?? [];
    const modified = beforeHandlers[0]?.({ prompt: "hi", systemPrompt: "BASE" }, mockCtx);
    assert.ok(modified?.systemPrompt?.includes("[StepVoice Active]"));

    // 4. /voice ptt updates mode without clobbering outputMode
    await voiceCmd("ptt", mockCtx);
    await voiceCmd("status", mockCtx);
    assert.ok(notices.some((n) => n.includes("mode=ptt/audio")));

    // 5. /voice companion on generates 6-digit pairing card and /voice companion off closes cleanly
    await voiceCmd("companion on", mockCtx);
    assert.ok(notices.some((n) => n.includes("一次性配对码") && n.includes("ESP32 WS")));
    await voiceCmd("companion off", mockCtx);
    assert.ok(notices.some((n) => n.includes("局域网伴侣网关已关闭")));

    // 6. /voice provider switches provider cleanly
    await voiceCmd("off", mockCtx);
    await voiceCmd("provider openai-live", mockCtx);
    assert.ok(notices.some((n) => n.includes("openai-live") && n.includes("gpt-live-1.2")));
  } finally {
    // 7. session_shutdown cleans up status bar & widget cleanly
    const shutdownHandlers = handlers.get("session_shutdown") ?? [];
    for (const h of shutdownHandlers) await h({}, mockCtx);
  }
  assert.equal(statusBar, undefined);
  assert.equal(widget, undefined);
});
