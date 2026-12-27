import type { RealtimeSessionUpdatePayload } from "@stepvoice/protocol";
import { StepFunRealtimeDriver } from "./stepfun.js";

export interface CompatDriverOptions {
  wsUrl: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  connectTimeoutMs?: number;
}

/**
 * Generic OpenAI-Realtime-compatible WebSocket driver for local/self-hosted voice pipelines
 * (e.g., Hugging Face `speech-to-speech`, Whisper + local LLM + Kokoro/Step-Audio-TTS gateways).
 * Keeps standard flat OpenAI Realtime tool schema (does not nest `function`).
 */
export class CompatRealtimeDriver extends StepFunRealtimeDriver {
  override readonly name = "compat-realtime";

  constructor(options: CompatDriverOptions) {
    super({
      wsUrl: options.wsUrl,
      apiKey: options.apiKey || "local-no-auth",
      extraHeaders: options.extraHeaders,
      connectTimeoutMs: options.connectTimeoutMs,
    });
  }

  protected override formatSessionForWire(
    patch: Partial<RealtimeSessionUpdatePayload>,
  ): Record<string, unknown> {
    return { ...patch };
  }
}
