import { randomUUID } from "node:crypto";
import type {
  RealtimeServerEvent,
  RealtimeSessionUpdatePayload,
} from "@stepvoice/protocol";
import { deriveOpenAIEndpoints } from "../auth.js";
import type { RealtimeDriver, RealtimeDriverEvents } from "./types.js";

export interface OpenAIWebRTCDriverOptions {
  variant: "openai" | "openai-live";
  model: string;
  apiKey: string;
  apiBaseUrl?: string;
  extraHeaders?: Record<string, string>;
  /** Callback to send JSON events down to the browser's `oai-events` WebRTC DataChannel */
  sendDataChannelEvent: (payload: Record<string, unknown>) => void;
  /** Optional custom fetch implementation for unit tests */
  fetchFn?: typeof fetch;
}

export interface SdpExchangeResult {
  answerSdp: string;
  connectionId?: string;
  sessionId?: string;
}

/**
 * OpenAI Realtime (`gpt-realtime`) & OpenAI Live (`gpt-live-1.2`) Server-Proxied WebRTC Driver.
 *
 * Mirrors the exact security & protocol design of `openai/realtime-voice-component` and
 * `openai/openai-live-console`:
 * - API key stays strictly inside the local Node plugin process (never enters browser memory).
 * - Browser creates local SDP Offer (with Chromium WebRTC APM AEC/NS/AGC + Opus) and POSTs it to
 *   our local gateway `/webrtc/sdp`, which delegates to `exchangeSdp()`.
 * - For `openai`: multipart FormData (`sdp` + `session`) -> `POST /v1/realtime/calls`.
 * - For `openai-live`: JSON `{ sdp, session }` -> `POST /v1/live/sessions` (or Instant Connect
 *   pre-warm ticket via `prepareInstantConnection()` -> `POST /v1/live/connections`).
 * - Control/tool/barge-in events flow over the browser's `oai-events` DataChannel bridged into
 *   `handleDataChannelEvent()`.
 */
export class OpenAIWebRTCDriver implements RealtimeDriver {
  readonly name: string;
  private readonly options: OpenAIWebRTCDriverOptions;
  private readonly fetchFn: typeof fetch;
  private events: RealtimeDriverEvents = {};
  private sessionConfig: RealtimeSessionUpdatePayload | null = null;
  private connected = false;
  private instantTicket: { answerSdp: string; connectionId?: string; expiresAt: number } | null = null;

  constructor(options: OpenAIWebRTCDriverOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.name = options.variant === "openai-live" ? "openai-live-webrtc" : "openai-realtime-webrtc";
  }

  async connect(sessionConfig: RealtimeSessionUpdatePayload, events: RealtimeDriverEvents): Promise<void> {
    this.sessionConfig = sessionConfig;
    this.events = events;
    // WebRTC peer is brought up by the Chromium capsule calling POST /webrtc/sdp.
    // Mark control channel ready for handshake immediately.
    this.events.onConnected?.();
  }

  /**
   * Perform the server-side authenticated SDP Offer -> Answer exchange with OpenAI.
   * Called by LocalVoiceGateway when the Tier 1 capsule posts its local WebRTC SDP offer.
   */
  async exchangeSdp(offerSdp: string): Promise<SdpExchangeResult> {
    if (!offerSdp || !offerSdp.includes("v=0")) {
      throw new Error("Invalid WebRTC SDP offer");
    }

    // Consume valid Instant Connect ticket if prepared for openai-live
    if (
      this.options.variant === "openai-live" &&
      this.instantTicket &&
      Date.now() < this.instantTicket.expiresAt - 30_000
    ) {
      const ticket = this.instantTicket;
      this.instantTicket = null;
      return { answerSdp: ticket.answerSdp, connectionId: ticket.connectionId };
    }

    const endpoints = deriveOpenAIEndpoints(this.options.apiBaseUrl);
    const baseHeaders: Record<string, string> = {
      ...(this.options.extraHeaders ?? {}),
      Authorization: `Bearer ${this.options.apiKey}`,
    };

    if (this.options.variant === "openai-live") {
      const liveBody = {
        sdp: offerSdp,
        session: this.buildLiveSessionPayload(),
      };
      const resp = await this.fetchFn(endpoints.liveSessionsUrl, {
        method: "POST",
        headers: { ...baseHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(liveBody),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`OpenAI Live SDP exchange failed (${resp.status}): ${text.slice(0, 300)}`);
      }
      const contentType = resp.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const json = (await resp.json()) as { sdp?: string; answer?: { sdp?: string }; id?: string };
        const answerSdp = json.sdp ?? json.answer?.sdp ?? "";
        if (!answerSdp) throw new Error("OpenAI Live response missing answer SDP");
        return { answerSdp, sessionId: json.id };
      }
      return { answerSdp: await resp.text() };
    }

    // Standard OpenAI Realtime unified WebRTC handshake (`POST /v1/realtime/calls` multipart)
    const form = new FormData();
    form.set("sdp", offerSdp);
    form.set("session", JSON.stringify(this.buildRealtimeSessionPayload()));

    const resp = await this.fetchFn(endpoints.realtimeCallsUrl, {
      method: "POST",
      headers: baseHeaders,
      body: form,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`OpenAI Realtime SDP exchange failed (${resp.status}): ${text.slice(0, 300)}`);
    }
    const answerSdp = await resp.text();
    if (!answerSdp.includes("v=0")) {
      throw new Error("OpenAI Realtime returned malformed answer SDP");
    }
    return { answerSdp };
  }

