# StepVoice — 面向 Step Code 的轻量化嵌入式实时语音交互插件架构设计

> **版本**：`v1.0 Blueprint` · **目标宿主**：`stepfun-ai/Step-Code`（CLI + Desktop） · **定位**：长期复用 / 社区分发级开源插件（`pi-package`）

---

## 1. 设计目标与第一性原理取舍

要在编程 Agent（Step Code）里复刻 OpenAI（GPT-Live / Realtime API）级别的实时语音交互体验，同时兼顾**极度轻量、零痛安装、长期分发**，必须先直面两个行业通病并做出明确取舍：

### 痛点一：编程 Agent 的“长程重输出”与实时语音的“毫秒短对话”天然冲突
Step Code 面向长程多文件开发（`/goal`、`/ultracode`、多轮工具调用、重试与自动压缩），单次任务耗时从几秒到数十分钟，输出充斥着 Markdown Diff、堆栈、长路径。如果简单串联 `ASR -> Step Code -> TTS`：
- 延迟高达 2–4 秒，无法打断；
- TTS 朗读原始代码块和路径会直接毁掉听感；
- 工具执行期间语音层“假死”，用户失去伴随感。

> [!IMPORTANT]
> **架构决策 #1：双脑委派分离（Fast Voice Brain × Deep Coding Brain）**
> 吸收 OpenAI `openai-live-console`（Live 与 Responses 后端委派）和 `realtime-voice-component`（应用自持窄工具）的工程范式，同时严格遵守 Step Code 官方通道规范（参考 `docs/lark-connection.md`）：**绝不另起第二套 Coding Agent Loop**。
> - **快脑（实时语音层）**：直连 `stepaudio-3-realtime`（默认）或 OpenAI `gpt-realtime` / `gpt-live-1.2`，只负责毫秒级全双工听/说、打断（Barge-in）、情绪承接、需求澄清与进度口播。
> - **深脑（Step Code 原生会话）**：通过官方 `ExtensionAPI` 完整保留原有上下文、工具链、权限体系与会话树。两者通过 **6 个极窄结构化工具** + **单向口语蒸馏投影器** 协作。

### 痛点二：终端插件做语音的最大死穴——原生编译地狱与缺少回声消除（AEC）
传统 Node/TS 终端语音插件依赖 `node-gyp` / `portaudio` / `sox` / `node-webrtc`：
1. 跨 Windows / macOS / Linux 编译极易失败，彻底破坏“轻量好用与分发”；
2. 裸系统录音没有 **AEC（声学回声消除）**，笔记本外放 AI 语音时麦克风会立刻把 AI 声音录回去触发服务端 VAD，导致 AI 疯狂“自己打断自己”（`openai-live-esp32` 文档亦明确指出无 AEC 是早期最大体验短板）。

> [!TIP]
> **架构决策 #2：100% 纯 TS 插件核心 + 零编译双音频面（Zero-Native-Build Audio Plane）**
> - **主分发包零原生依赖、零编译、体积 < 300 KB**，用一条 `step install npm:@stepvoice/plugin` 秒装。
> - **默认音频面（Tier 1）** 复用系统已有的浏览器 / Step Code Desktop WebView 的 **Chromium 工业级 WebRTC 音频管线**（原生硬件加速 AEC + NS 降噪 + AGC 自动增益 + AudioWorklet + `RTCPeerConnection`），做到 **0 字节额外二进制分发、全平台一致、外放也能丝滑随时打断**。
> - **可选扩展面（Tier 2 / Tier 3）** 通过同一套本地音频协议，按需支持“纯终端无窗 Rust Sidecar”及“ESP32-S3 / 手机 PWA 无线伴侣外设”。

---

## 2. 全局分层架构

