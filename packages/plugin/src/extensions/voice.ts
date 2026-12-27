import {
  CompanionPairingManager,
  DEFAULT_LOCAL_GATEWAY_PORT,
  deriveOpenAIEndpoints,
  deriveStepFunRealtimeWsUrl,
  detectLanIpv4,
  LocalVoiceGateway,
  locateSidecarBinary,
  VoiceSessionController,
} from "@stepvoice/core";
import {
  DEFAULT_STEPFUN_MODEL,
  DEFAULT_VOICE_CONFIG,
  OPENAI_VOICES,
  STEPFUN_VOICES,
  defaultModelForProvider,
  defaultVoiceForProvider,
  type AudioPlaneMode,
  type ProviderKind,
  type VoiceConfig,
} from "@stepvoice/protocol";
import { detectChromiumBinary, launchFloatingCapsule, openInSystemBrowser } from "../browser-launcher.js";
import { StepCodeHostBridge } from "../step-host-bridge.js";
import type { StepExtensionAPI, StepExtensionContext } from "../step-types.js";

export interface StepVoiceExtensionOptions {
  initialConfig?: Partial<VoiceConfig>;
  disableAutoLaunch?: boolean;
}

const VALID_PROVIDERS: readonly ProviderKind[] = ["stepfun", "openai", "openai-live", "compat", "mock"];

const HELP_TEXT = [
  "StepVoice 实时语音命令：",
  "  /voice [on]                   开启全双工语音（默认 stepaudio-3-realtime + 编程 VAD）",
  "  /voice off                    关闭语音会话、伴侣网关并释放所有资源",
  "  /voice provider <id>          切换引擎: stepfun | openai | openai-live | compat | mock",
  "  /voice mode <capsule|headless> 切换音频面: Tier 1 悬浮胶囊 (AEC) | Tier 2 无窗 Sidecar",
  "  /voice companion [on|off|code] 开关 Tier 3 局域网配对（手机 PWA / ESP32-S3 桌面外设）",
  "  /voice ptt | vad | chat       切换激活模式（按住空格 / 编程 650ms / 闲聊 250ms）",
  "  /voice quiet | brief | audio  切换播报级别（静默听令 / 精简播报 / 完整语音）",
  "  /voice mute | unmute          静音 / 取消静音",
  "  /voice standby | wake         待机省流 / 唤醒",
  "  /voice voice [id]             查看或切换音色",
  "  /voice url | status | doctor  重开胶囊 / 查看实时状态 / 全链路体检",
].join("\n");

