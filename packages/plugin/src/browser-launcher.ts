import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

export interface LaunchCapsuleResult {
  launched: boolean;
  strategy: "chromium-app" | "system-open" | "manual";
  browserPath?: string;
}

const WIN_CHROMIUM_PATHS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
];

const MAC_CHROMIUM_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const LINUX_CHROMIUM_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/microsoft-edge",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function detectChromiumBinary(platform = process.platform): string | undefined {
  const candidates =
    platform === "win32"
      ? [
          ...WIN_CHROMIUM_PATHS,
          ...(process.env.LOCALAPPDATA
            ? [
                `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
                `${process.env.LOCALAPPDATA}\\Microsoft\\Edge\\Application\\msedge.exe`,
              ]
            : []),
        ]
      : platform === "darwin"
        ? MAC_CHROMIUM_PATHS
        : LINUX_CHROMIUM_PATHS;

  return candidates.find((p) => existsSync(p));
}

export function openInSystemBrowser(url: string): LaunchCapsuleResult {
  if (process.env.SSH_CONNECTION && !process.env.DISPLAY && process.platform !== "win32") {
    return { launched: false, strategy: "manual" };
  }
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
      return { launched: true, strategy: "system-open" };
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
      return { launched: true, strategy: "system-open" };
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return { launched: true, strategy: "system-open" };
  } catch {
    return { launched: false, strategy: "manual" };
  }
}

/**
 * Open the StepVoice Tier 1 floating capsule as a borderless Chromium --app mini-window
 * (380x164) when explicitly requested (`/voice popout` or `open_window: true`).
 */
export function launchFloatingCapsule(url: string): LaunchCapsuleResult {
  if (process.env.SSH_CONNECTION && !process.env.DISPLAY && process.platform !== "win32") {
    return { launched: false, strategy: "manual" };
  }

  const chromium = detectChromiumBinary();
  if (chromium) {
    try {
      const child = spawn(
        chromium,
        [`--app=${url}`, "--window-size=390,170", "--new-window"],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      return { launched: true, strategy: "chromium-app", browserPath: chromium };
    } catch {
      // fall through to OS default opener
    }
  }

  return openInSystemBrowser(url);
}