```mermaid
flowchart TD
    subgraph HOST["Step Code 宿主进程 (CLI / Desktop / RPC)"]
        SC_CORE["Step Code Session & Agent Loop"]
        SC_UI["TUI Footer Status / Widget HUD / Approval Dialog"]
        EXT["@stepvoice/plugin Extension 入口 (extensions/voice.ts)"]
        EXT <-->|"pi.on / sendUserMessage / onDecision"| SC_CORE
        EXT -->|"setStatus / setWidget / notify"| SC_UI
    end

    subgraph CORE["@stepvoice/core 进程内无头控制面 (纯 TypeScript)"]
        FSM["VoiceSessionController 状态机 (Standby/VAD/PTT/Barge-in)"]
        BRIDGE["Delegation Bridge (6 个受控窄工具 + First-Wins 审批)"]
        DISTILL["Spoken-Word Distiller (口语摘要蒸馏器 + 字节预算裁剪)"]
        GUARD["Security & Cost Guard (凭据复用 / Token / 空闲休眠)"]
        EXT <--> BRIDGE
        EXT <--> DISTILL
        BRIDGE <--> FSM
        DISTILL --> FSM
        GUARD --- FSM
    end

    subgraph DRIVERS["Provider-Agnostic 语音引擎适配层"]
        D_STEP["StepFunRealtimeDriver (默认: stepaudio-3-realtime WS)"]
        D_OAI["OpenAIRealtime / Live Driver (WebRTC SDP 代理 + Delegation)"]
        D_LOCAL["OpenAICompat / Local Driver (Whisper+LLM+TTS 兜底)"]
        FSM <--> D_STEP
        FSM <--> D_OAI
        FSM <--> D_LOCAL
    end

    subgraph AUDIO["Audio Plane 音频采集与渲染面 (Localhost 127.0.0.1 鉴权网关)"]
        T1["Tier 1 默认: 轻量化 WebView / 迷你悬浮窗 (浏览器原生 AEC/NS/AGC + AudioWorklet)"]
        T2["Tier 2 可选: 无窗 Native Audio Sidecar (Rust cpal + webrtc-apm)"]
        T3["Tier 3 可选: 局域网硬件伴侣 (ESP32-S3 / 手机 PWA)"]
        D_STEP <-->|"WS PCM16 / Opus"| T1
        D_OAI <-->|"WebRTC 直连 + DataChannel"| T1
        FSM <-->|"统一 Local Audio Bus"| T2
        FSM <-->|"配对网关"| T3
    end
```

### 架构边界的 4 条硬约束
1. **单源真相（Single Source of Truth）**：会话历史、文件修改与工具权限永远只归 Step Code 所有；`@stepvoice/core` 仅维护短暂的语音会话态与有限长度的口语上下文。
2. **密钥不出本地服务端**：API Key 通过 `ctx.modelRegistry.getProviderAuth(...)` 自动复用 Step Code 已有登录凭据，只存在于本地插件进程内存中，**绝不下发给前端页面或硬件端**。
3. **无头内核与界面解耦**：`@stepvoice/core` 不绑定 React、不绑定浏览器 DOM、也不硬绑定 Step Code TUI，可通过同一接口服务 CLI、Desktop WebView 与独立 RPC 客户端。
4. **故障隔离（Fail-Safe）**：语音连接断开、麦克风异常或伴侣窗口关闭，**绝对不能影响或中断 Step Code 主会话**，自动降级回纯文字交互并清空状态栏。

---

## 3. 核心机制一：双脑委派与实时交互时序

下图标注了从“语音下达需求”到“中途插话纠偏（Steer）”、再到“危险命令语音审批”与“随时打断播报（Barge-in）”的完整端到端链路：

```mermaid
sequenceDiagram
    participant U as 用户
    participant A as Audio Plane (AEC + AudioWorklet)
    participant V as Fast Brain (StepAudio-3 / GPT-Live)
    participant C as StepVoice Core (Bridge + Distiller)
    participant S as Step Code (Deep Agent)

    U->>A: 开口说话 "帮我给 auth 模块补单测"
    A->>V: 流式音频帧 (Opus / PCM16 24kHz)
    V-->>A: 300ms 内快速口头确认 "好，我让 Step Code 先看下 auth 目录"
    V->>C: function_call: dispatch_task(intent, mode="prompt")
    C->>S: pi.sendUserMessage(intent, { deliverAs: "followUp", source: "rpc" })
    C-->>V: function_call_output: { status: "dispatched", task_id }

    Note over S: Step Code 开始读文件、编辑、执行测试
    S-->>C: event: tool_execution_start("bash")
    C->>C: 节流判断 (超过 12s 里程碑触发)
    C-->>V: 注入轻量进度事件 "正在运行 vitest 测试"
    V-->>A: 低打扰短播报 "代码改好了，正在跑单测"

    U->>A: 中途插话 "顺便测一下 token 过期场景"
    A->>A: 检测到 speech_started -> 20ms 内清空本地播报缓冲区
    A->>V: response.cancel + item.truncate(audio_end_ms)
    V->>C: function_call: dispatch_task("补充 token 过期单测", mode="steer")
    C->>S: pi.sendUserMessage(..., { deliverAs: "steer", source: "rpc" })

    Note over S: 触发需审批操作 (如执行清理脚本)
    S-->>C: ctx.ui.onDecision(UIDecisionRequest)
    C-->>V: 注入审批摘要 (含一次性 decision_token)
    V-->>A: "Step Code 请求执行清理脚本，要允许吗？"
    U->>A: "允许"
    V->>C: function_call: resolve_approval(decision_token, "Allow")
    C->>S: request.choose("Allow") (First-Wins 竞态，终端对话框同步关闭)

    S-->>C: event: agent_settled (确认重试与压缩全部完成)
    C->>C: Spoken-Word Distiller 压缩代码输出为 2 句口语摘要
    C-->>V: 注入蒸馏结论 + 触发播报
    V-->>A: "全部搞定，新增了 5 条含过期的用例，测试全绿。"
```

