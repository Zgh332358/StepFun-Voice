# StepVoice Tier 2 Optional Headless Native Audio Sidecar (`stepvoice-audio-daemon`)

This standalone Rust binary enables **zero-window pure-terminal voice mode** (`/voice mode headless`) for users who prefer not to open the Tier 1 Chromium-AEC floating capsule.

It is **completely optional** and decoupled from the `@stepvoice/plugin` npm package so default installations remain 100% pure TypeScript with zero native build dependencies.

## Build & Install

```bash
cd sidecar/stepvoice-audio-daemon
cargo build --release
mkdir -p ~/.stepvoice/bin
cp target/release/stepvoice-audio-daemon ~/.stepvoice/bin/
```

On Windows PowerShell:

```powershell
cd sidecar\stepvoice-audio-daemon
cargo build --release
New-Item -ItemType Directory -Force "$HOME\.stepvoice\bin" | Out-Null
Copy-Item "target\release\stepvoice-audio-daemon.exe" "$HOME\.stepvoice\bin\"
```

Then in Step Code:

```text
/voice mode headless
/voice
```

> **Tip**: When running headless without a browser's Chromium WebRTC APM, use headphones or an OS-level AEC input device to avoid speaker feedback triggering barge-in.
