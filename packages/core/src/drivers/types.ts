import type {
  RealtimeFunctionCallEvent,
  RealtimeSessionUpdatePayload,
} from "@stepvoice/protocol";

export interface RealtimeDriverEvents {
  onConnected?: () => void;
  onSessionReady?: (sessionId?: string) => void;
  onSpeechStarted?: () => void;
  onSpeechStopped?: () => void;
  onUserTranscript?: (text: string, final: boolean) => void;
  onAssistantTranscriptDelta?: (itemId: string, delta: string) => void;
  onAssistantTranscriptDone?: (itemId: string, text: string) => void;
  onAudioDelta?: (itemId: string, deltaBase64: string) => void;
  onFunctionCall?: (call: RealtimeFunctionCallEvent) => void;
  onResponseDone?: (status?: string) => void;
  onError?: (code: string, message: string) => void;
  onDisconnected?: (reason: string) => void;
}

export interface RealtimeDriver {
  readonly name: string;
  connect(sessionConfig: RealtimeSessionUpdatePayload, events: RealtimeDriverEvents): Promise<void>;
  updateSession(patch: Partial<RealtimeSessionUpdatePayload>): void;
  appendAudio(pcm16Base64: string): void;
  commitAudioAndRespond(): void;
  clearInputAudio(): void;
  cancelResponse(): void;
  truncateAssistantItem(itemId: string, audioEndMs: number): void;
  sendFunctionCallOutput(callId: string, outputJson: string, triggerResponse: boolean): void;
  injectSystemNote(text: string, triggerResponse: boolean): void;
  sendUserText(text: string, triggerResponse: boolean): void;
  disconnect(): Promise<void>;
}

/**
 * Deterministic in-memory RealtimeDriver for unit tests and zero-cost local UI preview.
 */
export class MockRealtimeDriver implements RealtimeDriver {
  readonly name = "mock";
  events: RealtimeDriverEvents = {};
  sentCalls: Array<{ method: string; args: unknown[] }> = [];
  sessionConfig: RealtimeSessionUpdatePayload | null = null;
  connected = false;

  async connect(sessionConfig: RealtimeSessionUpdatePayload, events: RealtimeDriverEvents): Promise<void> {
    this.sessionConfig = { ...sessionConfig };
    this.events = events;
    this.connected = true;
    this.sentCalls.push({ method: "connect", args: [sessionConfig] });
    events.onConnected?.();
    events.onSessionReady?.("mock_session_1");
  }

  updateSession(patch: Partial<RealtimeSessionUpdatePayload>): void {
    this.sentCalls.push({ method: "updateSession", args: [patch] });
    if (this.sessionConfig) {
      this.sessionConfig = { ...this.sessionConfig, ...patch };
    }
  }

  appendAudio(pcm16Base64: string): void {
    this.sentCalls.push({ method: "appendAudio", args: [pcm16Base64.length] });
  }

  commitAudioAndRespond(): void {
    this.sentCalls.push({ method: "commitAudioAndRespond", args: [] });
  }

  clearInputAudio(): void {
    this.sentCalls.push({ method: "clearInputAudio", args: [] });
  }

  cancelResponse(): void {
    this.sentCalls.push({ method: "cancelResponse", args: [] });
  }

  truncateAssistantItem(itemId: string, audioEndMs: number): void {
    this.sentCalls.push({ method: "truncateAssistantItem", args: [itemId, audioEndMs] });
  }

  sendFunctionCallOutput(callId: string, outputJson: string, triggerResponse: boolean): void {
    this.sentCalls.push({
      method: "sendFunctionCallOutput",
      args: [callId, outputJson, triggerResponse],
    });
  }

  injectSystemNote(text: string, triggerResponse: boolean): void {
    this.sentCalls.push({ method: "injectSystemNote", args: [text, triggerResponse] });
  }

  sendUserText(text: string, triggerResponse: boolean): void {
    this.sentCalls.push({ method: "sendUserText", args: [text, triggerResponse] });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.sentCalls.push({ method: "disconnect", args: [] });
    this.events.onDisconnected?.("closed_by_client");
  }

  // Test helpers to simulate upstream StepFun/OpenAI server events
  emitSpeechStarted(): void {
    this.events.onSpeechStarted?.();
  }

  emitUserTranscript(text: string, final = true): void {
    this.events.onUserTranscript?.(text, final);
  }

  emitAudioDelta(itemId: string, deltaBase64: string): void {
    this.events.onAudioDelta?.(itemId, deltaBase64);
  }

  emitAssistantTranscript(itemId: string, text: string, done = false): void {
    if (done) this.events.onAssistantTranscriptDone?.(itemId, text);
    else this.events.onAssistantTranscriptDelta?.(itemId, text);
  }

  emitFunctionCall(call: RealtimeFunctionCallEvent): void {
    this.events.onFunctionCall?.(call);
  }

  emitResponseDone(status = "completed"): void {
    this.events.onResponseDone?.(status);
  }
}