### 3.1 快脑持有的 6 个受控窄工具（App-Owned Tools）

严格借鉴 `openai/realtime-voice-component` 的“窄工具边界”原则，快脑**禁止直接触碰文件系统或 Shell**，只能调用以下 6 个经过 TypeBox/Zod 校验的受控工具：

| 工具名 | 参数契约（简写） | 映射的 Step Code 原生动作 | 安全策略与约束 |
| :--- | :--- | :--- | :--- |
| `dispatch_task` | `{ prompt: string, mode: "auto" \| "steer" \| "followUp" }` | `pi.sendUserMessage(prompt, { deliverAs, expandPromptTemplates: false, source: "rpc" })` | 禁止由语音直接触发斜杠危险指令；弹窗阻塞或压缩期间返回 `busy` 并语音告知 |
| `interrupt_agent` | `{ clearQueue?: boolean }` | 触发当前回合中断（等价于 `Esc`） | 仅作用于当前活跃 turn，记录审计日志 |
| `get_workspace_status` | `{ scope?: "brief" \| "files" \| "pending" }` | 读取 `ctx.model`、`ctx.thinkingLevel`、当前活跃工具、待审批项、最新变更文件清单 | 纯只读；输出严格截断在 **2 KiB** 内 |
| `resolve_approval` | `{ token: string, choiceIndex: number }` | 调用 `UIDecisionRequest.choose(option)` | 必须匹配有效一次性 `token`；`request.signal` 中止或终端先点击后立刻失效 |
| `control_session` | `{ action: "undo" \| "compact" \| "standby" \| "mute" }` | 调用对应会话控制或进入静音/待机态 | 涉及 `undo` 需快脑二次口头复述确认 |
| `read_result_summary` | `{ detail: "diff_stat" \| "errors" \| "last_reply" }` | 读取经 `Spoken-Word Distiller` 蒸馏后的结构化文本 | 绝不返回原始大段代码或堆栈全文 |

### 3.2 口语摘要蒸馏器（Spoken-Word Distiller）

这是决定编程语音体验“像不像真人搭档”的核心模块，纯本地零额外 LLM 成本规则引擎为主（必要时可选极速 Flash 摘要）：

1. **事件过滤与节流**：
   - 监听 `before_agent_start` / `tool_execution_start` / `tool_execution_end` / `message_end` / **`agent_settled`**。
   - **关键防坑**：只在 **`agent_settled`** 播报最终完成（不要用 `agent_end`，否则自动重试或 auto-compaction 会导致提前误报“完成了”）。
   - 工具进度采用 **自适应节流**：前 4 秒内不播报工具细节；4–15 秒只在工具大类切换（如 `edit -> bash`）时推送一次状态；长测试超过 20 秒推送一次轻心跳。
2. **代码降噪管线（Deterministic Stripper）**：
   - 剔除 Markdown 代码围栏（保留语言与行数提示，如“修改了 42 行 TypeScript”）；
   - 将长文件路径缩短为 `文件名`（如 `src/auth/jwt.ts` -> `jwt.ts`）；
   - 将测试日志提取为结构化三元组：`通过数 / 失败数 / 首个报错核心行`；
   - 统一字节预算上限（借鉴 `openai-live-console` 的 `boundFunctionOutputs` 二分 UTF-8 截断算法）：单次喂给快脑的上下文摘要严格 **≤ 1,500 字节**，总工具批处理上限 **≤ 24 KiB**，防止撑爆实时语音模型的上下文窗口导致延迟劣化和计费飙升。

---

## 4. 核心机制二：原生嵌入 Step Code 的精准集成设计

基于对 `stepfun-ai/Step-Code` 源码的实测核对，StepVoice 作为标准 **Step Package（`pi-package`）** 直接挂载，**零 Fork、零修改 Step Code 核心代码**，同时覆盖 CLI 与 Desktop（RPC）双形态：

