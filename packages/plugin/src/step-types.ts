import type { ModelRegistryLike } from "@stepvoice/core";

/**
 * Minimal structural typings aligned with @step-harness/coding-agent (stepfun-ai/Step-Code).
 * Keeps @stepvoice/plugin standalone-buildable while 100% compatible with Step Code runtime.
 */
export interface StepUIDecisionRequest {
  title: string;
  message?: string;
  options: readonly string[];
  signal: AbortSignal;
  choose(option: string): void;
}

export interface StepExtensionUIContext {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, lines: string[] | undefined): void;
  onDecision?(listener: (request: StepUIDecisionRequest) => void): () => void;
}

export interface StepExtensionContext {
  cwd: string;
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  ui: StepExtensionUIContext;
  model?: { id: string; provider?: string };
  thinkingLevel?: string;
  modelRegistry?: ModelRegistryLike;
  isIdle?: () => boolean;
  abort?: () => void | Promise<void>;
  compact?: () => void | Promise<void>;
}

export interface StepMessageContentPart {
  type: string;
  text?: string;
}

export interface StepMessageEvent {
  message: {
    role: string;
    content: StepMessageContentPart[];
  };
}

export interface StepBeforeAgentStartEvent {
  prompt?: string;
  systemPrompt?: string;
}

export interface StepExtensionAPI {
  on(event: "session_start", handler: (event: unknown, ctx: StepExtensionContext) => void | Promise<void>): void;
  on(event: "session_shutdown", handler: (event: unknown, ctx: StepExtensionContext) => void | Promise<void>): void;
  on(
    event: "before_agent_start",
    handler: (
      event: StepBeforeAgentStartEvent,
      ctx: StepExtensionContext,
    ) => { systemPrompt?: string } | void | Promise<{ systemPrompt?: string } | void>,
  ): void;
  on(
    event: "tool_execution_start",
    handler: (event: { toolName: string; args?: unknown }, ctx: StepExtensionContext) => void,
  ): void;
  on(
    event: "tool_execution_end",
    handler: (event: { toolName: string; isError?: boolean }, ctx: StepExtensionContext) => void,
  ): void;
  on(event: "message_update", handler: (event: StepMessageEvent, ctx: StepExtensionContext) => void): void;
  on(event: "message_end", handler: (event: StepMessageEvent, ctx: StepExtensionContext) => void): void;
  on(event: "agent_settled", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(event: "session_before_compact", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(event: "session_compact", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(event: "session_compact_failed", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(event: "ui_prompt_start", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(event: "ui_prompt_end", handler: (event: unknown, ctx: StepExtensionContext) => void): void;
  on(
    event: "model_select",
    handler: (event: { model?: { id: string } }, ctx: StepExtensionContext) => void,
  ): void;
  on(
    event: "thinking_level_select",
    handler: (event: { level?: string }, ctx: StepExtensionContext) => void,
  ): void;

  registerCommand(
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: StepExtensionContext) => void | Promise<void>;
    },
  ): void;

  sendUserMessage(
    content: string | StepMessageContentPart[],
    options?: {
      deliverAs?: "steer" | "followUp";
      expandPromptTemplates?: boolean;
      source?: string;
    },
  ): void | Promise<void>;

  appendEntry?(customType: string, data?: unknown): void;
}
