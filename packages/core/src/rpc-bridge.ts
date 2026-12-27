import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  CodingHostBridge,
  HostEventCallbacks,
  HostWorkspaceStatus,
  ResolvedProviderAuth,
} from "@stepvoice/protocol";
import { resolveStepFunAuth } from "./auth.js";

export interface StepCodeRpcBridgeOptions {
  command?: string;
  args?: string[];
  /** Replace default `["--mode", "rpc", ...args]` verbatim (useful for wrapper commands or tests) */
  rawArgs?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Standalone CodingHostBridge over `step --mode rpc` (strict LF '\n' JSONL framing).
 * Allows reusing @stepvoice/core + @stepvoice/ui outside the Step Code TUI process
 * (e.g., VS Code extensions, standalone desktop wrappers, or remote companion hubs).
 */
export class StepCodeRpcBridge implements CodingHostBridge {
  private readonly options: StepCodeRpcBridgeOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = "";
  private readonly listeners = new Set<HostEventCallbacks>();
  private readonly pendingRpc = new Map<
    string,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  private status: HostWorkspaceStatus;
  private latestAssistantText = "";

  constructor(options: StepCodeRpcBridgeOptions = {}) {
    this.options = options;
    this.status = {
      cwd: options.cwd ?? process.cwd(),
      mode: "rpc",
      modelId: null,
      thinkingLevel: null,
      isBusy: false,
      isBlockedByDialog: false,
      isCompacting: false,
      activeTool: null,
      recentFiles: [],
    };
  }

  start(): void {
    if (this.proc) return;
    const cmd = this.options.command ?? "step";
    const args = this.options.rawArgs ?? ["--mode", "rpc", ...(this.options.args ?? [])];
    const proc = spawn(cmd, args, {
      cwd: this.status.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    // Strict LF ('\n') framing per Step-Code docs/rpc.md (do NOT use Node readline!)
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx = this.stdoutBuf.indexOf("\n");
      while (idx >= 0) {
        let line = this.stdoutBuf.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (line.trim()) this.handleLine(line);
        idx = this.stdoutBuf.indexOf("\n");
      }
    });

    proc.on("exit", () => {
      this.proc = null;
      for (const [, p] of this.pendingRpc) {
        p.reject(new Error("Step Code RPC process exited"));
      }
      this.pendingRpc.clear();
      for (const cb of this.listeners) cb.onShutdown?.();
    });
  }

  stop(): void {
    if (!this.proc) return;
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    this.proc = null;
  }

  getStatus(): HostWorkspaceStatus {
    return { ...this.status };
  }

  async resolveStepFunAuth(overrideKey?: string): Promise<ResolvedProviderAuth | null> {
    return resolveStepFunAuth({ overrideApiKey: overrideKey, env: this.options.env });
  }

  async sendUserMessage(
    text: string,
    options: { deliverAs: "steer" | "followUp" },
  ): Promise<{ accepted: boolean; reason?: string }> {
    const cmd = this.status.isBusy
      ? options.deliverAs === "steer"
        ? { type: "steer", message: text }
        : { type: "follow_up", message: text }
      : { type: "prompt", message: text };
    const resp = await this.sendCommand(cmd);
    return { accepted: Boolean(resp.success), reason: resp.error as string | undefined };
  }

  async abortCurrentTurn(clearQueue = false): Promise<{ aborted: boolean; reason?: string }> {
    if (clearQueue) {
      await this.sendCommand({ type: "clear_queue" }).catch(() => {});
    }
    const resp = await this.sendCommand({ type: "abort" });
    return { aborted: Boolean(resp.success), reason: resp.error as string | undefined };
  }

  setStatusBar(): void {
    // RPC bridge is headless
  }

  setWidgetLines(): void {
    // RPC bridge is headless
  }

  notify(message: string): void {
    process.stderr.write(`[StepVoice] ${message}\n`);
  }

  subscribe(callbacks: HostEventCallbacks): () => void {
    this.listeners.add(callbacks);
    return () => this.listeners.delete(callbacks);
  }

  private sendCommand(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.proc) {
      return Promise.reject(new Error("Step Code RPC process is not running"));
    }
    const id = `sv_rpc_${randomUUID().slice(0, 8)}`;
    const body = JSON.stringify({ id, ...payload }) + "\n";
    return new Promise((resolve, reject) => {
      this.pendingRpc.set(id, { resolve, reject });
      this.proc!.stdin.write(body, "utf8");
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        this.pendingRpc.delete(msg.id);
        pending.resolve(msg);
      }
      return;
    }

    switch (msg.type) {
      case "agent_start":
        this.status.isBusy = true;
        this.latestAssistantText = "";
        for (const cb of this.listeners) cb.onAgentStart?.("");
        break;
      case "tool_execution_start":
        this.status.activeTool = typeof msg.toolName === "string" ? msg.toolName : "tool";
        for (const cb of this.listeners) cb.onToolStart?.(this.status.activeTool);
        break;
      case "tool_execution_end":
        this.status.activeTool = null;
        for (const cb of this.listeners) cb.onToolEnd?.(String(msg.toolName ?? ""));
        break;
      case "message_end": {
        const message = msg.message as { role?: string; content?: Array<{ type: string; text?: string }> } | undefined;
        if (message?.role === "assistant" && Array.isArray(message.content)) {
          this.latestAssistantText = message.content
            .filter((p) => p.type === "text" && p.text)
            .map((p) => p.text!)
            .join("\n");
          for (const cb of this.listeners) cb.onAssistantText?.(this.latestAssistantText, true);
        }
        break;
      }
      case "agent_settled":
        this.status.isBusy = false;
        this.status.activeTool = null;
        for (const cb of this.listeners) cb.onAgentSettled?.(this.latestAssistantText);
        break;
    }
  }
}
