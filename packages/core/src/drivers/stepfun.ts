import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type {
  RealtimeServerEvent,
  RealtimeSessionUpdatePayload,
} from "@stepvoice/protocol";
import type { RealtimeDriver, RealtimeDriverEvents } from "./types.js";

export interface StepFunDriverOptions {
  wsUrl: string;
  apiKey: string;
  extraHeaders?: Record<string, string>;
  connectTimeoutMs?: number;
}

const MAX_PRE_READY_AUDIO_QUEUE = 120; // ~2.4 seconds @ 20ms frames

/**
 * StepFun stepaudio-3-realtime WebSocket Driver.
 * - Attaches Authorization: Bearer header strictly server-side (never exposed to browser).
 * - Waits for session.created -> sends session.update -> gates outbound audio until session.updated ACK.
 * - Supports full-duplex barge-in (response.cancel + conversation.item.truncate) and narrow tool calling.
 */
export class StepFunRealtimeDriver implements RealtimeDriver {
  readonly name: string = "stepfun-realtime";
  private readonly options: StepFunDriverOptions;
  private ws: WebSocket | null = null;
  private events: RealtimeDriverEvents = {};
  private initialConfig: RealtimeSessionUpdatePayload | null = null;
  private sessionUpdatedAcked = false;
  private preReadyAudioQueue: string[] = [];
  private closedManually = false;

  constructor(options: StepFunDriverOptions) {
    this.options = options;
  }

