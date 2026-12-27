import type { ProviderKind } from "./events.js";

export interface ResolvedProviderAuth {
  providerId: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  source: "env" | "stepcode-registry" | "explicit";
}

export interface HostDecisionRequest {
  title: string;
  message?: string;
  options: readonly string[];
  signal: AbortSignal;
  choose(option: string): void;
}

export interface HostWorkspaceStatus {
  cwd: string;
  mode: "tui" | "rpc" | "json" | "print" | "standalone";
  modelId: string | null;
  thinkingLevel: string | null;
  isBusy: boolean;
  isBlockedByDialog: boolean;
  isCompacting: boolean;
  activeTool: string | null;
  recentFiles: string[];
}

export interface HostEventCallbacks {
  onAgentStart?: (prompt: string) => void;
  onToolStart?: (toolName: string, argsSummary?: string) => void;
  onToolEnd?: (toolName: string, isError?: boolean) => void;
  onAssistantText?: (text: string, isFinal: boolean) => void;
  onAgentSettled?: (finalText: string) => void;
  onDecision?: (request: HostDecisionRequest) => void;
  onBlockingStateChange?: (state: { blocked?: boolean; compacting?: boolean }) => void;
  onModelChange?: (modelId: string | undefined, thinkingLevel: string | undefined) => void;
  onShutdown?: () => void;
}

/**
 * Host abstraction decoupling @stepvoice/core from Step Code internals.
 * Implemented natively by StepCodeHostBridge (pi-package) and StepCodeRpcBridge (--mode rpc).
 */
export interface CodingHostBridge {
  getStatus(): HostWorkspaceStatus;
  resolveStepFunAuth(overrideKey?: string): Promise<ResolvedProviderAuth | null>;
  resolveProviderAuth?(provider: ProviderKind, overrideKey?: string): Promise<ResolvedProviderAuth | null>;
  sendUserMessage(
    text: string,
    options: { deliverAs: "steer" | "followUp" },
  ): Promise<{ accepted: boolean; reason?: string }>;
  abortCurrentTurn(clearQueue?: boolean): Promise<{ aborted: boolean; reason?: string }>;
  requestCompact?(): Promise<{ ok: boolean; reason?: string }>;
  requestUndo?(): Promise<{ ok: boolean; reason?: string }>;
  setStatusBar(text: string | undefined): void;
  setWidgetLines(lines: string[] | undefined): void;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  subscribe(callbacks: HostEventCallbacks): () => void;
}
