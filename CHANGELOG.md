# Changelog

## 0.1.4 — Zero-Install Built-In Native Mic for `Ctrl+T` + StepFun Idle Auto-Reconnect

- **Automatic Zero-Install Native Microphone Fallback inside `Ctrl+T`**:
  - Because Step Code's built-in `Ctrl+T` Electron WebView denies `getUserMedia`, StepVoice now automatically takes over the OS default microphone (`winmm.dll` `WAVE_MAPPER` on Windows — 0 dependencies, 0 external browser tabs needed; `ffmpeg`/`arecord` on macOS/Linux) while keeping speaker playback, live Voice Orb RMS animation, and scrolling captions directly inside `Ctrl+T`.
  - Includes automatic half-duplex acoustic echo ducking while AI speaks (+400ms tail) and a 1-click `🎧 全双工` headphone toggle.
- **Fixed StepFun `input_audio_buffer.append is not called` error**: `StepFunRealtimeDriver` tracks appended audio bytes and never commits empty PTT buffers.
- **Fixed StepFun vLLM chat-template `BadRequestError` (`deletes portions of the final message`)**: mid-conversation context updates now use `role: "user"` items and serialize `response.create` cleanly.
- **Graceful `code_1000` idle timeout handling + Auto-Reconnect**: StepFun's ~3-minute idle server close now transitions cleanly to `STANDBY` instead of red `ERROR`, auto-reconnecting transparently on speech, PTT, text input, or clicking `重连` / the Voice Orb.

## 0.1.3 — Clean Bookmarkable `http://127.0.0.1:18795/` Loopback URL

- **Fixed `Unauthorized: invalid StepVoice session token` when opening bare `http://127.0.0.1:18795/` in Step Code `Ctrl+T`**:
  - Step Code's LLM/UI often truncates or omits `?token=...` query strings in chat links, and users naturally bookmark bare `http://127.0.0.1:18795/`.
  - `GET /` on verified loopback (`Host` + `Origin` + `Sec-Fetch-Site !== "cross-site"` + `X-Frame-Options: DENY` + `frame-ancestors 'none'`) now serves the page directly with the per-run 256-bit WS token injected server-side, while `/ws` and `POST /webrtc/sdp` continue strictly enforcing the 256-bit token + loopback checks.

## 0.1.2 — Ctrl+T WebView Mic Permission Fallback & Dual-Client Audio Sync

- **Fixed "clicking start button appears unresponsive" inside Step Code `Ctrl+T` WebView**:
  - Previously, `getUserMedia` threw `Permission denied` (Step Code Electron WebView blocks mic permission by default) and wrote the error to text hidden *behind* `#startOverlay`, while blocking WebSocket connection.
  - Now WebSocket connects immediately on page load, speaker `AudioWorklet` unlocks independently of mic permission, `#startOverlay` always dismisses cleanly, and a visible banner offers a **1-click "在系统浏览器开启麦克风（保留侧边栏同步）"** bridge.
- **Added Multi-Client Sync in `LocalVoiceGateway`**: `Ctrl+T` stays live as a synced visual controller (orb, transcripts, approvals, mute/VAD/PTT controls) while an OS browser tab (`?role=audio`) handles hardware Chromium-AEC mic & speaker with zero duplicate audio echo.

## 0.1.1 — Live StepFun Schema Fix & `Ctrl+T` Side-Panel UX

- **Fixed StepFun `stepaudio-3-realtime` 400 error (`session.tools[0].function.name` missing)**: `StepFunRealtimeDriver` now serializes `session.tools` into StepFun's required nested `{ type: "function", function: { name, description, parameters } }` format while `CompatRealtimeDriver` keeps standard flat OpenAI Realtime tools.
- **Fail-fast handshake verification**: `StepFunRealtimeDriver.connect()` now awaits `session.updated` ACK and surfaces upstream `400`/schema errors immediately instead of silently succeeding on socket open.
- **No jarring popup window by default (`Ctrl+T` Side-Panel First)**: `stepvoice_start` and `/voice` now default to `open_window: false`, bind preferred loopback port `18795` (with automatic fallback), and return a clean local web URL designed for Step Code's built-in right-hand Browser panel (`Ctrl+T`).
- **Upgraded Side-Panel Voice Studio UI**: `@stepvoice/ui` now renders a full-height vertical voice studio with live scrolling transcript bubbles, reactive orb, inline approvals, and text whisper input (while staying single-file zero-CDN ~33 KiB).
- **Cross-platform macOS/Windows `pack:desktop`**: Automatically resolves `python3` on macOS/Linux and `python` on Windows.

## 0.1.0 — Full Phase 1 + Phase 2 + Phase 3 Architecture Release

### Phase 1 (Core MVP)
- Built zero-native-compile 4-package monorepo (`@stepvoice/protocol`, `@stepvoice/ui`, `@stepvoice/core`, `@stepvoice/plugin`).
- Native Step Code `pi-package` extension (`extensions/voice.ts`) reusing Step Code's `ModelRegistry` (`step-api` / `step` OAuth / `stepfun`).
- `StepFunRealtimeDriver` for `stepaudio-3-realtime` with server-side auth headers and `session.updated` ACK gating.
- Tier 1 zero-CDN single-file floating capsule (~25–30 KiB) with Chromium WebRTC APM AEC/NS/AGC and dual `AudioWorklet` capture/playout (`playedMs` precision barge-in flush).
- `SpokenWordDistiller` (code stripping, path shortening, adaptive progress throttling, 24 KiB UTF-8 byte cap) and First-Wins `ApprovalManager`.

### Phase 2 (Multi-Engine & Distribution Readiness)
- Added `OpenAIWebRTCDriver` supporting both OpenAI Realtime (`gpt-realtime`, `POST /v1/realtime/calls` multipart) and OpenAI Live (`gpt-live-1.2`, `POST /v1/live/sessions` + Instant Connect `POST /v1/live/connections`) via server-proxied WebRTC SDP handshake.
- Upgraded `@stepvoice/ui` capsule to auto-switch between WebSocket PCM16 AudioWorklet and native browser `RTCPeerConnection` + `oai-events` DataChannel.
- Added `CompatRealtimeDriver` for local/self-hosted OpenAI-Realtime-compatible gateways (`STEPVOICE_COMPAT_WS_URL`).
- Added `/voice provider <stepfun|openai|openai-live|compat|mock>` and multi-provider `/voice doctor`.
- Added GitHub Actions cross-OS CI workflow (`ubuntu`, `windows`, `macos` × Node 20/22/24) and npm pack checks.

### Phase 3 (Headless Sidecar, LAN Mobile PWA, ESP32-S3 Hardware & Standalone RPC CLI)
- Added Tier 2 `HeadlessSidecarBridge` + optional standalone Rust audio daemon (`sidecar/stepvoice-audio-daemon`) via `/voice mode headless`.
- Added Tier 3 `CompanionPairingManager` (`/voice companion on|off|code`) with single-use 6-digit pairing codes, responsive Mobile PWA mode, and raw binary 24kHz PCM16 + 255-byte caption ESP32-S3 WebSocket (`/esp32/ws`).
- Added ESP32-S3 C client header & wiring guide (`hardware/esp32-stepvoice-bridge/`).
- Added standalone `stepvoice-rpc` CLI entrypoint to attach StepVoice to any `step --mode rpc` subprocess.
