import type { RealtimeFunctionToolSpec } from "./tools.js";
import type { VadConfig } from "./events.js";

export interface RealtimeSessionUpdatePayload {
  modalities: Array<"text" | "audio">;
  instructions: string;
  voice: string;
  input_audio_format: "pcm16";
  output_audio_format: "pcm16";
  turn_detection: VadConfig | null;
  tools: RealtimeFunctionToolSpec[];
  tool_choice: "auto" | "none" | "required";
  temperature?: number;
  max_response_output_tokens?: number | "inf";
}

export interface RealtimeServerEvent {
  type: string;
  event_id?: string;
  [key: string]: unknown;
}

export interface RealtimeFunctionCallEvent {
  callId: string;
  name: string;
  argumentsJson: string;
  itemId?: string;
}