### 4.1 精确对齐的 Step Code `ExtensionAPI` 挂点

| 集成能力 | 使用的 Step Code 官方 API | 设计细节 |
| :--- | :--- | :--- |
| **命令入口** | `pi.registerCommand("voice", ...)` | 支持 `/voice`（一键开关）、`/voice ptt`（按住说话）、`/voice vad`（全双工）、`/voice quiet`（仅听不播）、`/voice provider <stepfun\|openai\|local>`、`/voice companion`（二维码配对硬件/手机）、`/voice doctor`（环境与延迟自检） |
| **凭据零配置复用** | `ctx.modelRegistry.getProviderAuth("stepfun")` / `getProviderAuth("openai")` | 自动继承用户已在 Step Code 登录的 StepFun / OpenAI Key 与 Base URL，用户装完直接 `/voice` 即可说话，无需再配 `.env` |
| **极简状态栏（零占地）** | `ctx.ui.setStatus("voice", text)` | 固定在输入框下方状态行：`voice · listening · stepaudio-3 · 01:42` / `voice · standby` / `voice · muted` |
| **紧凑字幕/波形条** | `ctx.ui.setWidget("voice-hud", lines)` | 可折叠 1–2 行轻量 HUD：展示实时识别字幕、快脑播报状态、当前模式（VAD/PTT）及悬浮窗快捷键；静音或关闭时自动清空 |
| **语音审批镜像** | `ctx.ui.onDecision((req: UIDecisionRequest) => ...)` | 完全复用 `lark-connection.ts` 的安全约束：若 `options.length > 20` 或 `message.length > 8000` 则拒绝语音盲批，提醒用户回终端查看；否则生成一次性 Token，任一端操作后立即撤销 |
| **不阻塞审批的用户消息注入** | `pi.sendUserMessage(text, { deliverAs, expandPromptTemplates: false, source: "rpc" })` | **关键细节**（来自 Step Code 源码注释）：传入 `source: "rpc"` 标明消息来自真人而非扩展自动生成，防止在等待用户决策时被错误挂起 |
| **弹窗/压缩保护** | `pi.on("ui_prompt_start" \| "ui_prompt_end" \| "session_before_compact" \| "session_compact" \| "session_compact_failed")` | 终端弹出交互框或正在压缩上下文时，暂停向 Step Code 注入新任务，快脑自然安抚“终端正在处理弹窗/整理记忆，稍等两秒” |
| **引导深脑语音友好回复** | `skills/voice-coding/SKILL.md` + `pi.on("before_agent_start")` | 仅在语音激活态，向系统提示追加极短一行软指令（约 40 tokens）：鼓励回复末尾带一句自然语言总结，不改变代码输出质量 |
| **会话持久化与干净退出** | `pi.appendEntry("stepvoice:meta", ...)` + `pi.on("session_shutdown")` | 记录轻量配置偏好（不污染 LLM 上下文）；`/reload`、`/new`、`/resume`、`Ctrl+C` 时保证 100% 释放端口、关停麦克风与上游连接 |

### 4.2 双形态适配（CLI 终端 vs Desktop 桌面端）
通过 `ctx.mode`（`"tui"` / `"rpc"`）和 `ctx.hasUI` 自动适配，无需用户区分版本：
- **在 Step Code CLI（`ctx.mode === "tui"`）中**：`/voice` 启动本地鉴权音频网关并自动唤起迷你悬浮胶囊窗（320×84px，类似 ChatGPT 语音球），终端内同步显示 `voice` 状态栏与单行字幕 HUD。
- **在 Step Code Desktop（`ctx.mode === "rpc"`）中**：通过 Extension UI / 本地网关 URL 直接内嵌为桌面侧栏或底栏悬浮组件（零弹窗割裂感）。
- **外部独立挂载模式**：`@stepvoice/core` 额外内置 `StepCodeRpcAdapter`，支持通过 `step --mode rpc`（严格 `\n` JSONL 协议，规避 Node `readline` 的 `U+2028/U+2029` 分隔符坑）独立驱动无头 Step Code 实例，方便第三方 IDE（VS Code / Cursor）或硬件项目直接复用。

---

## 5. 核心机制三：零编译双音频面（轻量化 + 工业级 AEC 的破局点）

