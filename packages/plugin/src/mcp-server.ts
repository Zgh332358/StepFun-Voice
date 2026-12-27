#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CompanionPairingManager,
  DEFAULT_LOCAL_GATEWAY_PORT,
  deriveOpenAIEndpoints,
  deriveStepFunRealtimeWsUrl,
  detectLanIpv4,
  LocalVoiceGateway,
  locateSidecarBinary,
  resolveAuthForProvider,
  SpokenWordDistiller,
  VoiceSessionController,
} from "@stepvoice/core";
import {
  DEFAULT_VOICE_CONFIG,
  defaultModelForProvider,
  defaultVoiceForProvider,
  type ActivationMode,
  type AudioPlaneMode,
  type CodingHostBridge,
  type HostEventCallbacks,
  type HostWorkspaceStatus,
  type OutputMode,
  type ProviderKind,
  type ResolvedProviderAuth,
  type VadPreset,
} from "@stepvoice/protocol";
import { detectChromiumBinary, launchFloatingCapsule, openInSystemBrowser } from "./browser-launcher.js";

/**
 * Safely inspect local Step Code Desktop credential files at runtime in memory only.
 * Secrets are NEVER returned in MCP tool outputs, logged, or sent to any browser client.
 */
function readLocalStepCodeAuthFile(provider: ProviderKind): ResolvedProviderAuth | null {
  const dir = join(homedir(), ".stepcode");
  const candidates = [join(dir, "auth.json"), join(dir, "step-login.json")];
  const providerKeys =
    provider === "openai" || provider === "openai-live"
      ? ["openai", "openai-codex"]
      : ["step-api", "step", "stepfun"];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const id of providerKeys) {
        const entry = parsed[id];
        if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          const key =
            (typeof rec.key === "string" && rec.key.trim()) ||
            (typeof rec.apiKey === "string" && rec.apiKey.trim()) ||
            (typeof rec.access === "string" && rec.access.trim()) ||
            (typeof rec.access_token === "string" && rec.access_token.trim()) ||
            (typeof rec.token === "string" && rec.token.trim()) ||
            "";
          if (key) {
            return {
              providerId: id,
              apiKey: key,
              baseUrl: typeof rec.baseUrl === "string" ? rec.baseUrl : undefined,
              source: "stepcode-registry",
            };
          }
        }
      }
      // Top-level step-login.json shape fallback for StepFun
      if (provider === "stepfun") {
        const topKey =
          (typeof parsed.apiKey === "string" && parsed.apiKey.trim()) ||
          (typeof parsed.access_token === "string" && parsed.access_token.trim()) ||
          (typeof parsed.access === "string" && parsed.access.trim()) ||
          "";
        if (topKey) {
          return {
            providerId: "step",
            apiKey: topKey,
            baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : undefined,
            source: "stepcode-registry",
          };
        }
      }
    } catch {
      // ignore unreadable or malformed local auth file
    }
  }
  return null;
}

class McpDesktopHostBridge implements CodingHostBridge {
  private readonly listeners = new Set<HostEventCallbacks>();
  readonly queuedVoiceTasks: Array<{ text: string; deliverAs: "steer" | "followUp"; timestamp: number }> = [];
  private status: HostWorkspaceStatus = {
    cwd: process.cwd(),
    mode: "rpc",
    modelId: "step-5",
    thinkingLevel: null,
    isBusy: false,
    isBlockedByDialog: false,
    isCompacting: false,
    activeTool: null,
    recentFiles: [],
  };

  getStatus(): HostWorkspaceStatus {
    return { ...this.status };
  }

  async resolveStepFunAuth(overrideKey?: string): Promise<ResolvedProviderAuth | null> {
    return this.resolveProviderAuth("stepfun", overrideKey);
  }

  async resolveProviderAuth(
    provider: ProviderKind,
    overrideKey?: string,
  ): Promise<ResolvedProviderAuth | null> {
    const fromEnv = await resolveAuthForProvider(provider, { overrideApiKey: overrideKey });
    if (fromEnv) return fromEnv;
    return readLocalStepCodeAuthFile(provider);
  }

  async sendUserMessage(
    text: string,
    options: { deliverAs: "steer" | "followUp" },
  ): Promise<{ accepted: boolean }> {
    this.queuedVoiceTasks.push({ text, deliverAs: options.deliverAs, timestamp: Date.now() });
    return { accepted: true };
  }

  async abortCurrentTurn(): Promise<{ aborted: boolean }> {
    this.queuedVoiceTasks.length = 0;
    return { aborted: true };
  }

