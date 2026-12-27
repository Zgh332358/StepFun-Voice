import { resolveAuthForProvider, resolveStepFunAuth } from "@stepvoice/core";
import type {
  CodingHostBridge,
  HostEventCallbacks,
  HostWorkspaceStatus,
  ProviderKind,
  ResolvedProviderAuth,
} from "@stepvoice/protocol";
import type {
  StepBeforeAgentStartEvent,
  StepExtensionAPI,
  StepExtensionContext,
  StepMessageEvent,
} from "./step-types.js";

const VOICE_ACTIVE_SYSTEM_NUDGE =
  "\n\n[StepVoice Active] Voice mode is currently on. Keep your technical work thorough, and end your final response with 1–2 crisp spoken-friendly sentences summarizing what changed or what happened (avoid raw paths/code in that final summary).";

/**
 * Native bridge connecting Step Code's live ExtensionAPI & ExtensionContext to @stepvoice/core.
 * Strictly obeys Step Code invariants:
 * - No second agent loop.
 * - Uses source: "rpc" + expandPromptTemplates: false for real-person voice inputs.
 * - Waits for agent_settled (not agent_end) so retries/compaction never trigger false completion.
 * - Reuses Step Code's own ModelRegistry auth ("step-api" / "step" / "stepfun") with zero extra login.
 */
export class StepCodeHostBridge implements CodingHostBridge {
  private readonly pi: StepExtensionAPI;
  private ctx: StepExtensionContext | null = null;
  private readonly listeners = new Set<HostEventCallbacks>();
  private unsubDecision: (() => void) | null = null;

  private voiceActive = false;
  private isBusy = false;
  private isBlockedByDialog = false;
  private isCompacting = false;
  private activeTool: string | null = null;
  private latestAssistantText = "";
  private recentFiles: string[] = [];

  constructor(pi: StepExtensionAPI) {
    this.pi = pi;
    this.registerLifecycleHooks();
  }

  setContext(ctx: StepExtensionContext): void {
    const changed = this.ctx !== ctx;
    this.ctx = ctx;
    if (changed) {
      this.rebindDecisionMirror();
    }
  }

  setVoiceActive(active: boolean): void {
    this.voiceActive = active;
    if (active) {
      this.rebindDecisionMirror();
    } else {
      this.unsubDecision?.();
      this.unsubDecision = null;
    }
  }

  getStatus(): HostWorkspaceStatus {
    return {
      cwd: this.ctx?.cwd ?? process.cwd(),
      mode: this.ctx?.mode ?? "tui",
      modelId: this.ctx?.model?.id ?? null,
      thinkingLevel: this.ctx?.thinkingLevel ?? null,
      isBusy: this.ctx?.isIdle ? !this.ctx.isIdle() : this.isBusy,
      isBlockedByDialog: this.isBlockedByDialog,
      isCompacting: this.isCompacting,
      activeTool: this.activeTool,
      recentFiles: [...this.recentFiles],
    };
  }

  async resolveStepFunAuth(overrideKey?: string): Promise<ResolvedProviderAuth | null> {
    return resolveStepFunAuth({
      overrideApiKey: overrideKey,
      modelRegistry: this.ctx?.modelRegistry,
    });
  }

  async resolveProviderAuth(
    provider: ProviderKind,
    overrideKey?: string,
  ): Promise<ResolvedProviderAuth | null> {
    return resolveAuthForProvider(provider, {
      overrideApiKey: overrideKey,
      modelRegistry: this.ctx?.modelRegistry,
    });
  }

  async sendUserMessage(
    text: string,
    options: { deliverAs: "steer" | "followUp" },
  ): Promise<{ accepted: boolean; reason?: string }> {
    if (this.isBlockedByDialog) {
      return { accepted: false, reason: "blocked_by_dialog" };
    }
    if (this.isCompacting) {
      return { accepted: false, reason: "compacting" };
    }
    // Block slash commands injected from voice transcripts for safety
    const sanitized = text.startsWith("/") ? `请帮我处理以下请求：${text}` : text;
    await this.pi.sendUserMessage(sanitized, {
      deliverAs: options.deliverAs,
      expandPromptTemplates: false,
      source: "rpc",
    });
    return { accepted: true };
  }

  async abortCurrentTurn(): Promise<{ aborted: boolean; reason?: string }> {
    if (!this.ctx?.abort) {
      return { aborted: false, reason: "abort_unavailable_in_current_context" };
    }
    await this.ctx.abort();
    return { aborted: true };
  }

