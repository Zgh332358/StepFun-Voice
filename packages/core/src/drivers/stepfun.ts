import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type {
  RealtimeFunctionToolSpec,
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
 * - Formats `session.tools` into StepFun's nested `{ type: "function", function: { name, description, parameters } }`
 *   schema (required by StepFun Realtime API; flat OpenAI schema triggers HTTP/WS 400 `session.tools[0].function.name`).
 * - Waits for `session.updated` ACK during `connect()` so schema/auth errors surface immediately rather than silently failing.
 * - Supports full-duplex barge-in (`response.cancel` + `conversation.item.truncate`) and deduplicated function call parsing.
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
  private appendedAudioBytes = 0;
  private responseInFlight = false;
  private readonly dispatchedCallIds = new Set<string>();
  private readonly callNamesById = new Map<string, string>();
  private resolveHandshake: (() => void) | null = null;
  private rejectHandshake: ((err: Error) => void) | null = null;

  constructor(options: StepFunDriverOptions) {
    this.options = options;
  }

  /**
   * StepFun `stepaudio-3-realtime` requires Chat-Completions-style nested `function` tool objects.
   * Subclasses (such as CompatRealtimeDriver) can override this for flat OpenAI Realtime servers.
   */
  protected formatSessionForWire(
    patch: Partial<RealtimeSessionUpdatePayload>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...patch };
    if (Array.isArray(patch.tools)) {
      out.tools = patch.tools.map((tool: RealtimeFunctionToolSpec) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }
    return out;
  }

  async connect(sessionConfig: RealtimeSessionUpdatePayload, events: RealtimeDriverEvents): Promise<void> {
    this.initialConfig = sessionConfig;
    this.events = events;
    this.sessionUpdatedAcked = false;
    this.preReadyAudioQueue = [];
    this.closedManually = false;
    this.appendedAudioBytes = 0;
    this.responseInFlight = false;
    this.dispatchedCallIds.clear();
    this.callNamesById.clear();

    const timeoutMs = this.options.connectTimeoutMs ?? 12_000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.resolveHandshake = null;
        this.rejectHandshake = null;
        resolve();
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.resolveHandshake = null;
        this.rejectHandshake = null;
        try {
          this.ws?.close(1000, "handshake_failed");
        } catch {
          // ignore
        }
        reject(err);
      };

      this.resolveHandshake = finishOk;
      this.rejectHandshake = finishErr;

      const timer = setTimeout(() => {
        finishErr(new Error(`StepFun Realtime session handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const headers: Record<string, string> = {
        ...(this.options.extraHeaders ?? {}),
        Authorization: `Bearer ${this.options.apiKey}`,
      };

      const ws = new WebSocket(this.options.wsUrl, { headers });
      this.ws = ws;

      ws.on("open", () => {
        this.events.onConnected?.();
      });

      ws.on("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!settled) {
          finishErr(new Error(`StepFun Realtime WebSocket error: ${msg}`));
          return;
        }
        this.events.onError?.("ws_error", msg);
      });

      ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf?.toString("utf8") || `code_${code}`;
        if (!settled) {
          finishErr(new Error(`StepFun Realtime closed during handshake (${code}): ${reason}`));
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
      session: this.formatSessionForWire(patch),
    });
  }

  appendAudio(pcm16Base64: string): void {
    if (!pcm16Base64) return;
    if (!this.sessionUpdatedAcked) {
      if (this.preReadyAudioQueue.length >= MAX_PRE_READY_AUDIO_QUEUE) {
        this.preReadyAudioQueue.shift();
      }
      this.preReadyAudioQueue.push(pcm16Base64);
      return;
    }
    this.appendedAudioBytes += Math.floor((pcm16Base64.length * 3) / 4);
    this.sendWire({
      type: "input_audio_buffer.append",
      audio: pcm16Base64,
    });
  }

  commitAudioAndRespond(): void {
    // Guard against StepFun `input_audio_buffer.append is not called` error when 0 audio frames were captured
    if (this.appendedAudioBytes === 0) return;
    this.appendedAudioBytes = 0;
    this.sendWire({ type: "input_audio_buffer.commit" });
    this.requestResponse();
  }

  clearInputAudio(): void {
    this.preReadyAudioQueue = [];
    this.appendedAudioBytes = 0;
    this.sendWire({ type: "input_audio_buffer.clear" });
  }

  cancelResponse(): void {
    this.responseInFlight = false;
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
      this.requestResponse();
    }
  }

  injectSystemNote(text: string, triggerResponse: boolean): void {
    // StepAudio's vLLM chat template only allows `system` at message index 0;
    // sending mid-conversation `role: "system"` triggers BadRequestError 400.
    // Deliver mid-turn context cleanly as a bracketed user note instead.
    this.sendWire({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    if (triggerResponse) {
      this.requestResponse();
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
      this.requestResponse();
    }
  }

  private requestResponse(): void {
    if (this.responseInFlight) {
      this.sendWire({ type: "response.cancel" });
    }
    this.responseInFlight = true;
    this.sendWire({ type: "response.create" });
  }

  async disconnect(): Promise<void> {
    this.closedManually = true;
    this.preReadyAudioQueue = [];
    this.sessionUpdatedAcked = false;
    this.resolveHandshake = null;
    this.rejectHandshake = null;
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

  private emitFunctionCallOnce(callId: string, name: string, argumentsJson: string, itemId?: string): void {
    if (!callId || !name || this.dispatchedCallIds.has(callId)) return;
    this.dispatchedCallIds.add(callId);
    if (this.dispatchedCallIds.size > 256) {
      const oldest = this.dispatchedCallIds.values().next().value;
      if (oldest) this.dispatchedCallIds.delete(oldest);
    }
    this.events.onFunctionCall?.({ callId, name, argumentsJson, itemId });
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
            session: this.formatSessionForWire(this.initialConfig),
          });
        } else {
          this.sessionUpdatedAcked = true;
          this.resolveHandshake?.();
        }
        break;
      }

      case "session.updated": {
        this.sessionUpdatedAcked = true;
        const sessionObj = event.session as { id?: string } | undefined;
        this.events.onSessionReady?.(sessionObj?.id);
        this.resolveHandshake?.();
        while (this.preReadyAudioQueue.length > 0) {
          const chunk = this.preReadyAudioQueue.shift();
          if (chunk) {
            this.appendedAudioBytes += Math.floor((chunk.length * 3) / 4);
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
        this.appendedAudioBytes = 0;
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

      case "response.output_item.added": {
        const item = event.item as { type?: string; call_id?: string; name?: string } | undefined;
        if (item?.type === "function_call" && item.call_id && item.name) {
          this.callNamesById.set(item.call_id, item.name);
        }
        break;
      }

      case "response.function_call_arguments.done": {
        const callId = typeof event.call_id === "string" ? event.call_id : "";
        const name =
          (typeof event.name === "string" && event.name) ||
          this.callNamesById.get(callId) ||
          "";
        const argumentsJson = typeof event.arguments === "string" ? event.arguments : "{}";
        const itemId = typeof event.item_id === "string" ? event.item_id : undefined;
        this.emitFunctionCallOnce(callId, name, argumentsJson, itemId);
        break;
      }

      case "response.output_item.done": {
        const item = event.item as
          | { type?: string; id?: string; call_id?: string; name?: string; arguments?: string }
          | undefined;
        if (item?.type === "function_call" && item.call_id && item.name) {
          this.emitFunctionCallOnce(item.call_id, item.name, item.arguments || "{}", item.id);
        }
        break;
      }

      case "response.done": {
        this.responseInFlight = false;
        const resp = event.response as { status?: string } | undefined;
        this.events.onResponseDone?.(resp?.status);
        break;
      }

      case "error": {
        this.responseInFlight = false;
        const err = event.error as { code?: string | number; message?: string } | undefined;
        const code = err?.code !== undefined ? String(err.code) : "realtime_error";
        const message = err?.message || (typeof event.message === "string" ? event.message : "Unknown realtime error");
        if (this.rejectHandshake) {
          this.rejectHandshake(new Error(`StepFun Realtime rejected session (${code}): ${message}`));
          return;
        }
        this.events.onError?.(code, message);
        break;
      }
    }
  }
}