  setStatusBar(): void {}
  setWidgetLines(): void {}
  notify(message: string, level = "info"): void {
    process.stderr.write(`[stepvoice:${level}] ${message}\n`);
  }

  subscribe(callbacks: HostEventCallbacks): () => void {
    this.listeners.add(callbacks);
    return () => this.listeners.delete(callbacks);
  }

  emitSpokenSummary(markdown: string): void {
    for (const cb of this.listeners) {
      cb.onAgentSettled?.(markdown);
    }
  }
}

const host = new McpDesktopHostBridge();
const distiller = new SpokenWordDistiller();
let controller: VoiceSessionController | null = null;
let gateway: LocalVoiceGateway | null = null;
let companion: CompanionPairingManager | null = null;

async function stopAll(): Promise<void> {
  const comp = companion;
  companion = null;
  await comp?.stop().catch(() => {});

  const gw = gateway;
  const ctrl = controller;
  gateway = null;
  controller = null;
  await ctrl?.stop().catch(() => {});
  await gw?.stop().catch(() => {});
}

const MCP_TOOLS = [
  {
    name: "stepvoice_doctor",
    description:
      "Inspect StepVoice readiness: Step Code StepFun/OpenAI login detection, Realtime endpoint URLs, Chromium AEC capsule host, Tier 2 sidecar, and LAN IPv4.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stepvoice_start",
    description:
      "Start the StepVoice full-duplex real-time voice session and local web studio (default: StepFun stepaudio-3-realtime). Returns url for Step Code's right-hand Browser panel (Ctrl+T). Does NOT pop up an external OS window by default.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["stepfun", "openai", "openai-live", "compat", "mock"],
          description: "Voice engine provider (default: stepfun).",
        },
        model: { type: "string", description: "Optional model override (default: stepaudio-3-realtime)." },
        voice: { type: "string", description: "Optional voice ID override (e.g. qingchunshaonv, cixingnansheng, marin)." },
        activation_mode: { type: "string", enum: ["vad", "ptt"], description: "VAD hands-free or Push-to-Talk." },
        output_mode: { type: "string", enum: ["audio", "brief", "tool-only"], description: "Spoken reply verbosity." },
        vad_preset: { type: "string", enum: ["coding", "chat"], description: "650ms coding pause vs 250ms chat pause." },
        audio_plane: { type: "string", enum: ["capsule", "headless"], description: "Tier 1 side-panel web audio or Tier 2 headless sidecar." },
        open_window: { type: "boolean", description: "Pop out an external browser window (default: false; recommended to open url in Step Code Ctrl+T side browser)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stepvoice_status",
    description: "Get the live StepVoice session snapshot (state, transcripts, capsule URL, active tool, queued voice tasks).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stepvoice_speak",
    description:
      "Distill a coding response (stripping code blocks and long paths) and speak a concise 1–2 sentence spoken summary aloud through the active StepVoice session.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Response or summary text to distill and speak." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "stepvoice_read_voice_queue",
    description: "Retrieve and clear any spoken coding tasks or steering instructions sent by the user via StepVoice.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stepvoice_companion",
    description: "Enable or disable Tier 3 opt-in LAN pairing for Mobile PWA or ESP32-S3 hardware voice companions.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["on", "off", "rotate", "status"], description: "Companion gateway action." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "stepvoice_stop",
    description: "Gracefully stop the active StepVoice session, LAN companion, and release microphone & local ports.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "stepvoice_doctor": {
      const [sf, oai, compat] = await Promise.all([
        host.resolveProviderAuth("stepfun"),
        host.resolveProviderAuth("openai"),
        host.resolveProviderAuth("compat"),
      ]);
      return {
        stepfun_auth: sf ? { configured: true, source: sf.source, providerId: sf.providerId } : { configured: false },
        stepfun_ws_url: deriveStepFunRealtimeWsUrl({ baseUrl: sf?.baseUrl }),
        openai_auth: oai ? { configured: true, source: oai.source, providerId: oai.providerId } : { configured: false },
        openai_endpoints: deriveOpenAIEndpoints(oai?.baseUrl),
        compat_auth: compat ? { configured: true, wsUrl: compat.baseUrl } : { configured: false },
        chromium_aec_browser: detectChromiumBinary() ?? null,
        tier2_headless_sidecar: locateSidecarBinary() ?? null,
        lan_ipv4: detectLanIpv4(),
        node_version: process.version,
      };
    }

    case "stepvoice_start": {
      await stopAll();
      const provider = (args.provider as ProviderKind | undefined) ?? "stepfun";
      const audioPlane = (args.audio_plane as AudioPlaneMode | undefined) ?? "capsule";
      const ctrl = new VoiceSessionController({
        host,
        config: {
          ...DEFAULT_VOICE_CONFIG,
          provider,
          model: (args.model as string | undefined) || defaultModelForProvider(provider),
          voice: (args.voice as string | undefined) || defaultVoiceForProvider(provider),
          audioPlane,
          activationMode: (args.activation_mode as ActivationMode | undefined) ?? "vad",
          outputMode: (args.output_mode as OutputMode | undefined) ?? "audio",
          vadPreset: (args.vad_preset as VadPreset | undefined) ?? "coding",
        },
      });
      const gw = new LocalVoiceGateway(ctrl, {
        onOpenExternal: (audioUrl) => {
          openInSystemBrowser(audioUrl);
        },
      });
      controller = ctrl;
      gateway = gw;

      try {
        const info = await gw.start(DEFAULT_LOCAL_GATEWAY_PORT);
        await ctrl.start();

        let launch = { launched: false, strategy: "side-panel" as string };
        if (audioPlane === "capsule" && args.open_window === true) {
          launch = launchFloatingCapsule(info.capsuleUrl);
        }
        return {
          ok: true,
          url: info.capsuleUrl,
          capsuleUrl: info.capsuleUrl,
          open_hint: "按 Ctrl+T 打开 Step Code 右侧浏览器面板，粘贴或点击上面的 url 即可嵌入式使用（无弹窗）。",
          launch,
          snapshot: ctrl.getSnapshot(),
        };
      } catch (err) {
        await stopAll();
        throw err;
      }
    }

    case "stepvoice_status": {
      return {
        active: Boolean(controller && controller.getSnapshot().state !== "OFF"),
        snapshot: controller?.getSnapshot() ?? null,
        queuedVoiceTaskCount: host.queuedVoiceTasks.length,
      };
    }

    case "stepvoice_speak": {
      const text = typeof args.text === "string" ? args.text : "";
      const distilled = distiller.recordFinalReply(text);
      if (controller && controller.getSnapshot().connected) {
        host.emitSpokenSummary(text);
        return { ok: true, spoken: distilled.spoken, codeBlocksRemoved: distilled.codeBlocksRemoved };
      }
      return {
        ok: false,
        reason: "session_not_active",
        distilledPreview: distilled.spoken,
      };
    }

    case "stepvoice_read_voice_queue": {
      const items = host.queuedVoiceTasks.splice(0, host.queuedVoiceTasks.length);
      return { count: items.length, tasks: items };
    }

    case "stepvoice_companion": {
      const action = String(args.action ?? "status");
      if (action === "off") {
        const comp = companion;
        companion = null;
        await comp?.stop().catch(() => {});
        return { ok: true, active: false };
      }
      if (action === "status") {
        return { active: Boolean(companion), summary: companion?.getSummary() ?? null };
      }
      if (!controller || controller.getSnapshot().state === "OFF") {
        return { ok: false, reason: "start_stepvoice_first" };
      }
      if (!companion) {
        companion = new CompanionPairingManager(controller);
        await companion.start(0);
      } else if (action === "rotate") {
        companion.rotatePairingCode();
      }
      return {
        ok: true,
        summary: companion.getSummary(),
        card: companion.formatTerminalCard(),
      };
    }

    case "stepvoice_stop": {
      await stopAll();
      return { ok: true, stopped: true };
    }

    default:
      throw new Error(`Unknown StepVoice MCP tool: ${name}`);
  }
}

// Strict LF JSON-RPC 2.0 MCP stdio loop
function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleJsonRpcMessage(raw: string): Promise<void> {
  let req: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(raw);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (!method) return;

  // Notifications have no id and expect no response
  if (id === undefined) {
    return;
  }

  try {
    if (method === "initialize") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "stepvoice", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendJsonRpc({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJsonRpc({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const toolName = String(params?.name ?? "");
      const toolArgs = (params?.arguments ?? {}) as Record<string, unknown>;
      const result = await handleToolCall(toolName, toolArgs);
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        },
      });
      return;
    }

    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: message }],
      },
    });
  }
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  stdinBuf += chunk;
  let idx = stdinBuf.indexOf("\n");
  while (idx >= 0) {
    let line = stdinBuf.slice(0, idx);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    stdinBuf = stdinBuf.slice(idx + 1);
    if (line.trim()) {
      void handleJsonRpcMessage(line);
    }
    idx = stdinBuf.indexOf("\n");
  }
});

const onExit = async () => {
  await stopAll();
  process.exit(0);
};
process.stdin.on("end", () => void onExit());
process.on("SIGINT", () => void onExit());
process.on("SIGTERM", () => void onExit());
