import {
  deriveStepFunRealtimeWsUrl,
  LocalVoiceGateway,
  resolveStepFunAuth,
  VoiceSessionController,
} from "@stepvoice/core";
import type {
  CodingHostBridge,
  HostEventCallbacks,
  HostWorkspaceStatus,
  ResolvedProviderAuth,
} from "@stepvoice/protocol";
import { launchFloatingCapsule } from "./browser-launcher.js";

/**
 * Standalone interactive demo runner (`npm run demo` or `npm run demo -- --mock`).
 * Lets you experience the Tier 1 Chromium-AEC floating capsule + StepAudio-3 Realtime
 * (or offline mock mode) immediately with simulated Step Code events.
 */
class StandaloneDemoHost implements CodingHostBridge {
  private readonly listeners = new Set<HostEventCallbacks>();
  private status: HostWorkspaceStatus = {
    cwd: process.cwd(),
    mode: "standalone",
    modelId: "step-5-demo",
    thinkingLevel: "medium",
    isBusy: false,
    isBlockedByDialog: false,
    isCompacting: false,
    activeTool: null,
    recentFiles: ["packages/core/src/controller.ts"],
  };

  getStatus(): HostWorkspaceStatus {
    return { ...this.status };
  }

  async resolveStepFunAuth(overrideKey?: string): Promise<ResolvedProviderAuth | null> {
    return resolveStepFunAuth({ overrideApiKey: overrideKey });
  }

  async sendUserMessage(
    text: string,
    options: { deliverAs: "steer" | "followUp" },
  ): Promise<{ accepted: boolean }> {
    console.log(`\n[Step Code 收到语音委派 (${options.deliverAs})] ${text}`);
    this.status.isBusy = true;
    for (const cb of this.listeners) cb.onAgentStart?.(text);

    setTimeout(() => {
      this.status.activeTool = "edit";
      for (const cb of this.listeners) cb.onToolStart?.("edit");
    }, 600);

    setTimeout(() => {
      this.status.activeTool = null;
      this.status.isBusy = false;
      const reply = `已完成对「${text}」的模拟修改，共更新 2 个文件，单测全部通过。`;
      console.log(`[Step Code 完成] ${reply}`);
      for (const cb of this.listeners) cb.onAgentSettled?.(reply);
    }, 2200);

    return { accepted: true };
  }

  async abortCurrentTurn(): Promise<{ aborted: boolean }> {
    this.status.isBusy = false;
    this.status.activeTool = null;
    console.log("\n[Step Code] 已收到语音打断（abort）");
    return { aborted: true };
  }

  setStatusBar(text: string | undefined): void {
    if (text) process.stdout.write(`\r[Status] ${text.padEnd(72)} `);
  }

  setWidgetLines(): void {}

  notify(message: string, level = "info"): void {
    console.log(`\n[StepVoice:${level}] ${message}`);
  }

  subscribe(callbacks: HostEventCallbacks): () => void {
    this.listeners.add(callbacks);
    return () => this.listeners.delete(callbacks);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const useMock = args.includes("--mock") || !(await resolveStepFunAuth());
  const noOpen = args.includes("--no-open");

  const host = new StandaloneDemoHost();
  const controller = new VoiceSessionController({
    host,
    config: {
      provider: useMock ? "mock" : "stepfun",
    },
  });
  const gateway = new LocalVoiceGateway(controller);
  const info = await gateway.start(0);

  if (useMock) {
    console.log("StepVoice Demo 运行在离线 Mock 模式（设置 STEPFUN_API_KEY 可直连 stepaudio-3-realtime）");
  } else {
    const auth = await host.resolveStepFunAuth();
    console.log(
      `StepVoice Demo 正在连接 StepFun Realtime: ${deriveStepFunRealtimeWsUrl({ baseUrl: auth?.baseUrl })}`,
    );
  }

  await controller.start();
  console.log(`\n🎙 语音悬浮胶囊地址: ${info.capsuleUrl}`);

  if (!noOpen) {
    const res = launchFloatingCapsule(info.capsuleUrl);
    console.log(`启动胶囊窗口: ${res.strategy}${res.browserPath ? ` (${res.browserPath})` : ""}`);
  }

  const shutdown = async () => {
    console.log("\n正在优雅关闭 StepVoice...");
    await controller.stop();
    await gateway.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
