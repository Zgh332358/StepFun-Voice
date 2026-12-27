---
name: stepvoice
description: Launch and control StepVoice embedded full-duplex real-time voice interaction in Step Code (StepFun stepaudio-3-realtime, OpenAI WebRTC/Live, Chromium-AEC floating capsule, spoken summary distillation, and Phone/ESP32 companion pairing).
---

# StepVoice · 嵌入式实时语音交互

使用 `stepvoice` MCP 工具集为当前 Step Code 会话开启全双工实时语音交互：

## 可用工具

1. **`stepvoice_doctor`**：体检当前环境——检查 Step Code 的 StepFun / OpenAI 登录态、Realtime 端点、Chromium AEC 浏览器与局域网 IP。
2. **`stepvoice_start`**：启动本地鉴权音频网关与实时语音连接（默认 `provider: "stepfun"`, `model: "stepaudio-3-realtime"`, `vad_preset: "coding"`），自动弹出 390×170 无边框 Chromium-AEC 悬浮胶囊（支持外放随时打断），并返回 `capsuleUrl`（也可直接在 Step Code 右侧浏览器面板 `Ctrl+T` 中打开）。
3. **`stepvoice_status`**：查看实时会话状态、最新转写、当前激活模式与待处理语音指令队列。
4. **`stepvoice_read_voice_queue`**：取出用户通过语音胶囊下达的编码任务或中途纠偏指令。
5. **`stepvoice_speak`**：将代码回复自动剥离代码块和冗长路径，蒸馏为 1–2 句自然口语通过实时语音播报给用户。
6. **`stepvoice_companion`**：按需开启/关闭 Tier 3 局域网 6 位一次性配对码，让手机 PWA 或 ESP32-S3 桌面硬件成为 Step Code 无线语音外设。
7. **`stepvoice_stop`**：优雅停止语音会话与伴侣网关，释放麦克风和本地端口。

## 交互规范

- 当用户说「开启语音」「打开 StepVoice」「语音体检」时，优先调用 `stepvoice_doctor` 或 `stepvoice_start`。
- 语音模式下完成编码任务后，回复末尾保留 1–2 句不含原始路径与代码块的口语总结，并调用 `stepvoice_speak` 播报结论。
- 绝不在回复中暴露任何本地凭据文件内容或密钥。