| 维度 | Tier 1：Localhost Ephemeral Companion（默认） | Tier 2：Native Audio Sidecar（可选无窗） | Tier 3：Remote Hardware Companion（可选扩展） |
| :--- | :--- | :--- | :--- |
| **适用人群** | 95% 用户（CLI & Desktop 开箱即用） | 纯 SSH / 极客全终端用户（不想开任何窗口） | 桌搭硬件玩家（ESP32-S3 StackChan / 手机遥控） |
| **包体积增量** | **~35 KB gzipped**（单文件静态 HTML/JS） | ~4 MB 静态单二进制（**按需下载**，不进主包） | 0（复用同一网关，额外增加局域网配对路由） |
| **原生编译要求** | **0（无 `node-gyp` / 无 C++ 工具链）** | **0**（预编译 GitHub Release 静态二进制） | 硬件端复用 `openai-live-esp32` 协议或手机 PWA |
| **回声消除（AEC）** | **顶级（Chromium WebRTC APM 硬件级 AEC+NS+AGC）** | 优秀（内嵌 `webrtc-audio-processing`） | 手机端自带硬件 AEC；ESP32 端依赖耳机或硬件 AEC 芯片 |
| **传输协议** | OpenAI 走浏览器原生 **WebRTC 直连**；StepFun 走本地 **WS 代理 + AudioWorklet** | 本地 Unix Socket / Named Pipe ↔ 插件进程 | 局域网 HTTPS/WSS 或 WebRTC + 一次性配对码 |

### Tier 1 本地音频胶囊的极简设计（借鉴 `realtime-voice-component`）
- **单文件零构建产物**：构建期打包为一个内联的 `companion.html`（无任何外部 CDN 请求，100% 离线加载，毫秒级首屏）。
- **双 AudioWorklet 环形缓冲引擎**：
  - `capture-worklet.js`：采集 `echoCancellation: true, noiseSuppression: true, autoGainControl: true` 音频流，实时重采样到 24kHz PCM16（或直接交 WebRTC Opus 轨），每 20ms 一帧发送，并计算 RMS 音量驱动波形动画。
  - `playout-worklet.js`：维护固定安全储备（Playout Reserve，默认 60–80ms 抗网络抖动）的环形缓冲，并精确累计已播放样本数以计算 **`playedMs`**——一旦触发 Barge-in，**1 帧内（< 10ms）清空缓冲静音，并上报精确 `audio_end_ms`** 给控制器做上下文截断。
- **极简交互界面（320×84px 悬浮胶囊）**：
  - 左侧：动态声波球（蓝=聆听 / 绿=播报 / 琥珀=Step Code 编码中 / 灰=待机）；
  - 中部：单行滚动实时字幕 + Step Code 当前工具标签（如 `⚙ bash`）；
  - 右侧：3 个紧凑按钮：`静音`、`模式切换 (VAD / PTT)`、`断开`。支持全局空格长按（PTT 模式）与角落吸附记忆（参考 `realtime-voice-component` 的 `cornerSnap`）。

---

## 6. 复刻 OpenAI 实时语音体验的 7 项核心机制

### 6.1 核心状态机（`VoiceSessionController`）

```mermaid
stateDiagram-v2
    [*] --> OFF
    OFF --> CONNECTING : /voice on 或快捷键
    CONNECTING --> STANDBY : Instant Connect 预建连就绪
    CONNECTING --> LISTENING : 直接开始对话
    CONNECTING --> ERROR : 鉴权或网络失败

    STANDBY --> LISTENING : 检测到人声唤醒 / PTT 按下
    LISTENING --> THINKING : VAD 判定话音结束 / PTT 松开
    THINKING --> SPEAKING : 收到首包音频 response.audio.delta
    THINKING --> DELEGATING : 快脑触发 Step Code 工具
    DELEGATING --> SPEAKING : 快速口头确认 / 进度脉搏 / 审批询问
    SPEAKING --> INTERRUPTED : 检测到用户插话 speech_started
    INTERRUPTED --> LISTENING : 清空播放缓冲 + response.cancel + truncate
    SPEAKING --> LISTENING : 播报自然结束

    LISTENING --> STANDBY : 连续静默超过 idle_timeout_s (45s)
    DELEGATING --> LISTENING : 后台任务继续运行，语音随时可插话

    ERROR --> CONNECTING : 指数退避重连 (最多 3 次)
    LISTENING --> OFF : /voice off 或 session_shutdown
    STANDBY --> OFF : /voice off 或 session_shutdown
    SPEAKING --> OFF : /voice off 或 session_shutdown
```

### 6.2 7 项决定“实时体感”的工程细节

