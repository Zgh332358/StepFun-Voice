---
name: stepvoice
description: Launch and control StepVoice embedded full-duplex real-time voice interaction in Step Code (StepFun stepaudio-3-realtime, OpenAI WebRTC/Live, Ctrl+T side-panel web UI with Chromium AEC, spoken summary distillation, and Phone/ESP32 companion pairing).
---

# StepVoice · 嵌入式实时语音交互

使用 `stepvoice` MCP 工具集为当前 Step Code 会话开启全双工实时语音交互：

## 可用工具

1. **`stepvoice_doctor`**：体检当前环境——检查 Step Code 的 StepFun / OpenAI 登录态、Realtime 端点、浏览器与局域网 IP。
2. **`stepvoice_start`**：启动本地鉴权音频网关与实时语音连接（默认 `provider: "stepfun"`, `model: "stepaudio-3-realtime"`, `vad_preset: "coding"`, **`open_window: false` 不弹外部窗口**），返回本地网页 `url`（默认端口 `18795`）。
3. **`stepvoice_status`**：查看实时会话状态、最新转写、当前激活模式与待处理语音指令队列。
4. **`stepvoice_read_voice_queue`**：取出用户通过语音页面下达的编码任务或中途纠偏指令。
5. **`stepvoice_speak`**：将代码回复自动剥离代码块和冗长路径，蒸馏为 1–2 句自然口语通过实时语音播报给用户。
6. **`stepvoice_companion`**：按需开启/关闭 Tier 3 局域网 6 位一次性配对码，让手机 PWA 或 ESP32-S3 桌面硬件成为 Step Code 无线语音外设。
7. **`stepvoice_stop`**：优雅停止语音会话与伴侣网关，释放麦克风和本地端口。

## 交互与故障处理规范

- 启动语音后，**不要自动弹出外部独立浏览器窗口**（除非用户明确要求 `open_window: true`）；直接把 `stepvoice_start` 返回的 `url` 展示给用户，并提示按 **`Ctrl+T`** 在 Step Code 右侧浏览器面板内打开即可。
- 语音模式下完成编码任务后，回复末尾保留 1–2 句不含原始路径与代码块的口语总结，并调用 `stepvoice_speak` 播报结论。
- 若遇到连接或工具调用报错，**直接向用户如实回报报错信息**，不要自行修改 `~/.stepcode/plugins/stepvoice` 文件或强杀正在运行的 MCP 进程（强杀会导致连接器断连并出现 `Tool not found`）。
- 绝不在回复中暴露任何本地凭据文件内容或密钥。
