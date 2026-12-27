/**
 * StepVoice Capture AudioWorkletProcessor
 * - Receives Chromium WebRTC-APM processed audio (hardware AEC + NS + AGC)
 * - Resamples from host AudioContext sampleRate (48kHz / 44.1kHz / etc.) to 24kHz mono PCM16
 * - Emits 20ms frames (480 samples = 960 bytes) + RMS level for voice orb visualization & local barge-in detection
 */
class StepVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetSampleRate || 24000;
    this.frameSamples = opts.frameSamples || 480; // 20ms @ 24kHz
    this.outBuf = new Int16Array(this.frameSamples);
    this.outIdx = 0;
    this.srcPos = 0;
    this.muted = false;
    this.rmsAccum = 0;
    this.rmsCount = 0;

    this.port.onmessage = (ev) => {
      if (!ev.data) return;
      if (ev.data.type === "mute") {
        this.muted = Boolean(ev.data.muted);
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0];
    const ratio = sampleRate / this.targetRate;

    if (this.muted) {
      this.rmsAccum = 0;
      this.rmsCount = 0;
      return true;
    }

    while (this.srcPos < ch.length) {
      const idx0 = Math.floor(this.srcPos);
      const frac = this.srcPos - idx0;
      const s0 = ch[idx0] || 0;
      const s1 = idx0 + 1 < ch.length ? ch[idx0 + 1] : s0;
      const sample = s0 + (s1 - s0) * frac;

      const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
      this.rmsAccum += clamped * clamped;
      this.rmsCount++;

      this.outBuf[this.outIdx++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      if (this.outIdx >= this.frameSamples) {
        const rms = this.rmsCount > 0 ? Math.sqrt(this.rmsAccum / this.rmsCount) : 0;
        const copy = new Int16Array(this.outBuf);
        this.port.postMessage({ type: "pcm", buffer: copy.buffer, rms }, [copy.buffer]);
        this.outIdx = 0;
        this.rmsAccum = 0;
        this.rmsCount = 0;
      }
      this.srcPos += ratio;
    }
    this.srcPos -= ch.length;
    return true;
  }
}

registerProcessor("stepvoice-capture-processor", StepVoiceCaptureProcessor);