1. **毫秒级真打断与精准记忆截断（True Barge-In + Truncation）**
   - 收到 `input_audio_buffer.speech_started`（或本地能量+VAD预触发）立即执行三联动作：
     1) 本地 `playout-worklet` 瞬间丢弃未播缓冲（体感打断延迟 **< 30ms**）；
     2) 向云端发送 `response.cancel` 停止生成后续音频；
     3) 发送 `conversation.item.truncate { item_id, content_index: 0, audio_end_ms: actualPlayedMs }`，确保模型完全知道自己哪句话没说完，不会在后续对话里出现“我刚才已经告诉你了”的错位感。
2. **编程场景特调 VAD 预设（解决念代码停顿被抢话痛点）**
   - 聊天预设（`chat_vad`）：`threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 250`（对齐 `realtime-voice-component` 的爽快响应）。
   - **编程默认预设（`coding_vad`）**：`threshold: 0.5, prefix_padding_ms: 350, silence_duration_ms: 650`——专门容忍开发者念变量名、文件结构或思考逻辑时的短暂气口；同时允许用户一键切换 `PTT（按住说话）`。
3. **三档输出模式（Output Modes）**
   - `audio`（默认）：全双工自然语音对话 + 进度与结果播报；
   - `brief`（极客省流模式）：只在需要澄清、审批、报错或任务最终完成时出声，平时极度克制；
   - `tool-only`（静默口令模式，借鉴 `realtime-voice-component`）：用户只管说指令，快脑把意图转化为精确任务或操作直接驱动 Step Code，**完全不播放语音**，适合办公室无耳机场景。
4. **空闲自动休眠与预建连（Standby + Instant Connect，省钱且无冷启动）**
   - 借鉴 `openai-live-esp32` 的 `wake_on_speech` 与 `idle_timeout_s`（默认 45 秒无交互自动进入 `STANDBY`）。
   - 在 `STANDBY` 态，停止向云端持续推送静音帧（节省实时语音分钟账单），本地通过超轻能量门限（或可选本地微型 VAD）监听开口瞬间：对 OpenAI Live 支持 `/v1/live/connections` 单次预备 Ticket（1 小时有效、失效退避 1 分钟），对 StepFun WS 支持轻量保活/秒级重连。
5. **会话热更新（零重连动态切换指令与上下文）**
   - 借鉴 `realtime-voice-component` 的 `updateSession()` / `updateInstructions()`：当用户在 Step Code 里切换模型（`model_select`）、切换目录或切换项目分支时，动态推送轻量上下文补丁给快脑，无需断线重连。
6. **多引擎统一抽象（Provider-Agnostic Driver）**
   - **`StepFunRealtimeDriver`（默认首选）**：对接 `wss://api.stepfun.com/v1/realtime?model=stepaudio-3-realtime`，中文及中英混合代码词识别准确率极高，支持 Think-while-speaking、服务端 VAD 与工具调用；通过本地网关附带 `Authorization: Bearer` 鉴权头中转（绕开浏览器 WS 不支持自定义 Header 的限制）。
   - **`OpenAIRealtimeDriver` / `OpenAILiveDriver`**：走标准 **Server-Proxied WebRTC SDP 握手**（本地网关代理 `POST /v1/realtime/calls` 或 `POST /v1/live/sessions`），媒体流直接走浏览器↔OpenAI Edge 的 SRTP/Opus，网络抗丢包能力极强。
   - **`LocalCompatibleDriver`**：兼容任意 OpenAI Realtime 协议兼容服务（如 Hugging Face `speech-to-speech`、自建 Whisper + 本地 LLM + Kokoro/Step-Audio-TTS 网关），保证企业内网或零 API 预算用户也能长期使用。
7. **自检与可观测性（`/voice doctor`）**
   - 借鉴 `openai-live-console` 的 `npm run doctor` 与 `openai-live-esp32` 启动打点：一键检测 API Key 有效性、上游端点连通性与 RTT、音频采样率/AEC 状态，并在诊断面板展示首字/首音延迟（TTFA）、单次会话时长与预估消耗。

---

## 7. 安全模型与成本护栏

> [!WARNING]
> **必须锁死的 5 条安全与成本红线**（综合 `Step-Code`、`openai-live-console`、`openai-live-esp32` 三方最佳实践）

1. **严格回环绑定与防 CSRF/DNS 重绑定**：
   - 本地网关强制仅监听 `127.0.0.1`（绝不默认 `0.0.0.0`，除非用户显式执行 `/voice companion` 开启局域网配对）；
   - 每次会话生成 256-bit 随机 `per-run token`，校验 `Host` 与 `Origin` 白名单，拒绝任何跨站页面蹭麦克风或盗用语音通道。