  async requestCompact(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.ctx?.compact) {
      return { ok: false, reason: "compact_unavailable" };
    }
    await this.ctx.compact();
    return { ok: true };
  }

  setStatusBar(text: string | undefined): void {
    this.ctx?.ui.setStatus("voice", text);
  }

  setWidgetLines(lines: string[] | undefined): void {
    this.ctx?.ui.setWidget("voice-hud", lines);
  }

  notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.ctx?.ui.notify(message, level);
  }

  subscribe(callbacks: HostEventCallbacks): () => void {
    this.listeners.add(callbacks);
    return () => this.listeners.delete(callbacks);
  }

  private rebindDecisionMirror(): void {
    this.unsubDecision?.();
    this.unsubDecision = null;
    if (!this.voiceActive || !this.ctx?.ui.onDecision) return;
    this.unsubDecision = this.ctx.ui.onDecision((request) => {
      for (const cb of this.listeners) cb.onDecision?.(request);
    });
  }

  private registerLifecycleHooks(): void {
    this.pi.on("session_start", (_ev, ctx) => {
      this.setContext(ctx);
    });

    this.pi.on("before_agent_start", (ev: StepBeforeAgentStartEvent, ctx) => {
      this.setContext(ctx);
      this.isBusy = true;
      this.latestAssistantText = "";
      for (const cb of this.listeners) cb.onAgentStart?.(ev.prompt ?? "");
      if (this.voiceActive && typeof ev.systemPrompt === "string") {
        return { systemPrompt: ev.systemPrompt + VOICE_ACTIVE_SYSTEM_NUDGE };
      }
    });

    this.pi.on("tool_execution_start", (ev, ctx) => {
      this.setContext(ctx);
      this.isBusy = true;
      this.activeTool = ev.toolName;
      this.trackFileFromArgs(ev.args);
      for (const cb of this.listeners) cb.onToolStart?.(ev.toolName);
    });

    this.pi.on("tool_execution_end", (ev, ctx) => {
      this.setContext(ctx);
      this.activeTool = null;
      for (const cb of this.listeners) cb.onToolEnd?.(ev.toolName, ev.isError);
    });

    const handleMessage = (ev: StepMessageEvent, ctx: StepExtensionContext, isFinal: boolean) => {
      this.setContext(ctx);
      if (ev.message?.role !== "assistant" || !Array.isArray(ev.message.content)) return;
      const text = ev.message.content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!)
        .join("\n");
      if (text) {
        this.latestAssistantText = text;
        for (const cb of this.listeners) cb.onAssistantText?.(text, isFinal);
      }
    };

    this.pi.on("message_update", (ev, ctx) => handleMessage(ev, ctx, false));
    this.pi.on("message_end", (ev, ctx) => handleMessage(ev, ctx, true));

    this.pi.on("agent_settled", (_ev, ctx) => {
      this.setContext(ctx);
      this.isBusy = false;
      this.activeTool = null;
      for (const cb of this.listeners) cb.onAgentSettled?.(this.latestAssistantText);
    });

    this.pi.on("session_before_compact", (_ev, ctx) => {
      this.setContext(ctx);
      this.isCompacting = true;
      for (const cb of this.listeners) cb.onBlockingStateChange?.({ compacting: true });
    });

    const clearCompact = (_ev: unknown, ctx: StepExtensionContext) => {
      this.setContext(ctx);
      this.isCompacting = false;
      for (const cb of this.listeners) cb.onBlockingStateChange?.({ compacting: false });
    };
    this.pi.on("session_compact", clearCompact);
    this.pi.on("session_compact_failed", clearCompact);

    this.pi.on("ui_prompt_start", (_ev, ctx) => {
      this.setContext(ctx);
      this.isBlockedByDialog = true;
      for (const cb of this.listeners) cb.onBlockingStateChange?.({ blocked: true });
    });

    this.pi.on("ui_prompt_end", (_ev, ctx) => {
      this.setContext(ctx);
      this.isBlockedByDialog = false;
      for (const cb of this.listeners) cb.onBlockingStateChange?.({ blocked: false });
    });

    this.pi.on("model_select", (ev, ctx) => {
      this.setContext(ctx);
      for (const cb of this.listeners) cb.onModelChange?.(ev.model?.id ?? ctx.model?.id, ctx.thinkingLevel);
    });

    this.pi.on("thinking_level_select", (ev, ctx) => {
      this.setContext(ctx);
      for (const cb of this.listeners) cb.onModelChange?.(ctx.model?.id, ev.level ?? ctx.thinkingLevel);
    });

    this.pi.on("session_shutdown", () => {
      this.unsubDecision?.();
      this.unsubDecision = null;
      for (const cb of this.listeners) cb.onShutdown?.();
    });
  }

  private trackFileFromArgs(args: unknown): void {
    if (!args || typeof args !== "object") return;
    const rec = args as Record<string, unknown>;
    const candidate = rec.path ?? rec.file_path ?? rec.filePath ?? rec.target;
    if (typeof candidate === "string" && candidate.trim()) {
      const f = candidate.trim();
      this.recentFiles = [f, ...this.recentFiles.filter((x) => x !== f)].slice(0, 12);
    }
  }
}
