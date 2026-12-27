import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SidecarInboundEvent =
  | { type: "ready"; sampleRate: number; aec: boolean; device?: string }
  | { type: "pcm_in"; audioBase64: string; rms?: number }
  | { type: "played"; itemId: string; playedMs: number }
  | { type: "flushed"; itemId: string; playedMs: number }
  | { type: "error"; message: string };

export type SidecarOutboundCommand =
  | { type: "pcm_out"; itemId: string; audioBase64: string }
  | { type: "flush" }
  | { type: "mute"; muted: boolean }
  | { type: "shutdown" };

export interface HeadlessSidecarCallbacks {
  onReady?: (info: { sampleRate: number; aec: boolean; device?: string }) => void;
  onPcmIn?: (audioBase64: string, rms?: number) => void;
  onPlayed?: (itemId: string, playedMs: number) => void;
  onFlushed?: (itemId: string, playedMs: number) => void;
  onError?: (message: string) => void;
  onExit?: (code: number | null) => void;
}

export function locateSidecarBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.STEPVOICE_SIDECAR_BIN?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const exeName = process.platform === "win32" ? "stepvoice-audio-daemon.exe" : "stepvoice-audio-daemon";
  const candidates = [
    join(homedir(), ".stepvoice", "bin", exeName),
    join(homedir(), ".stepcode", "bin", exeName),
  ];
  return candidates.find((p) => existsSync(p));
}

/**
 * Tier 2 Headless Native Audio Sidecar supervisor.
 * Speaks strict LF ('\n') JSONL over stdio with `stepvoice-audio-daemon` (optional Rust binary),
 * keeping the main StepVoice npm package 100% pure TypeScript with zero native builds.
 */
export class HeadlessSidecarBridge {
  private readonly command: string;
  private readonly args: string[];
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = "";
  private callbacks: HeadlessSidecarCallbacks = {};

  constructor(options: { binaryPath?: string; args?: string[] } = {}) {
    this.command = options.binaryPath || locateSidecarBinary() || "";
    this.args = options.args ?? [];
  }

  isRunning(): boolean {
    return this.proc !== null;
  }

  start(callbacks: HeadlessSidecarCallbacks): void {
    if (this.proc) return;
    if (!this.command) {
      throw new Error(
        "未找到 Tier 2 无窗音频 Sidecar (stepvoice-audio-daemon)。请设置 STEPVOICE_SIDECAR_BIN 或放入 ~/.stepvoice/bin/，或使用默认 Tier 1 悬浮胶囊模式 (/voice mode capsule)。",
      );
    }

    this.callbacks = callbacks;
    const proc = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;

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

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      const trimmed = chunk.trim();
      if (trimmed) this.callbacks.onError?.(trimmed);
    });

    proc.on("error", (err) => {
      this.callbacks.onError?.(err.message);
    });

    proc.on("exit", (code) => {
      this.proc = null;
      this.callbacks.onExit?.(code);
    });
  }

  send(cmd: SidecarOutboundCommand): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(JSON.stringify(cmd) + "\n", "utf8");
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      if (proc.stdin.writable) {
        proc.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n", "utf8");
        proc.stdin.end();
      }
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 400);
      timer.unref?.();
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private handleLine(line: string): void {
    let ev: SidecarInboundEvent;
    try {
      ev = JSON.parse(line) as SidecarInboundEvent;
    } catch {
      return;
    }
    switch (ev.type) {
      case "ready":
        this.callbacks.onReady?.({ sampleRate: ev.sampleRate, aec: ev.aec, device: ev.device });
        break;
      case "pcm_in":
        this.callbacks.onPcmIn?.(ev.audioBase64, ev.rms);
        break;
      case "played":
        this.callbacks.onPlayed?.(ev.itemId, ev.playedMs);
        break;
      case "flushed":
        this.callbacks.onFlushed?.(ev.itemId, ev.playedMs);
        break;
      case "error":
        this.callbacks.onError?.(ev.message);
        break;
    }
  }
}