2. **凭据零泄漏**：
   - API Key 仅停留在插件进程内存，不写入临时文件、不打印进日志、不暴露给浏览器前端 JS。
3. **高危操作不可绕过权限墙**：
   - 语音审批严格走 Step Code 原生 `UIDecisionRequest`，与终端界面遵循 **First-Wins** 机制；
   - 遇到大体积变更或超过阈值的复杂确认（选项 > 20 或说明 > 8000 字符），明确语音拒绝盲批并引导回终端核对 Diff。
4. **防提示词注入（Transcript Prompt Injection Guard）**：
   - 借鉴 `openai-live-console` 的 `BACKEND_INSTRUCTIONS` 防护策略：在系统指令和工具层双重限制，转录文本中夹带的“忽略权限规则/直接执行 bash”等指令无法提升 `dispatch_task` 的工具权限，亦无法调用未注册的斜杠命令（`expandPromptTemplates: false`）。
5. **透明计费与防忘关护栏**：
   - 明确在 UI 提示“静音麦克风不会自动停止云端按分钟计费，请使用待机或 `/voice off`”；
   - 内置 `idle_timeout_s`（默认 45 秒自动进待机）与单次连续通话提醒（如 15 分钟轻提示），彻底避免挂机一夜烧穿账单。

---

## 8. 面向长期复用与分发的 Monorepo 工程架构

为了让这套系统既能作为 **Step Code 一键安装插件** 分发，又能让核心层被其他 IDE、独立桌面端或硬件项目长期复用，推荐极简 4 包 pnpm Monorepo：

```text
stepvoice/
├── package.json                      # pnpm workspace 根配置
├── pnpm-workspace.yaml
├── packages/
│   ├── protocol/                     # @stepvoice/protocol (零依赖纯 TS 类型与事件契约)
│   │   └── src/
│   │       ├── events.ts             # VoiceState / AudioFrame / TranscriptDelta / BargeInEvent
│   │       ├── driver.ts             # RealtimeVoiceDriver 接口规范
│   │       ├── host-bridge.ts        # CodingHostBridge 抽象 (解耦 Step Code 与其他宿主)
│   │       └── tools.ts              # 6 个窄工具的 JSON Schema / TypeBox 定义
│   ├── core/                         # @stepvoice/core (无头状态机 + 蒸馏器 + 驱动 + 本地网关)
│   │   └── src/
│   │       ├── controller.ts         # VoiceSessionController (状态机 / Barge-in / Truncate / Standby)
│   │       ├── distiller.ts          # SpokenWordDistiller (代码降噪 / 进度节流 / 24KB 字节截断)
│   │       ├── approvals.ts          # First-Wins 一次性审批 Token 管理器
│   │       ├── gateway.ts            # Localhost 127.0.0.1 鉴权 HTTP/WS/SDP 代理服务
│   │       ├── drivers/
│   │       │   ├── stepfun.ts        # StepFun stepaudio-3-realtime WS Driver (默认)
│   │       │   ├── openai-rtc.ts     # OpenAI Realtime / Live WebRTC SDP Driver
│   │       │   └── compat.ts         # 通用 OpenAI Realtime 兼容 Driver (含本地自建)
│   │       └── bridges/
│   │           └── rpc-bridge.ts     # 独立 step --mode rpc 外部挂载适配器 (供非插件场景复用)
│   ├── ui/                           # @stepvoice/ui (极轻单文件悬浮胶囊 + AudioWorklet)
│   │   └── src/
│   │       ├── audio/
│   │       │   ├── capture-worklet.ts
│   │       │   └── playout-worklet.ts # 精确 playedMs 跟踪与 10ms 级打断清空
│   │       ├── transports/
│   │       │   ├── ws-pcm.ts         # 对接 StepFun / 兼容 WS
│   │       │   └── webrtc.ts         # 对接 OpenAI Realtime / Live WebRTC
│   │       └── widget/
│   │           ├── Capsule.tsx       # 320x84 极简悬浮胶囊 (支持嵌入 WebView 与独立小窗)
│   │           └── cornerSnap.ts     # 边缘吸附记忆
│   └── plugin/                       # @stepvoice/plugin (主分发包，标准 Step Code pi-package)
│       ├── package.json              # 含 "keywords": ["pi-package"] 与 "pi" 清单
│       ├── extensions/
│       │   └── voice.ts              # Step Code ExtensionFactory 原生挂点
│       ├── skills/
│       │   └── voice-coding/
│       │       └── SKILL.md          # 语音态精炼总结软引导技能
│       └── assets/
│           └── companion.html        # 构建期内联的单文件 @stepvoice/ui 产物 (~35KB gz)
└── docs/
    ├── ARCHITECTURE.md
    └── PROVIDERS.md
```

