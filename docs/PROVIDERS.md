# StepVoice 引擎与音频面配置指南

## 1. 语音引擎（`/voice provider <id>`）

| 引擎 ID | 默认模型 | 传输方式 | 凭据来源（按优先级） |
| :--- | :--- | :--- | :--- |
| **`stepfun`**（默认） | `stepaudio-3-realtime` | 本地 WS 代理（24kHz PCM16） | `STEPVOICE_API_KEY` / `STEPFUN_API_KEY` → Step Code 登录态（`step-api` → `step` Step Plan OAuth → `stepfun`） |
| **`openai`** | `gpt-realtime` | 浏览器原生 **WebRTC SRTP/Opus**（本地网关代理 `POST /v1/realtime/calls` SDP） | `STEPVOICE_OPENAI_API_KEY` / `OPENAI_API_KEY` → Step Code `openai` / `openai-codex` |
| **`openai-live`** | `gpt-live-1.2` | 浏览器原生 **WebRTC SRTP/Opus**（代理 `POST /v1/live/sessions` + Client Delegation） | 同上 |
| **`compat`** | `default` | 通用 OpenAI Realtime 兼容 WS（如 Hugging Face `speech-to-speech`、自建 Whisper+LLM+TTS） | `STEPVOICE_COMPAT_WS_URL` + 可选 `STEPVOICE_COMPAT_API_KEY` |
| **`mock`** | `mock-realtime` | 离线内存模拟 | 无需 Key |

> **安全边界**：无论哪种引擎，API Key 均仅存留在本地 Node 进程内存中，绝不下发到浏览器前端、手机端或 ESP32 设备。

## 2. 三层音频面（Audio Plane）

- **Tier 1（默认 · `/voice mode capsule`）**：零编译单文件离线悬浮胶囊，直接白嫖 Chromium/Edge 原生 WebRTC APM 硬件级回声消除（AEC + NS + AGC），外放语音也能毫秒级打断。
- **Tier 2（可选无窗 · `/voice mode headless`）**：适合纯 SSH/极客终端，按需编译 `sidecar/stepvoice-audio-daemon` 放入 `~/.stepvoice/bin/`，不污染主 npm 包。
- **Tier 3（可选伴侣 · `/voice companion on`）**：默认完全关闭；开启后生成 5 分钟一次性 6 位配对码，支持：
  - **手机 PWA**：同一 Wi-Fi 打开终端显示的 `http://<LAN_IP>:<PORT>/pair`，输码即变身无线语音遥控器（带大图拇指 PTT 与审批按钮）；
  - **ESP32-S3 硬件**：按 `hardware/esp32-stepvoice-bridge/stepvoice_client.h` 连接 `/esp32/ws`，收发原始 24kHz PCM16 二进制帧与 ≤255 字节 UTF-8 字幕块。

## 3. 外部 IDE / 独立 RPC 挂载

无需修改 Step Code，可直接把 StepVoice 挂载到任意 `step --mode rpc` 子进程：

```bash
npx stepvoice-rpc --provider stepfun
npx stepvoice-rpc --provider openai-live --companion
```
