import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface NativeMicCallbacks {
  onReady?: (info: { backend: string; sampleRate: number }) => void;
  onPcmFrame?: (audioBase64: string, rms: number) => void;
  onError?: (message: string) => void;
  onExit?: (code: number | null) => void;
}

/**
 * Built-in Windows PowerShell + winmm.dll (WAVE_MAPPER) 24kHz mono PCM16 microphone capture.
 * Requires ZERO external installs, ZERO node-gyp, ZERO localized device names.
 * Emits strict LF JSONL on stdout: {"type":"ready",...} and {"type":"pcm","audioBase64":"...","rms":0.01}
 */
const WINMM_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class StepVoiceWinMic {
  private const uint WAVE_MAPPER = 0xFFFFFFFF;
  private const uint CALLBACK_EVENT = 0x00050000;
  private const uint WHDR_DONE = 0x00000001;

  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  [DllImport("winmm.dll")] private static extern uint waveInGetNumDevs();
  [DllImport("winmm.dll")] private static extern uint waveInOpen(out IntPtr hWaveIn, uint uDeviceID, ref WAVEFORMATEX lpFormat, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
  [DllImport("winmm.dll")] private static extern uint waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);
  [DllImport("winmm.dll")] private static extern uint waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);
  [DllImport("winmm.dll")] private static extern uint waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);
  [DllImport("winmm.dll")] private static extern uint waveInStart(IntPtr hWaveIn);
  [DllImport("winmm.dll")] private static extern uint waveInStop(IntPtr hWaveIn);
  [DllImport("winmm.dll")] private static extern uint waveInReset(IntPtr hWaveIn);
  [DllImport("winmm.dll")] private static extern uint waveInClose(IntPtr hWaveIn);

  private static volatile bool _running = true;

  public static int Run() {
    if (waveInGetNumDevs() == 0) {
      Console.Out.WriteLine("{\\"type\\":\\"error\\",\\"message\\":\\"No Windows microphone input device detected\\"}");
      Console.Out.Flush();
      return 1;
    }

    // Stop cleanly when parent closes stdin
    Thread stdinWatcher = new Thread(() => {
      try {
        while (Console.In.ReadLine() != null) {}
      } catch {}
      _running = false;
    });
    stdinWatcher.IsBackground = true;
    stdinWatcher.Start();

    WAVEFORMATEX fmt = new WAVEFORMATEX {
      wFormatTag = 1, // PCM
      nChannels = 1,
      nSamplesPerSec = 24000,
      wBitsPerSample = 16,
      nBlockAlign = 2,
      nAvgBytesPerSec = 48000,
      cbSize = 0
    };

    using (AutoResetEvent evt = new AutoResetEvent(false)) {
      IntPtr hWaveIn = IntPtr.Zero;
      uint rc = waveInOpen(out hWaveIn, WAVE_MAPPER, ref fmt, evt.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CALLBACK_EVENT);
      if (rc != 0) {
        Console.Out.WriteLine("{\\"type\\":\\"error\\",\\"message\\":\\"waveInOpen failed with code " + rc + "\\"}");
        Console.Out.Flush();
        return 2;
      }

      const int NUM_BUFS = 6;
      const int FRAME_BYTES = 960; // 20ms @ 24kHz s16le mono
      uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
      IntPtr[] hdrPtrs = new IntPtr[NUM_BUFS];
      IntPtr[] dataPtrs = new IntPtr[NUM_BUFS];
      byte[] managed = new byte[FRAME_BYTES];

      try {
        for (int i = 0; i < NUM_BUFS; i++) {
          dataPtrs[i] = Marshal.AllocHGlobal(FRAME_BYTES);
          hdrPtrs[i] = Marshal.AllocHGlobal((int)hdrSize);
          WAVEHDR hdr = new WAVEHDR { lpData = dataPtrs[i], dwBufferLength = FRAME_BYTES };
          Marshal.StructureToPtr(hdr, hdrPtrs[i], false);
          waveInPrepareHeader(hWaveIn, hdrPtrs[i], hdrSize);
          waveInAddBuffer(hWaveIn, hdrPtrs[i], hdrSize);
        }

        rc = waveInStart(hWaveIn);
        if (rc != 0) {
          Console.Out.WriteLine("{\\"type\\":\\"error\\",\\"message\\":\\"waveInStart failed with code " + rc + "\\"}");
          Console.Out.Flush();
          return 3;
        }

        Console.Out.WriteLine("{\\"type\\":\\"ready\\",\\"backend\\":\\"winmm-wavein\\",\\"sampleRate\\":24000}");
        Console.Out.Flush();

        while (_running) {
          evt.WaitOne(100);
          for (int i = 0; i < NUM_BUFS && _running; i++) {
            WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(hdrPtrs[i], typeof(WAVEHDR));
            if ((hdr.dwFlags & WHDR_DONE) != 0) {
              int recorded = (int)Math.Min(hdr.dwBytesRecorded, (uint)FRAME_BYTES);
              if (recorded > 0) {
                Marshal.Copy(hdr.lpData, managed, 0, recorded);
                double sumSq = 0;
                int samples = recorded / 2;
                for (int s = 0; s < samples; s++) {
                  short sample = (short)(managed[s * 2] | (managed[s * 2 + 1] << 8));
                  double f = sample / 32768.0;
                  sumSq += f * f;
                }
                double rms = samples > 0 ? Math.Sqrt(sumSq / samples) : 0;
                string b64 = Convert.ToBase64String(managed, 0, recorded);
                Console.Out.WriteLine("{\\"type\\":\\"pcm\\",\\"audioBase64\\":\\"" + b64 + "\\",\\"rms\\":" + rms.ToString("0.0000", System.Globalization.CultureInfo.InvariantCulture) + "}");
                Console.Out.Flush();
              }
              waveInAddBuffer(hWaveIn, hdrPtrs[i], hdrSize);
            }
          }
        }
      } finally {
        waveInStop(hWaveIn);
        waveInReset(hWaveIn);
        for (int i = 0; i < NUM_BUFS; i++) {
          if (hdrPtrs[i] != IntPtr.Zero) {
            waveInUnprepareHeader(hWaveIn, hdrPtrs[i], hdrSize);
            Marshal.FreeHGlobal(hdrPtrs[i]);
          }
          if (dataPtrs[i] != IntPtr.Zero) Marshal.FreeHGlobal(dataPtrs[i]);
        }
        waveInClose(hWaveIn);
      }
    }
    return 0;
  }
}
"@
[Environment]::Exit([StepVoiceWinMic]::Run())
`;

/**
 * Zero-install OS Native Microphone Capture Bridge.
 * Automatically kicks in when Step Code's Ctrl+T Electron WebView blocks `getUserMedia`,
 * so users can speak directly inside Step Code without opening any external browser window!
 * - Windows: built-in `winmm.dll` (WAVE_MAPPER) via PowerShell (0 dependencies!)
 * - macOS: `rec` (sox) or `ffmpeg -f avfoundation -i :0`
 * - Linux: `arecord -f S16_LE -r 24000 -c 1 -t raw`
 */
export class NativeMicCapture {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = "";
  private rawPcmBuf = Buffer.alloc(0);
  private callbacks: NativeMicCallbacks = {};
  private muted = false;

  isRunning(): boolean {
    return this.proc !== null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  start(callbacks: NativeMicCallbacks): void {
    if (this.proc) return;
    this.callbacks = callbacks;
    this.stdoutBuf = "";
    this.rawPcmBuf = Buffer.alloc(0);

    if (process.platform === "win32") {
      this.startWindowsWinmm();
      return;
    }
    if (process.platform === "darwin") {
      this.startRawPcmSpawn("ffmpeg", [
        "-loglevel",
        "error",
        "-f",
        "avfoundation",
        "-i",
        ":0",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-f",
        "s16le",
        "pipe:1",
      ], "macos-avfoundation");
      return;
    }
    this.startRawPcmSpawn("arecord", ["-q", "-f", "S16_LE", "-r", "24000", "-c", "1", "-t", "raw"], "linux-arecord");
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 450);
      t.unref?.();
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private startWindowsWinmm(): void {
    const encoded = Buffer.from(WINMM_PS_SCRIPT, "utf16le").toString("base64");
    const proc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx = this.stdoutBuf.indexOf("\n");
      while (idx >= 0) {
        let line = this.stdoutBuf.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (line.trim()) this.handleJsonLine(line);
        idx = this.stdoutBuf.indexOf("\n");
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      const msg = chunk.trim();
      // PowerShell emits harmless CLIXML progress headers on stderr with -EncodedCommand
      if (!msg || msg.startsWith("#< CLIXML") || msg.startsWith("<Objs ") || msg.includes("Preparing modules")) {
        return;
      }
      this.callbacks.onError?.(msg);
    });

    proc.on("error", (err) => this.callbacks.onError?.(err.message));
    proc.on("exit", (code) => {
      if (this.proc === proc) this.proc = null;
      this.callbacks.onExit?.(code);
    });
  }

  private startRawPcmSpawn(command: string, args: string[], backend: string): void {
    const proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    let announced = false;

    proc.stdout.on("data", (chunk: Buffer) => {
      if (!announced) {
        announced = true;
        this.callbacks.onReady?.({ backend, sampleRate: 24000 });
      }
      this.rawPcmBuf = Buffer.concat([this.rawPcmBuf, chunk]);
      while (this.rawPcmBuf.length >= 960) {
        const frame = this.rawPcmBuf.subarray(0, 960);
        this.rawPcmBuf = this.rawPcmBuf.subarray(960);
        if (this.muted) continue;
        let sumSq = 0;
        for (let i = 0; i < 480; i++) {
          const sample = frame.readInt16LE(i * 2) / 32768;
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / 480);
        this.callbacks.onPcmFrame?.(frame.toString("base64"), rms);
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      const msg = chunk.trim();
      // PowerShell emits harmless CLIXML progress headers on stderr with -EncodedCommand
      if (!msg || msg.startsWith("#< CLIXML") || msg.startsWith("<Objs ") || msg.includes("Preparing modules")) {
        return;
      }
      this.callbacks.onError?.(msg);
    });

    proc.on("error", (err) => this.callbacks.onError?.(`${command} unavailable: ${err.message}`));
    proc.on("exit", (code) => {
      if (this.proc === proc) this.proc = null;
      this.callbacks.onExit?.(code);
    });
  }

  private handleJsonLine(line: string): void {
    let msg: { type?: string; backend?: string; sampleRate?: number; audioBase64?: string; rms?: number; message?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "ready") {
      this.callbacks.onReady?.({ backend: msg.backend || "winmm-wavein", sampleRate: msg.sampleRate || 24000 });
    } else if (msg.type === "pcm" && msg.audioBase64) {
      if (!this.muted) {
        this.callbacks.onPcmFrame?.(msg.audioBase64, msg.rms ?? 0);
      }
    } else if (msg.type === "error") {
      this.callbacks.onError?.(msg.message || "Native mic error");
    }
  }
}