  async connect(sessionConfig: RealtimeSessionUpdatePayload, events: RealtimeDriverEvents): Promise<void> {
    this.initialConfig = sessionConfig;
    this.events = events;
    this.sessionUpdatedAcked = false;
    this.preReadyAudioQueue = [];
    this.closedManually = false;

    const timeoutMs = this.options.connectTimeoutMs ?? 12_000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          this.ws?.terminate();
        } catch {
          // ignore
        }
        reject(new Error(`StepFun Realtime connection timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const headers: Record<string, string> = {
        ...(this.options.extraHeaders ?? {}),
        Authorization: `Bearer ${this.options.apiKey}`,
      };

      const ws = new WebSocket(this.options.wsUrl, { headers });
      this.ws = ws;

      ws.on("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.events.onConnected?.();
        resolve();
      });

      ws.on("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`StepFun Realtime WebSocket error: ${msg}`));
          return;
        }
        this.events.onError?.("ws_error", msg);
      });

      ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf?.toString("utf8") || `code_${code}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`StepFun Realtime closed during handshake (${code}): ${reason}`));
          return;
        }
        this.ws = null;
        this.sessionUpdatedAcked = false;
        this.events.onDisconnected?.(this.closedManually ? "closed_by_client" : reason);
      });

      ws.on("message", (data) => {
        this.handleRawMessage(data);
      });
    });
  }

  updateSession(patch: Partial<RealtimeSessionUpdatePayload>): void {
    this.sendWire({
      type: "session.update",
      session: patch,
    });
  }

  appendAudio(pcm16Base64: string): void {
    if (!this.sessionUpdatedAcked) {
      if (this.preReadyAudioQueue.length >= MAX_PRE_READY_AUDIO_QUEUE) {
        this.preReadyAudioQueue.shift();
      }
      this.preReadyAudioQueue.push(pcm16Base64);
      return;
    }
    this.sendWire({
      type: "input_audio_buffer.append",
      audio: pcm16Base64,
    });
  }

  commitAudioAndRespond(): void {
    this.sendWire({ type: "input_audio_buffer.commit" });
    this.sendWire({ type: "response.create" });
  }

  clearInputAudio(): void {
    this.preReadyAudioQueue = [];
    this.sendWire({ type: "input_audio_buffer.clear" });
  }

  cancelResponse(): void {
    this.sendWire({ type: "response.cancel" });
  }

  truncateAssistantItem(itemId: string, audioEndMs: number): void {
    if (!itemId) return;
    this.sendWire({
      type: "conversation.item.truncate",
      item_id: itemId,
      content_index: 0,
      audio_end_ms: Math.max(0, Math.round(audioEndMs)),
    });
  }

  sendFunctionCallOutput(callId: string, outputJson: string, triggerResponse: boolean): void {
    this.sendWire({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: outputJson,
      },
    });
    if (triggerResponse) {
      this.sendWire({ type: "response.create" });
    }
  }

  injectSystemNote(text: string, triggerResponse: boolean): void {
    this.sendWire({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text }],
      },
    });
    if (triggerResponse) {
      this.sendWire({ type: "response.create" });
    }
  }

  sendUserText(text: string, triggerResponse: boolean): void {
    this.sendWire({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    if (triggerResponse) {
      this.sendWire({ type: "response.create" });
    }
  }

  async disconnect(): Promise<void> {
    this.closedManually = true;
    this.preReadyAudioQueue = [];
    this.sessionUpdatedAcked = false;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      ws.once("close", done);
      try {
        ws.close(1000, "stepvoice_shutdown");
      } catch {
        resolve();
      }
      setTimeout(done, 800).unref();
    });
  }

  private sendWire(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const wire = {
      event_id: `sv_${randomUUID().slice(0, 12)}`,
      ...payload,
    };
    this.ws.send(JSON.stringify(wire));
  }

  private handleRawMessage(raw: WebSocket.RawData): void {
    let event: RealtimeServerEvent;
    try {
      const str = typeof raw === "string" ? raw : raw.toString("utf8");
      event = JSON.parse(str) as RealtimeServerEvent;
    } catch {
      return;
    }

    switch (event.type) {
      case "session.created": {
        if (this.initialConfig) {
          this.sendWire({
            type: "session.update",
            session: this.initialConfig,
          });
        }
        break;
      }

      case "session.updated": {
        this.sessionUpdatedAcked = true;
        const sessionObj = event.session as { id?: string } | undefined;
        this.events.onSessionReady?.(sessionObj?.id);
        // Flush any buffered audio collected during the handshake window
        while (this.preReadyAudioQueue.length > 0) {
          const chunk = this.preReadyAudioQueue.shift();
          if (chunk) {
            this.sendWire({ type: "input_audio_buffer.append", audio: chunk });
          }
        }
        break;
      }

      case "input_audio_buffer.speech_started": {
        this.events.onSpeechStarted?.();
        break;
      }

      case "input_audio_buffer.speech_stopped": {
        this.events.onSpeechStopped?.();
        break;
      }

      case "conversation.item.input_audio_transcription.completed": {
        const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
        if (transcript) {
          this.events.onUserTranscript?.(transcript, true);
        }
        break;
      }

      case "response.audio.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (delta) {
          this.events.onAudioDelta?.(itemId, delta);
        }
        break;
      }

      case "response.audio_transcript.delta":
      case "response.text.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (delta) {
          this.events.onAssistantTranscriptDelta?.(itemId, delta);
        }
        break;
      }

      case "response.audio_transcript.done":
      case "response.text.done": {
        const text =
          typeof event.transcript === "string"
            ? event.transcript
            : typeof event.text === "string"
              ? event.text
              : "";
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (text) {
          this.events.onAssistantTranscriptDone?.(itemId, text);
        }
        break;
      }

      case "response.function_call_arguments.done": {
        const callId = typeof event.call_id === "string" ? event.call_id : "";
        const name = typeof event.name === "string" ? event.name : "";
        const argumentsJson = typeof event.arguments === "string" ? event.arguments : "{}";
        const itemId = typeof event.item_id === "string" ? event.item_id : undefined;
        if (callId && name) {
          this.events.onFunctionCall?.({ callId, name, argumentsJson, itemId });
        }
        break;
      }

      case "response.done": {
        const resp = event.response as { status?: string } | undefined;
        this.events.onResponseDone?.(resp?.status);
        break;
      }

      case "error": {
        const err = event.error as { code?: string; message?: string } | undefined;
        const code = err?.code || "realtime_error";
        const message = err?.message || (typeof event.message === "string" ? event.message : "Unknown realtime error");
        this.events.onError?.(code, message);
        break;
      }
    }
  }
}