export function createStepVoiceExtension(options: StepVoiceExtensionOptions = {}) {
  return function stepVoiceExtension(pi: StepExtensionAPI): void {
    const bridge = new StepCodeHostBridge(pi);
    let controller: VoiceSessionController | null = null;
    let gateway: LocalVoiceGateway | null = null;
    let companion: CompanionPairingManager | null = null;
    let savedConfig: Partial<VoiceConfig> = { ...options.initialConfig };

    const teardownCompanion = async () => {
      const comp = companion;
      companion = null;
      await comp?.stop().catch(() => {});
    };

    const teardown = async () => {
      bridge.setVoiceActive(false);
      await teardownCompanion();
      const gw = gateway;
      const ctrl = controller;
      gateway = null;
      controller = null;
      await ctrl?.stop().catch(() => {});
      await gw?.stop().catch(() => {});
    };

    const ensureRunning = async (
      ctx: StepExtensionContext,
      overrides: Partial<VoiceConfig> = {},
      forceRestart = false,
    ) => {
      bridge.setContext(ctx);
      savedConfig = { ...savedConfig, ...overrides };

      if (
        !forceRestart &&
        controller &&
        controller.getSnapshot().state !== "OFF" &&
        controller.getSnapshot().state !== "ERROR"
      ) {
        controller.updateModes({
          activationMode: overrides.activationMode,
          outputMode: overrides.outputMode,
          vadPreset: overrides.vadPreset,
          voice: overrides.voice,
          audioPlane: overrides.audioPlane,
        });
        return;
      }

      await teardown();

      const merged: VoiceConfig = {
        ...DEFAULT_VOICE_CONFIG,
        ...savedConfig,
      };
      const ctrl = new VoiceSessionController({
        host: bridge,
        config: merged,
      });
      const gw = new LocalVoiceGateway(ctrl, {
        onOpenExternal: (audioUrl) => {
          openInSystemBrowser(audioUrl);
        },
      });
      controller = ctrl;
      gateway = gw;

      try {
        const info = await gw.start(DEFAULT_LOCAL_GATEWAY_PORT);
        bridge.setVoiceActive(true);
        await ctrl.start();

        const shouldAutoLaunch =
          !options.disableAutoLaunch &&
          merged.audioPlane === "capsule" &&
          merged.autoOpenCapsule &&
          ctx.mode !== "print" &&
          ctx.mode !== "json";

        if (shouldAutoLaunch) {
          const launched = launchFloatingCapsule(info.capsuleUrl);
          ctx.ui.notify(
            `StepVoice 已启动（${ctrl.getConfig().provider} / ${ctrl.getConfig().model} · ${launched.strategy}）。页面地址：${info.capsuleUrl}`,
            "info",
          );
        } else if (merged.audioPlane === "headless") {
          ctx.ui.notify(`StepVoice 已在 Tier 2 无窗 Sidecar 模式启动（${ctrl.getConfig().model}）。`, "info");
        } else {
          ctx.ui.notify(
            `StepVoice 已就绪（${ctrl.getConfig().model}）。按 Ctrl+T 在侧边浏览器打开：${info.capsuleUrl}（如需独立小窗请运行 /voice popout）`,
            "info",
          );
        }

        pi.appendEntry?.("stepvoice:prefs", {
          provider: ctrl.getConfig().provider,
          audioPlane: ctrl.getConfig().audioPlane,
          model: ctrl.getConfig().model,
          voice: ctrl.getConfig().voice,
          activationMode: ctrl.getConfig().activationMode,
          outputMode: ctrl.getConfig().outputMode,
          vadPreset: ctrl.getConfig().vadPreset,
        });
      } catch {
        await teardown();
      }
    };

    pi.on("session_shutdown", async () => {
      await teardown();
    });

    pi.registerCommand("voice", {
      description: "Embedded full-duplex voice interaction for Step Code (/voice help for options)",
      handler: async (rawArgs, ctx) => {
        bridge.setContext(ctx);
        const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] ?? "").toLowerCase();
        const arg1 = (parts[1] ?? "").toLowerCase();

        if (!sub || sub === "on" || sub === "start") {
          if (controller && controller.getSnapshot().connected && !sub) {
            await teardown();
            ctx.ui.notify("StepVoice 已关闭。", "info");
            return;
          }
          await ensureRunning(ctx);
          return;
        }

        if (sub === "off" || sub === "stop") {
          await teardown();
          ctx.ui.notify("StepVoice 已关闭并释放所有音频、Sidecar 与伴侣网关资源。", "info");
          return;
        }

        if (sub === "help" || sub === "-h" || sub === "--help") {
          ctx.ui.notify(HELP_TEXT, "info");
          return;
        }

        if (sub === "provider") {
          if (!arg1 || !VALID_PROVIDERS.includes(arg1 as ProviderKind)) {
            ctx.ui.notify(`可选语音引擎：${VALID_PROVIDERS.join(" | ")}`, "info");
            return;
          }
          const nextProvider = arg1 as ProviderKind;
          const nextModel = parts[2] || defaultModelForProvider(nextProvider);
          const nextVoice = defaultVoiceForProvider(nextProvider);
          const wasRunning = Boolean(controller && controller.getSnapshot().state !== "OFF");
          savedConfig = { ...savedConfig, provider: nextProvider, model: nextModel, voice: nextVoice };
          if (wasRunning) {
            await ensureRunning(ctx, savedConfig, true);
          } else {
            ctx.ui.notify(`StepVoice 引擎已切换为 ${nextProvider} (${nextModel})，运行 /voice 启动。`, "info");
          }
          return;
        }

        if (sub === "mode") {
          if (arg1 !== "capsule" && arg1 !== "headless") {
            ctx.ui.notify("用法: /voice mode capsule (Tier 1 Chromium AEC) | /voice mode headless (Tier 2 Sidecar)", "info");
            return;
          }
          const nextPlane = arg1 as AudioPlaneMode;
          const wasRunning = Boolean(controller && controller.getSnapshot().state !== "OFF");
          savedConfig = { ...savedConfig, audioPlane: nextPlane };
          if (wasRunning) {
            await ensureRunning(ctx, { audioPlane: nextPlane }, true);
          } else {
            ctx.ui.notify(`StepVoice 音频面已设为 ${nextPlane}，运行 /voice 启动。`, "info");
          }
          return;
        }

        if (sub === "companion") {
          if (arg1 === "off" || arg1 === "stop") {
            await teardownCompanion();
            ctx.ui.notify("StepVoice Tier 3 局域网伴侣网关已关闭。", "info");
            return;
          }
          if (!controller || controller.getSnapshot().state === "OFF") {
            await ensureRunning(ctx);
          }
          if (!controller) return;
          if (!companion) {
            companion = new CompanionPairingManager(controller);
            await companion.start(0);
          } else if (arg1 === "code" || arg1 === "rotate") {
            companion.rotatePairingCode();
          }
          ctx.ui.notify(companion.formatTerminalCard(), "info");
          return;
        }

        if (sub === "ptt") {
          await ensureRunning(ctx, { activationMode: "ptt" });
          ctx.ui.notify("StepVoice 已切换为 PTT 模式（在胶囊窗口按住 Space 说话）。", "info");
          return;
        }

        if (sub === "vad") {
          await ensureRunning(ctx, { activationMode: "vad", vadPreset: "coding" });
          ctx.ui.notify("StepVoice 已切换为编程全双工 VAD（650ms 停顿容忍）。", "info");
          return;
        }

        if (sub === "chat") {
          await ensureRunning(ctx, { activationMode: "vad", vadPreset: "chat" });
          ctx.ui.notify("StepVoice 已切换为极速闲聊 VAD（250ms 停顿）。", "info");
          return;
        }

        if (sub === "quiet" || sub === "tool-only") {
          await ensureRunning(ctx, { outputMode: "tool-only" });
          ctx.ui.notify("StepVoice 已切换为静默听令模式（只操控 Step Code，不播语音）。", "info");
          return;
        }

        if (sub === "brief") {
          await ensureRunning(ctx, { outputMode: "brief" });
          ctx.ui.notify("StepVoice 已切换为精简播报模式。", "info");
          return;
        }

        if (sub === "audio") {
          await ensureRunning(ctx, { outputMode: "audio" });
          ctx.ui.notify("StepVoice 已恢复完整语音回复模式。", "info");
          return;
        }

        if (sub === "mute") {
          controller?.setMuted(true);
          ctx.ui.notify("StepVoice 麦克风已静音（注意：静音不会停止云端按分钟计费，长时间不用请 /voice off）。", "info");
          return;
        }

        if (sub === "unmute") {
          controller?.setMuted(false);
          ctx.ui.notify("StepVoice 已取消静音。", "info");
          return;
        }

        if (sub === "standby") {
          controller?.enterStandby();
          ctx.ui.notify("StepVoice 已进入待机省流模式。", "info");
          return;
        }

        if (sub === "wake") {
          controller?.wakeFromStandby();
          ctx.ui.notify("StepVoice 已唤醒。", "info");
          return;
        }

        if (sub === "voice") {
          const voiceArg = parts[1] ?? "";
          if (!voiceArg) {
            const p = savedConfig.provider ?? DEFAULT_VOICE_CONFIG.provider;
            const list = (p === "openai" || p === "openai-live" ? OPENAI_VOICES : STEPFUN_VOICES)
              .map((v) => `${v.id} (${v.label})`)
              .join(" | ");
            ctx.ui.notify(`常用音色 (${p})：${list}`, "info");
            return;
          }
          savedConfig.voice = voiceArg;
          controller?.updateModes({ voice: voiceArg });
          ctx.ui.notify(`StepVoice 音色已设为：${voiceArg}`, "info");
          return;
        }

        if (sub === "url" || sub === "popout") {
          const url = gateway?.getInfo().capsuleUrl;
          if (!url) {
            ctx.ui.notify("StepVoice 当前未启动，请先运行 /voice。", "warning");
            return;
          }
          if (sub === "popout" && !options.disableAutoLaunch) launchFloatingCapsule(url);
          ctx.ui.notify(`StepVoice 语音页面地址（推荐 Ctrl+T 侧边栏打开）：${url}`, "info");
          return;
        }

        if (sub === "status") {
          const snap = controller?.getSnapshot();
          if (!snap || snap.state === "OFF") {
            ctx.ui.notify("StepVoice: OFF（运行 /voice 开启）", "info");
            return;
          }
          const lanPart = snap.pairing?.active ? ` | companion=LAN(${snap.pairing.pairedClients})` : "";
          ctx.ui.notify(
            `StepVoice: ${snap.state} | provider=${snap.provider} (${snap.transportMedia}) | plane=${snap.audioPlane} | model=${snap.model} | voice=${snap.voice} | mode=${snap.activationMode}/${snap.outputMode} | capsule=${snap.companionConnected ? "connected" : "waiting"} | elapsed=${snap.sessionElapsedSec}s${lanPart}`,
            "info",
          );
          return;
        }

        if (sub === "doctor") {
          const [sfAuth, oaiAuth, compatAuth] = await Promise.all([
            bridge.resolveProviderAuth("stepfun"),
            bridge.resolveProviderAuth("openai"),
            bridge.resolveProviderAuth("compat"),
          ]);
          const sfWs = deriveStepFunRealtimeWsUrl({
            wsUrl: savedConfig.wsUrl,
            baseUrl: sfAuth?.baseUrl,
            model: savedConfig.model ?? DEFAULT_STEPFUN_MODEL,
          });
          const oaiEndpoints = deriveOpenAIEndpoints(oaiAuth?.baseUrl);
          const browser = detectChromiumBinary();
          const sidecarBin = locateSidecarBinary();
          const lanIp = detectLanIpv4();

          const lines = [
            "=== StepVoice Doctor ===",
            `StepFun 登录态: ${sfAuth ? `OK (${sfAuth.source} / provider=${sfAuth.providerId})` : "未检测到（在 Step Code 运行 /login 或设 STEPFUN_API_KEY）"}`,
            `  └─ StepFun WS: ${sfWs}`,
            `OpenAI 凭据:   ${oaiAuth ? `OK (${oaiAuth.source} / provider=${oaiAuth.providerId})` : "未配置（设 OPENAI_API_KEY 可启用 WebRTC gpt-realtime / gpt-live-1.2）"}`,
            `  └─ OpenAI WebRTC: ${oaiEndpoints.realtimeCallsUrl} | ${oaiEndpoints.liveSessionsUrl}`,
            `Compat/Local:  ${compatAuth ? `OK (${compatAuth.baseUrl})` : "未配置（设 STEPVOICE_COMPAT_WS_URL 接入本地语音网关）"}`,
            `Tier 1 Chromium AEC: ${browser ? `OK (${browser})` : "未检测到独立 Chromium，将回退系统默认浏览器"}`,
            `Tier 2 Headless Sidecar: ${sidecarBin ? `OK (${sidecarBin})` : "未安装（可选，按需编译 sidecar/stepvoice-audio-daemon）"}`,
            `Tier 3 LAN 伴侣地址: ${lanIp}（默认关闭，仅 /voice companion on 启用）`,
            `Node 运行时: ${process.version}`,
          ];
          ctx.ui.notify(lines.join("\n"), sfAuth || oaiAuth || compatAuth ? "info" : "warning");
          return;
        }

        ctx.ui.notify(`未知子命令 "/voice ${rawArgs.trim()}"。\n${HELP_TEXT}`, "warning");
      },
    });
  };
}

export default createStepVoiceExtension();
