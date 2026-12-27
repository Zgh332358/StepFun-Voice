export type VoiceSessionState =
  | "OFF"
  | "CONNECTING"
  | "STANDBY"
  | "LISTENING"
  | "THINKING"
  | "DELEGATING"
  | "SPEAKING"
  | "INTERRUPTED"
  | "ERROR";

export type ActivationMode = "vad" | "ptt";
export type OutputMode = "audio" | "brief" | "tool-only";
export type VadPreset = "coding" | "chat";
export type ProviderKind = "stepfun" | "openai" | "openai-live" | "compat" | "mock";
export type AudioPlaneMode = "capsule" | "headless";
export type TransportMediaKind = "ws-pcm" | "webrtc";

export interface VoiceConfig {
  provider: ProviderKind;
  model: string;
  voice: string;
  wsUrl?: string;
  apiBaseUrl?: string;
  audioPlane: AudioPlaneMode;
  activationMode: ActivationMode;
  outputMode: OutputMode;
  vadPreset: VadPreset;
  idleTimeoutSeconds: number;
  maxSessionMinutes: number;
  autoOpenCapsule: boolean;
  sampleRate: 24000;
}

export interface VadConfig {
  type: "server_vad";
  threshold: number;
  prefix_padding_ms: number;
  silence_duration_ms: number;
}

export const VAD_PRESETS: Record<VadPreset, VadConfig> = {
  // Coding-tuned VAD tolerates brief thinking pauses around variable names and logic
  coding: {
    type: "server_vad",
    threshold: 0.5,
    prefix_padding_ms: 350,
    silence_duration_ms: 650,
  },
  // Snappy conversational VAD aligned with OpenAI realtime-voice-component defaults
  chat: {
    type: "server_vad",
    threshold: 0.5,
    prefix_padding_ms: 300,
    silence_duration_ms: 250,
  },
};

export const DEFAULT_STEPFUN_MODEL = "stepaudio-3-realtime";
export const DEFAULT_STEPFUN_WS_URL = "wss://api.stepfun.com/v1/realtime";
export const DEFAULT_STEPFUN_VOICE = "qingchunshaonv";

export const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime";
export const DEFAULT_OPENAI_LIVE_MODEL = "gpt-live-1.2";
export const DEFAULT_OPENAI_API_BASE = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_VOICE = "marin";

export const STEPFUN_VOICES = [
  { id: "qingchunshaonv", label: "青春少女 (Default Female)" },
  { id: "wenrounansheng", label: "温柔男声 (Default Male)" },
  { id: "cixingnansheng", label: "磁性男声" },
  { id: "linjiajiejie", label: "邻家姐姐" },
  { id: "zhixingjiejie", label: "知性姐姐" },
  { id: "qingniandaxuesheng", label: "青年大学生" },
] as const;

export const OPENAI_VOICES = [
  { id: "marin", label: "Marin (Default)" },
  { id: "cedar", label: "Cedar" },
  { id: "alloy", label: "Alloy" },
  { id: "ash", label: "Ash" },
  { id: "coral", label: "Coral" },
  { id: "sage", label: "Sage" },
  { id: "shimmer", label: "Shimmer" },
  { id: "verse", label: "Verse" },
] as const;

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  provider: "stepfun",
  model: DEFAULT_STEPFUN_MODEL,
  voice: DEFAULT_STEPFUN_VOICE,
  audioPlane: "capsule",
  activationMode: "vad",
  outputMode: "audio",
  vadPreset: "coding",
  idleTimeoutSeconds: 45,
  maxSessionMinutes: 30,
  autoOpenCapsule: false,
  sampleRate: 24000,
};

export function defaultModelForProvider(provider: ProviderKind): string {
  switch (provider) {
    case "stepfun":
      return DEFAULT_STEPFUN_MODEL;
    case "openai":
      return DEFAULT_OPENAI_REALTIME_MODEL;
    case "openai-live":
      return DEFAULT_OPENAI_LIVE_MODEL;
    case "compat":
      return "default";
    case "mock":
      return "mock-realtime";
  }
}

