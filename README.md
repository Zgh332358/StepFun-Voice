# StepVoice (`StepFun-Voice`)

> 面向 **[Step Code](https://github.com/stepfun-ai/Step-Code)**（桌面端 + CLI）的轻量化、零原生编译、嵌入式全双工实时语音交互插件。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Zero Native Build](https://img.shields.io/badge/Native%20Build-0%20node--gyp-10b981.svg)](#monorepo-项目结构与包体实测)
[![Step Code](https://img.shields.io/badge/Step%20Code-Desktop%20MCP%20%2B%20CLI%20pi--package-6366f1.svg)](#快速开始)

---

## 目录

- [为什么做 StepVoice](#为什么做-stepvoice)
- [核心特性](#核心特性)
- [系统架构](#系统架构)
- [快速开始](#快速开始)
  - [方式一：Step Code 桌面端（一键导入便携包）](#方式一step-code-桌面端一键导入便携包)
  - [方式二：Step Code CLI（原生 `pi-package` 一行安装）](#方式二step-code-cli原生-pi-package-一行安装)
  - [方式三：独立预览与外部 IDE RPC 挂载](#方式三独立预览与外部-ide-rpc-挂载)
- [语音引擎与零配置登录态复用](#语音引擎与零配置登录态复用)
- [命令与工具参考](#命令与工具参考)
- [三层音频面（Tier 1 / Tier 2 / Tier 3）](#三层音频面tier-1--tier-2--tier-3)
- [安全模型与成本护栏](#安全模型与成本护栏)
- [Monorepo 项目结构与包体实测](#monorepo-项目结构与包体实测)
- [本地开发、测试与打包](#本地开发测试与打包)
- [文档索引与开源协议](#文档索引与开源协议)

---

## 为什么做 StepVoice

把全双工实时语音交互嵌入 AI 编程 Agent（如 Step Code），传统做法通常会撞上三堵墙：

1. **延迟高且无法打断**：简单串联 `ASR -> Coding Agent -> TTS` 需要 2–4 秒响应延迟，无法在 AI 说话时自然插话。
2. **代码播报灾难**：编程 Agent 输出充满 Markdown 代码块、超长路径、测试日志与多轮工具重试，直接朗读完全不可听。
3. **跨平台安装地狱与缺少回声消除（AEC）**：依赖 `node-gyp` / `portaudio` / `sox` 极易在 Windows/macOS/Linux 编译失败，且裸录音没有硬件级 AEC，外放语音时麦克风会立刻录回 AI 声音导致疯狂自我打断。

**StepVoice 的解法**：
- **双脑委派分离**：快脑（`stepaudio-3-realtime` / `gpt-realtime` / `gpt-live-1.2`）专职毫秒级全双工对话、打断、情绪承接与进度口播；深脑（Step Code 原生会话）保留完整编码能力、工具链与权限闭环，绝不另起第二套 Agent Loop。
- **100% 纯 TypeScript 核心 + 零编译 Chromium-AEC 音频面**：主包仅依赖纯 JS `ws`，零 `node-gyp`；默认 Tier 1 本地悬浮胶囊直接复用浏览器/WebView 内置的 **Chromium 工业级 WebRTC APM（AEC + NS + AGC）** 与双 `AudioWorklet`，做到 0 二进制分发、全平台一致、外放也能毫秒级丝滑打断。

---

## 核心特性

- **开箱复用 Step Code 登录态**：默认对接阶跃星辰 **`stepaudio-3-realtime`**，自动按 `step-api` → `step`（Step Plan OAuth）→ `stepfun` 读取 Step Code 已登录凭据，免重复配置。
- **多语音引擎无锁切换**：内置 `stepfun`（默认 WS 代理）、`openai`（`gpt-realtime` 服务端代理 WebRTC）、`openai-live`（`gpt-live-1.2` WebRTC + Instant Connect）、`compat`（本地/开源 OpenAI Realtime 兼容网关）与 `mock`（离线模拟）。
- **复刻 OpenAI 实时语音体感**：
  - `<10ms` 本地 `playout-worklet` 缓冲清空 + `response.cancel` + 精确 `conversation.item.truncate(audio_end_ms)`；
  - 专为编码口述调优的 **Coding VAD（650ms 停顿容忍）**、极速 Chat VAD（250ms）与空格键 **PTT（按住说话）**；
  - 支持 `audio`（完整语音）、`brief`（精简播报）、`tool-only`（静默听令）三档输出，以及 45 秒空闲自动待机省流。
- **口语摘要蒸馏器（Spoken-Word Distiller）**：自动剥离 Markdown 代码围栏与长文件路径、提炼报错核心行、节流播报长任务里程碑，并在 **`agent_settled`**（而非 `agent_end`）触发最终播报，彻底避开重试与自动压缩期间的误报。
- **First-Wins 安全语音审批**：完整镜像 Step Code 危险操作/方案审批，终端按键与语音确认先到先得、另一端即时撤销 Token；超过 8000 字符或 20 个选项的超大审批自动拒绝语音盲批并引导回终端核对。
- **双形态原生交付**：同时提供 **Step Code 桌面端声明式插件（`step.plugin.json` + 自包含 MCP 服务端）** 与 **Step Code CLI 原生 `pi-package`**，并可扩展至 Tier 2 无窗 Rust Sidecar 与 Tier 3 手机 PWA / ESP32-S3 桌面硬件伴侣。

---

## 系统架构

```mermaid
flowchart TD
    subgraph HOST["Step Code 宿主 (CLI pi-package / Desktop MCP / RPC)"]
        SC_CORE["Step Code 原生会话与编码工具链"]
        SC_UI["状态栏 Footer / Widget HUD / 审批弹窗"]
        BRIDGE_ADAPTER["StepCodeHostBridge / McpDesktopHostBridge / StepCodeRpcBridge"]
        BRIDGE_ADAPTER <--> SC_CORE
        BRIDGE_ADAPTER --> SC_UI
    end

    subgraph CORE["@stepvoice/core 进程内无头控制面 (纯 TypeScript)"]
        FSM["VoiceSessionController 状态机 (VAD / PTT / Barge-in / Standby)"]
        TOOLS["6 个受控窄工具 (dispatch_task / steer / approval / status...)"]
        DISTILL["SpokenWordDistiller (代码降噪 / 进度节流 / 24 KiB UTF-8 裁剪)"]
        APPROVAL["First-Wins ApprovalManager (一次性 Token + 体积门禁)"]
        BRIDGE_ADAPTER <--> TOOLS
        BRIDGE_ADAPTER --> DISTILL
        BRIDGE_ADAPTER <--> APPROVAL
        TOOLS <--> FSM
        DISTILL --> FSM
        APPROVAL <--> FSM
    end

    subgraph DRIVERS["Provider-Agnostic 实时语音引擎层"]
        D_SF["StepFunRealtimeDriver (默认: stepaudio-3-realtime WS)"]
        D_OAI["OpenAIWebRTCDriver (gpt-realtime & gpt-live-1.2 SDP 代理)"]
        D_COMPAT["CompatRealtimeDriver (本地/开源 OpenAI Realtime 兼容网关)"]
        FSM <--> D_SF
        FSM <--> D_OAI
        FSM <--> D_COMPAT
    end

    subgraph AUDIO["三层解耦音频面 (API Key 永不出本地服务端)"]
        T1["Tier 1 默认: 29.9 KiB 单文件悬浮胶囊 (Chromium WebRTC AEC + 双 AudioWorklet)"]
        T2["Tier 2 可选: 无窗 Rust Audio Sidecar (stepvoice-audio-daemon)"]
        T3["Tier 3 可选: 局域网 6 位配对码 (手机 PWA / ESP32-S3 二进制 PCM16)"]
        FSM <--> T1
        FSM <--> T2
        FSM <--> T3
    end
```

完整架构与设计决策见：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) · 引擎与音频面配置见：[docs/PROVIDERS.md](./docs/PROVIDERS.md)。

---

## 快速开始

前置要求：**Node.js >= 20**（无需 Python / C++ 编译环境，仅打桌面端便携 ZIP 时使用 Python 3 标准库 `zipfile`）。

### 方式一：Step Code 桌面端（一键导入便携包）

1. 克隆并打包便携插件压缩包（~62 KiB，自包含单文件 MCP 服务端，不含 `node_modules`）：

```bash
git clone https://github.com/Zgh332358/StepFun-Voice.git
cd StepFun-Voice
npm install
npm run pack:desktop
```

构建完成后会生成并校验 `dist-release/stepvoice-0.1.4.zip`。

2. 在 **Step Code 桌面端** 中导入：
   - 打开 **Plugins → New → Import plugin**；
   - 选择 `dist-release/stepvoice-0.1.4.zip` 完成导入并确认启用 **StepVoice · 嵌入式实时语音搭档**。
3. 新建对话，选中 `stepvoice` 插件/技能后发送：
   > 先用 stepvoice 帮我做一次语音体检，然后启动 stepaudio-3-realtime 实时语音。
4. 默认**不弹外部窗口**，按 **`Ctrl+T`** 在 Step Code 右侧浏览器面板直接打开 **`http://127.0.0.1:18795/`**（支持收藏、重启后刷新即用）；即使 Step Code 内置侧边浏览器拦截网页麦克风，插件也会**自动无缝接管本机系统麦克风**（Windows 内置 `winmm.dll` 零依赖，自动防回声、戴耳机一键切全双工），全程留在 `Ctrl+T` 内零跳转！

### 方式二：Step Code CLI（原生 `pi-package` 一行安装）

```bash
# 免安装直接试用（直接从 GitHub 拉取并自动执行 prepare 构建）
step -e git:github.com/Zgh332358/StepFun-Voice

# 或永久安装到全局 Step Code 配置（~/.stepcode/agent/settings.json）
step install git:github.com/Zgh332358/StepFun-Voice

# 如果已在本地克隆
step install ./StepFun-Voice
```

进入 Step Code 后执行：

```text
/voice doctor          # 体检登录态、Realtime 端点与 Chromium AEC 宿主
/voice                 # 一键开启全双工实时语音
/voice off             # 关闭并释放麦克风与端口
```

### 方式三：独立预览与外部 IDE RPC 挂载

无需安装到 Step Code 也可直接体验完整悬浮胶囊或外挂 `step --mode rpc`：

```bash
# 离线 Mock 模式预览悬浮胶囊界面与麦克风 AEC
npm run demo -- --mock

# 使用 StepFun API Key 直连 stepaudio-3-realtime 实测
STEPFUN_API_KEY=your_key npm run demo

# 独立挂载到外部 `step --mode rpc` 子进程（适合第三方 IDE / 自定义壳）
npx stepvoice-rpc --provider stepfun
npx stepvoice-rpc --provider openai-live --companion
```

---

## 语音引擎与零配置登录态复用

| 引擎 ID | 默认模型 | 媒体传输协议 | 凭据解析优先级 |
| :--- | :--- | :--- | :--- |
| **`stepfun`**（默认） | `stepaudio-3-realtime` | 本地鉴权 WS 代理（24kHz PCM16） | `STEPVOICE_API_KEY` / `STEPFUN_API_KEY` / `STEP_API_KEY` → Step Code 登录态（`step-api` → `step` Step Plan OAuth → `stepfun`） |
| **`openai`** | `gpt-realtime` | 浏览器原生 **WebRTC SRTP/Opus**（本地代理 `POST /v1/realtime/calls` SDP） | `STEPVOICE_OPENAI_API_KEY` / `OPENAI_API_KEY` → Step Code `openai` / `openai-codex` |
| **`openai-live`** | `gpt-live-1.2` | 浏览器原生 **WebRTC SRTP/Opus**（代理 `POST /v1/live/sessions` + Instant Connect） | 同上 |
| **`compat`** | `default` | 通用 OpenAI Realtime 兼容 WebSocket（如 Hugging Face `speech-to-speech`） | `STEPVOICE_COMPAT_WS_URL` + 可选 `STEPVOICE_COMPAT_API_KEY` |
| **`mock`** | `mock-realtime` | 内存模拟驱动 | 无需凭据 |

---

## 命令与工具参考

### 1. Step Code CLI `/voice` 命令全家桶

| 命令 | 说明 |
| :--- | :--- |
| `/voice` / `/voice on` | 开启（或再次运行 `/voice` 切换关闭）全双工实时语音 |
| `/voice off` | 优雅关闭语音会话、Sidecar、局域网伴侣并释放端口 |
| `/voice provider <id>` | 切换引擎：`stepfun` \| `openai` \| `openai-live` \| `compat` \| `mock` |
| `/voice mode <capsule\|headless>` | 切换 Tier 1 Chromium-AEC 悬浮胶囊或 Tier 2 无窗 Sidecar |
| `/voice companion <on\|off\|code>` | 开启/关闭 Tier 3 局域网 6 位配对码（手机 PWA / ESP32-S3） |
| `/voice ptt` / `/voice vad` / `/voice chat` | 切换按住空格（PTT）/ 编程 VAD（650ms）/ 闲聊 VAD（250ms） |
| `/voice quiet` / `/voice brief` / `/voice audio` | 切换静默听令 / 精简播报 / 完整语音模式 |
| `/voice mute` / `/voice unmute` | 静音 / 取消静音（提示：静音不停止云端按时长计费） |
| `/voice standby` / `/voice wake` | 手动进入待机省流 / 立即唤醒 |
| `/voice voice [id]` | 查看可用音色或切换音色（如 `qingchunshaonv`、`cixingnansheng`、`marin`） |
| `/voice url` / `/voice status` / `/voice doctor` | 重开胶囊链接 / 查看实时状态 / 全链路环境体检 |

### 2. Step Code 桌面端 MCP 工具列表

| 工具名 | 用途 |
| :--- | :--- |
| `stepvoice_doctor` | 检测 StepFun/OpenAI 登录态、端点、Chromium AEC、Tier 2 Sidecar 与局域网 IP |
| `stepvoice_start` | 启动本地网关与实时语音引擎，弹出悬浮胶囊并返回可内嵌于 `Ctrl+T` 的 URL |
| `stepvoice_status` | 返回当前会话状态、实时字幕、伴侣连接状态与语音队列数 |
| `stepvoice_speak` | 经 `SpokenWordDistiller` 去除代码与路径噪声后自然口播 1–2 句结论 |
| `stepvoice_read_voice_queue` | 取出用户通过语音胶囊下达的编码任务与中途纠偏指令 |
| `stepvoice_companion` | 开关或轮换 Tier 3 局域网伴侣 6 位配对码 |
| `stepvoice_stop` | 优雅释放所有语音会话、网关与伴侣连接 |

### 3. 快脑持有的 6 个受控窄工具（App-Owned Tools）

快脑**禁止直接触碰文件系统或 Shell**，所有动作必须通过以下 6 个受控工具桥接至 Step Code：
- `dispatch_task(prompt, mode?)`：空闲时发起新回合，执行中自动以 `steer` 纠偏；
- `interrupt_agent(clearQueue?)`：语音版 `Esc` 立即中止当前回合；
- `get_workspace_status(scope?)`：只读查询当前模型、活跃工具、修改文件与待审批项；
- `resolve_approval(token, choiceIndex)`：用户明确口头确认后执行 First-Wins 审批；
- `control_session(action)`：待机、静音、压缩或撤销控制；
- `read_result_summary(detail?)`：按需读取蒸馏后的变更统计、报错摘要或最终结论。

---

## 三层音频面（Tier 1 / Tier 2 / Tier 3）

- **Tier 1（默认 · 悬浮胶囊）**：内联打包为 29.9 KiB 单文件 HTML（零外部 CDN），利用 Chromium `getUserMedia({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })` 与双 `AudioWorklet` 实现外放防回声打断与 `<10ms` 播放清空。
- **Tier 2（可选 · 无窗 Rust Sidecar）**：给纯 SSH / 无桌面极客用户提供独立 Rust 守护进程 [sidecar/stepvoice-audio-daemon](./sidecar/stepvoice-audio-daemon/README.md)，按需编译放入 `~/.stepvoice/bin/`，完全不进入 npm 主包。
- **Tier 3（可选 · 手机 PWA & ESP32-S3 伴侣）**：默认彻底关闭；仅在运行 `/voice companion on` 后开放局域网配对页 `/pair`（6 位一次性配对码，5 分钟过期），手机浏览器自动切换大按钮 PWA 布局，ESP32-S3（Waveshare AMOLED / M5Stack StackChan 等）可按 [hardware/esp32-stepvoice-bridge](./hardware/esp32-stepvoice-bridge/README.md) 直连 `/esp32/ws` 收发 24kHz PCM16 二进制帧与 ≤255 字节 UTF-8 字幕块。

---

## 安全模型与成本护栏

1. **凭据绝不落地前端**：所有 API Key 与 Step Plan OAuth Token 仅存于本地 Node 进程内存，绝不下发到浏览器、手机端或 ESP32。
2. **回环防劫持**：主网关严格绑定 `127.0.0.1` 随机空闲端口，校验 256-bit 每会话随机 Token 与 `Host`/`Origin` 白名单，防止跨站页面或 DNS 重绑定盗用麦克风。
3. **审批不可绕过**：语音输入强制 `expandPromptTemplates: false` 且屏蔽斜杠危险指令注入；审批遵循 First-Wins 一次性 Token，超大 Diff（>8000 字或 >20 选项）拒绝语音盲批。
4. **防忘关计费保护**：默认 45 秒静默自动进入 `STANDBY` 停止上送静音帧，单次连续开启达 30 分钟主动弹窗提醒，并显式告知“静音不停止云端按分钟计费”。

---

## Monorepo 项目结构与包体实测

```text
StepFun-Voice/
├── packages/
│   ├── protocol/                 # @stepvoice/protocol — 零依赖类型、VAD 预设、6 个窄工具契约
│   ├── ui/                       # @stepvoice/ui       — 单文件零 CDN 悬浮胶囊 + 双 AudioWorklet
│   ├── core/                     # @stepvoice/core     — 无头状态机、蒸馏器、审批、驱动、网关、Sidecar、伴侣、RPC 桥
│   └── plugin/                   # @stepvoice/plugin   — Step Code pi-package、MCP 服务端、独立 Demo/RPC CLI
├── plugins/
│   └── stepvoice/                # Step Code 桌面端声明式插件源（step.plugin.json + SKILL.md）
├── sidecar/
│   └── stepvoice-audio-daemon/   # 可选 Tier 2 Rust 无窗音频守护进程源码
├── hardware/
│   └── esp32-stepvoice-bridge/   # 可选 Tier 3 ESP32-S3 C 协议头与硬件接线指南
├── scripts/
│   └── pack-desktop-zip.py       # 符合 Step Code 便携 ZIP 规范的打包与 CRC 校验脚本
├── docs/
│   ├── ARCHITECTURE.md           # 完整架构设计与工程取舍蓝图
│   └── PROVIDERS.md              # 多引擎与三层音频面配置手册
└── .github/workflows/ci.yml      # Linux / Windows / macOS × Node 20/22/24 跨平台 CI
```

`npm pack --dry-run` 实测分发体积（纯 TypeScript，**0 原生编译**，唯一运行时依赖纯 JS `ws`）：

| 包名 | 压缩包大小 | 解压体积 | 说明 |
| :--- | ---: | ---: | :--- |
| `@stepvoice/protocol` | **8.6 kB** | 32.0 kB | 零依赖协议与 Schema |
| `@stepvoice/ui` | **10.0 kB** | 34.2 kB | 含 WS+WebRTC+PWA 胶囊与双 AudioWorklet |
| `@stepvoice/core` | **57.2 kB** | 266.0 kB | 全双工控制面、三引擎驱动、网关与伴侣 |
| `@stepvoice/plugin` | **19.9 kB** | 83.1 kB | Step Code CLI 扩展、Skill 与 MCP/RPC 入口 |
| **Desktop 便携 ZIP** | **61.6 kB** | 276.8 kB | 单文件自包含 `stepvoice-0.1.0.zip`（0 `node_modules`） |

---

## 本地开发、测试与打包

```bash
# 安装依赖（仅 16 个开发/运行包，无原生编译）
npm install

# 全量构建 4 个 workspace 包
npm run build

# 运行全部 21 项单元与端到端集成测试（基于 Node 内置 node:test）
npm test

# 构建并校验 Step Code 桌面端便携安装包（dist-release/stepvoice-0.1.0.zip）
npm run pack:desktop

# 校验所有 npm 包发布内容
npm pack -w @stepvoice/protocol --dry-run
npm pack -w @stepvoice/ui --dry-run
npm pack -w @stepvoice/core --dry-run
npm pack -w @stepvoice/plugin --dry-run
```

---

## 文档索引与开源协议

- 详细架构蓝图：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- 引擎与音频面配置：[docs/PROVIDERS.md](./docs/PROVIDERS.md)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md)
- 开源协议：[MIT License](./LICENSE)
