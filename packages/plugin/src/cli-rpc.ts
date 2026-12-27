#!/usr/bin/env node
import {
  CompanionPairingManager,
  LocalVoiceGateway,
  StepCodeRpcBridge,
  VoiceSessionController,
} from "@stepvoice/core";
import {
  defaultModelForProvider,
  defaultVoiceForProvider,
  type AudioPlaneMode,
  type ProviderKind,
} from "@stepvoice/protocol";
import { launchFloatingCapsule } from "./browser-launcher.js";

/**
 * Standalone RPC launcher (`stepvoice-rpc`):
 * Spawns `step --mode rpc` and attaches StepVoice to it so external IDEs (VS Code / Cursor)
 * or headless hosts can drive Step Code by voice with zero coupling to the TUI.
 *
 * Flags:
 *   --provider stepfun|openai|openai-live|compat|mock
 *   --mode capsule|headless
 *   --companion          Enable Tier 3 LAN pairing for Phone PWA / ESP32-S3
 *   --no-open            Do not auto-launch browser window
 *   --step-bin <path>    Custom path to `step` binary (defaults to "step")
 */
async function main() {
  const args = process.argv.slice(2);
  const flagValue = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const provider = (flagValue("--provider") as ProviderKind | undefined) ?? "stepfun";
  const audioPlane = (flagValue("--mode") as AudioPlaneMode | undefined) ?? "capsule";
  const enableCompanion = args.includes("--companion");
  const noOpen = args.includes("--no-open");
  const stepBin = flagValue("--step-bin") ?? "step";

  const rpcBridge = new StepCodeRpcBridge({ command: stepBin, cwd: process.cwd() });
  rpcBridge.start();

  const controller = new VoiceSessionController({
    host: rpcBridge,
    config: {
      provider,
      model: flagValue("--model") ?? defaultModelForProvider(provider),
      voice: flagValue("--voice") ?? defaultVoiceForProvider(provider),
      audioPlane,
    },
  });

  const gateway = new LocalVoiceGateway(controller);
  const info = await gateway.start(0);
  await controller.start();

  console.log(`[StepVoice RPC] Attached to "${stepBin} --mode rpc" (provider=${provider}, plane=${audioPlane})`);
  console.log(`[StepVoice RPC] Capsule URL: ${info.capsuleUrl}`);

  let companion: CompanionPairingManager | null = null;
  if (enableCompanion) {
    companion = new CompanionPairingManager(controller);
    await companion.start(0);
    console.log(companion.formatTerminalCard());
  }

  if (!noOpen && audioPlane === "capsule") {
    launchFloatingCapsule(info.capsuleUrl);
  }

  const shutdown = async () => {
    console.log("\n[StepVoice RPC] Shutting down...");
    await companion?.stop().catch(() => {});
    await controller.stop().catch(() => {});
    await gateway.stop().catch(() => {});
    rpcBridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