export function defaultVoiceForProvider(provider: ProviderKind): string {
  switch (provider) {
    case "openai":
    case "openai-live":
      return DEFAULT_OPENAI_VOICE;
    default:
      return DEFAULT_STEPFUN_VOICE;
  }
}

export function transportMediaForProvider(provider: ProviderKind): TransportMediaKind {
  return provider === "openai" || provider === "openai-live" ? "webrtc" : "ws-pcm";
}

export interface PendingApprovalSummary {
  token: string;
  title: string;
  message: string;
  options: string[];
  createdAt: number;
}

export interface CompanionPairingSummary {
  active: boolean;
  code: string;
  lanUrl: string;
  esp32WsUrl: string;
  expiresAt: number;
  pairedClients: number;
}

export type MicSourceKind = "none" | "browser" | "native";

export interface VoiceSnapshot {
  state: VoiceSessionState;
  provider: ProviderKind;
  transportMedia: TransportMediaKind;
  audioPlane: AudioPlaneMode;
  model: string;
  voice: string;
  activationMode: ActivationMode;
  outputMode: OutputMode;
  vadPreset: VadPreset;
  muted: boolean;
  micSource: MicSourceKind;
  headphoneMode: boolean;
  connected: boolean;
  companionConnected: boolean;
  userTranscript: string;
  assistantTranscript: string;
  activeTool: string | null;
  pendingApproval: PendingApprovalSummary | null;
  pairing: CompanionPairingSummary | null;
  sessionElapsedSec: number;
  lastError: string | null;
  capsuleUrl: string | null;
}

/** Messages sent from Localhost/LAN Gateway -> Browser/WebView/Mobile Capsule */
export type GatewayToCompanionMessage =
  | { type: "snapshot"; snapshot: VoiceSnapshot }
  | { type: "audio.delta"; itemId: string; deltaBase64: string }
  | { type: "audio.clear"; reason: "barge_in" | "cancel" | "shutdown" }
  | { type: "mic.level"; rms: number }
  | { type: "transcript.user"; text: string; final: boolean }
  | { type: "transcript.assistant"; text: string; final: boolean }
  | { type: "approval.show"; approval: PendingApprovalSummary }
  | { type: "approval.clear"; token: string }
  | { type: "webrtc.start"; provider: "openai" | "openai-live"; sdpEndpoint: string }
  | { type: "webrtc.dc_send"; payload: Record<string, unknown> }
  | { type: "webrtc.stop" }
  | { type: "metrics"; ttfaMs?: number; rttMs?: number }
  | { type: "error"; code: string; message: string };

/** Messages sent from Browser/WebView/Mobile Capsule -> Localhost/LAN Gateway */
export type CompanionToGatewayMessage =
  | { type: "audio.append"; audioBase64: string; rms?: number }
  | { type: "audio.commit" }
  | { type: "audio.barge_in"; itemId?: string; playedMs: number }
  | { type: "audio.played"; itemId: string; playedMs: number }
  | { type: "native_mic.start" }
  | { type: "native_mic.stop" }
  | { type: "webrtc.connected" }
  | { type: "webrtc.disconnected"; reason?: string }
  | { type: "webrtc.dc_event"; event: Record<string, unknown> }
  | { type: "ptt.start" }
  | { type: "ptt.end" }
  | { type: "control.mute"; muted: boolean }
  | { type: "control.headphone"; enabled: boolean }
  | { type: "control.mode"; activationMode?: ActivationMode; outputMode?: OutputMode; vadPreset?: VadPreset }
  | { type: "control.wake" }
  | { type: "control.standby" }
  | { type: "control.reconnect" }
  | { type: "control.disconnect" }
  | { type: "control.open_external" }
  | { type: "client.role"; role: "full" | "audio" | "monitor" }
  | { type: "approval.choose"; token: string; choiceIndex: number }
  | { type: "text.send"; text: string };