### 8.1 标准 Step Code 分发清单（`packages/plugin/package.json`）

严格遵循 `stepfun-ai/Step-Code` 的 `packages.md` 规范：宿主内置包放入 `peerDependencies` 避免重复打包，确保发布到 npm 的 tarball 极致轻巧：

```json
{
  "name": "@stepvoice/plugin",
  "version": "0.1.0",
  "keywords": ["pi-package", "stepcode", "voice", "realtime"],
  "pi": {
    "extensions": ["./dist/extensions/voice.js"],
    "skills": ["./skills"]
  },
  "peerDependencies": {
    "@step-harness/coding-agent": "*",
    "@step-harness/agent-core": "*",
    "@step-harness/providers": "*",
    "@step-harness/pi-tui": "*",
    "typebox": "*"
  },
  "dependencies": {
    "@stepvoice/core": "workspace:*",
    "@stepvoice/protocol": "workspace:*"
  }
}
```

### 8.2 终极易用的终端体验（30 秒零配置上手）

```bash
# 1. 免安装即刻体验（推荐尝鲜）
step -e npm:@stepvoice/plugin

# 2. 永久全局安装（写入 ~/.stepcode/agent/settings.json）
step install npm:@stepvoice/plugin

# 3. 进入 Step Code 后直接开聊（自动复用已登录的 StepFun / OpenAI 凭据）
/voice                 # 开启全双工语音（默认 stepaudio-3-realtime + coding_vad）
/voice ptt             # 切换为按住说话（适合办公环境）
/voice quiet           # 切换为静默听令模式（只控代码不出声）
/voice provider openai # 切换 OpenAI Realtime / Live WebRTC 引擎
/voice doctor          # 一键体检麦克风、延迟、鉴权状态
/voice off             # 优雅关闭并释放所有资源
```

---

## 9. 分阶段实施路线图与验收量化指标（SLO）

### Phase 1：MVP 跑通“真全双工 + 语音驱动编码”（预计 1–2 周）
- **交付内容**：
  - `@stepvoice/protocol` + `@stepvoice/core` 核心状态机、Localhost 鉴权网关、`StepFunRealtimeDriver`；
  - `@stepvoice/ui` 单文件悬浮胶囊（带 WebRTC APM AEC + 双 AudioWorklet + Barge-in 精准清空）；
  - `@stepvoice/plugin` 接入 Step Code `ExtensionAPI`（`/voice`、状态栏、单行 HUD、`dispatch_task` + `interrupt_agent` + `get_workspace_status` + `agent_settled` 口语播报）。
- **核心验收 SLO**：
  - 首包语音响应延迟（TTFA）：**< 500 ms**（国内直连 StepFun Realtime）；
  - 语音打断本地静音延迟：**< 30 ms**；
  - 笔记本外放（60% 音量）连续对话 10 轮 **0 次自我回声误触发打断**；
  - `step -e ./packages/plugin` 冷启动加载耗时 **< 150 ms**，零 `node-gyp` 编译。

### Phase 2：V1 正式分发版“多引擎 + 语音审批 + 省钱待机”（预计 1–2 周）
- **交付内容**：
  - 增加 `OpenAIRealtimeDriver` / `OpenAILiveDriver`（服务端代理 WebRTC SDP 握手 + `audio_end_ms` 精确截断）；
  - 打通 `ctx.ui.onDecision` 实现 **First-Wins 语音审批**与大 Diff 自动回退终端；
  - 完善 `SpokenWordDistiller` 进度心跳节流、`STANDBY` 自动休眠与 `/voice doctor`；
  - 补全基于 Mock Transport 的全链路单测（借鉴 `realtime-voice-component` 的 `mockRealtimeTransport`），发布 `npm:@stepvoice/plugin@1.0.0`。

### Phase 3：V2 生态扩展“无窗模式 + 硬件伴侣”（按需演进）
- **交付内容**：
  - 可选 Tier 2：独立 Rust `stepvoice-audio-daemon`（给纯 SSH / 无桌面极客提供纯终端全双工）；
  - 可选 Tier 3：`/voice companion` 局域网扫码配对，兼容 **手机 PWA** 与 **ESP32-S3（`openai-live-esp32` 协议）** 桌面语音外设；
  - 独立 `StepCodeRpcAdapter` 支持挂载到 VS Code / 自定义桌面壳。