  /**
   * Optional Instant Connect preparation for `openai-live` (`POST /v1/live/connections`),
   * matching `openai/openai-live-esp32` docs/core.md.
   */
  async prepareInstantConnection(offerSdp: string): Promise<{ connectionId?: string; expiresAt: number }> {
    const endpoints = deriveOpenAIEndpoints(this.options.apiBaseUrl);
    const resp = await this.fetchFn(endpoints.liveConnectionsUrl, {
      method: "POST",
      headers: {
        ...(this.options.extraHeaders ?? {}),
        Authorization: `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sdp: offerSdp,
        session: this.buildLiveSessionPayload(),
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`OpenAI Live Instant Connect failed (${resp.status}): ${text.slice(0, 300)}`);
    }
    const json = (await resp.json()) as { sdp?: string; id?: string; expires_at?: number };
    const answerSdp = json.sdp ?? "";
    if (!answerSdp) throw new Error("Instant Connect response missing SDP");
    const expiresAt = json.expires_at ? json.expires_at * 1000 : Date.now() + 3600_000;
    this.instantTicket = { answerSdp, connectionId: json.id, expiresAt };
    return { connectionId: json.id, expiresAt };
  }

  /** Invoked when browser WebRTC PeerConnection & `oai-events` DataChannel become open */
  notifyPeerConnected(): void {
    this.connected = true;
    this.events.onSessionReady?.(this.options.variant);
  }

  notifyPeerDisconnected(reason = "peer_closed"): void {
    this.connected = false;
    this.events.onDisconnected?.(reason);
  }

  /** Bridge incoming JSON events received on the browser's `oai-events` DataChannel */
  handleDataChannelEvent(event: RealtimeServerEvent): void {
    switch (event.type) {
      case "session.started":
      case "session.created":
      case "session.updated": {
        const s = event.session as { id?: string } | undefined;
        this.events.onSessionReady?.(s?.id);
        break;
      }
      case "input_audio_buffer.speech_started":
        this.events.onSpeechStarted?.();
        break;
      case "input_audio_buffer.speech_stopped":
        this.events.onSpeechStopped?.();
        break;
      case "conversation.item.input_audio_transcription.completed": {
        const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
        if (transcript) this.events.onUserTranscript?.(transcript, true);
        break;
      }
      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
      case "response.text.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (delta) this.events.onAssistantTranscriptDelta?.(itemId, delta);
        break;
      }
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
      case "response.text.done": {
        const text =
          typeof event.transcript === "string"
            ? event.transcript
            : typeof event.text === "string"
              ? event.text
              : "";
        const itemId = typeof event.item_id === "string" ? event.item_id : "";
        if (text) this.events.onAssistantTranscriptDone?.(itemId, text);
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
        this.events.onError?.(err?.code || "openai_webrtc_error", err?.message || "Unknown OpenAI WebRTC error");
        break;
      }
    }
  }

  updateSession(patch: Partial<RealtimeSessionUpdatePayload>): void {
    if (this.sessionConfig) {
      this.sessionConfig = { ...this.sessionConfig, ...patch };
    }
    this.sendDc({ type: "session.update", session: patch });
  }

  appendAudio(): void {
    // Media flows directly over WebRTC SRTP/Opus track — no base64 WS audio needed!
  }

  commitAudioAndRespond(): void {
    this.sendDc({ type: "input_audio_buffer.commit" });
    this.sendDc({ type: "response.create" });
  }

  clearInputAudio(): void {
    this.sendDc({ type: "input_audio_buffer.clear" });
  }

  cancelResponse(): void {
    this.sendDc({ type: "response.cancel" });
  }

  truncateAssistantItem(itemId: string, audioEndMs: number): void {
    if (!itemId) return;
    this.sendDc({
      type: "conversation.item.truncate",
      item_id: itemId,
      content_index: 0,
      audio_end_ms: Math.max(0, Math.round(audioEndMs)),
    });
  }

  sendFunctionCallOutput(callId: string, outputJson: string, triggerResponse: boolean): void {
    this.sendDc({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: outputJson,
      },
    });
    if (triggerResponse) {
      this.sendDc({ type: "response.create" });
    }
  }

  injectSystemNote(text: string, triggerResponse: boolean): void {
    this.sendDc({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text }],
      },
    });
    if (triggerResponse) {
      this.sendDc({ type: "response.create" });
    }
  }

  sendUserText(text: string, triggerResponse: boolean): void {
    this.sendDc({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    if (triggerResponse) {
      this.sendDc({ type: "response.create" });
    }
  }

  async disconnect(): Promise<void> {
    if (this.connected && this.options.variant === "openai-live") {
      this.sendDc({ type: "session.close" });
    }
    this.connected = false;
    this.instantTicket = null;
  }

  private sendDc(payload: Record<string, unknown>): void {
    this.options.sendDataChannelEvent({
      event_id: `sv_oai_${randomUUID().slice(0, 10)}`,
      ...payload,
    });
  }

  private buildRealtimeSessionPayload(): Record<string, unknown> {
    const cfg = this.sessionConfig;
    return {
      type: "realtime",
      model: this.options.model,
      instructions: cfg?.instructions ?? "",
      audio: {
        input: {
          turn_detection: cfg?.turn_detection ?? null,
        },
        output: {
          voice: cfg?.voice ?? "marin",
        },
      },
      tools: cfg?.tools ?? [],
      tool_choice: cfg?.tool_choice ?? "auto",
    };
  }

  private buildLiveSessionPayload(): Record<string, unknown> {
    const cfg = this.sessionConfig;
    return {
      model: this.options.model,
      instructions: cfg?.instructions ?? "",
      audio: {
        output: { voice: cfg?.voice ?? "marin" },
      },
      // Client-managed delegation lets Step Code stay the sole deep coding brain
      delegation: { type: "client" },
      tools: cfg?.tools ?? [],
    };
  }
}
