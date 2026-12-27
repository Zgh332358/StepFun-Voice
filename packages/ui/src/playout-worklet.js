/**
 * StepVoice Playout AudioWorkletProcessor
 * - Receives 24kHz mono PCM16 chunks from StepFun/OpenAI Realtime stream
 * - Maintains a configurable jitter reserve (default 60ms) before starting playback
 * - Tracks exact playedMs per active response itemId for precision conversation.item.truncate
 * - Supports <10ms instant flush() on barge-in interruption
 */
class StepVoicePlayoutProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.sourceRate = opts.sourceSampleRate || 24000;
    this.reserveSamples = Math.round((this.sourceRate * (opts.reserveMs || 60)) / 1000);
    // 10 seconds ring buffer at 24kHz
    this.capacity = this.sourceRate * 10;
    this.ring = new Float32Array(this.capacity);
    this.readPtr = 0;
    this.writePtr = 0;
    this.buffered = 0;
    this.primed = false;
    this.fracPos = 0;
    this.activeItemId = "";
    this.playedSourceSamples = 0;
    this.reportCounter = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "push") {
        if (msg.itemId && msg.itemId !== this.activeItemId) {
          this.activeItemId = msg.itemId;
          this.playedSourceSamples = 0;
        }
        const int16 = new Int16Array(msg.buffer);
        this.enqueue(int16);
      } else if (msg.type === "flush") {
        const playedMs = Math.round((this.playedSourceSamples * 1000) / this.sourceRate);
        const itemId = this.activeItemId;
        this.readPtr = 0;
        this.writePtr = 0;
        this.buffered = 0;
        this.primed = false;
        this.fracPos = 0;
        this.activeItemId = "";
        this.playedSourceSamples = 0;
        this.port.postMessage({ type: "flushed", itemId, playedMs });
      }
    };
  }

  enqueue(int16) {
    for (let i = 0; i < int16.length; i++) {
      if (this.buffered >= this.capacity - 1) {
        // Drop oldest sample to prevent unbounded latency
        this.readPtr = (this.readPtr + 1) % this.capacity;
        this.buffered--;
      }
      this.ring[this.writePtr] = int16[i] / 32768;
      this.writePtr = (this.writePtr + 1) % this.capacity;
      this.buffered++;
    }
    if (!this.primed && this.buffered >= this.reserveSamples) {
      this.primed = true;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const ch = out[0];

    if (!this.primed || this.buffered < 2) {
      ch.fill(0);
      if (this.buffered === 0 && this.primed) {
        this.primed = false;
        const playedMs = Math.round((this.playedSourceSamples * 1000) / this.sourceRate);
        this.port.postMessage({ type: "drained", itemId: this.activeItemId, playedMs });
      }
      return true;
    }

    const step = this.sourceRate / sampleRate;
    let rmsSum = 0;

    for (let i = 0; i < ch.length; i++) {
      if (this.buffered < 2) {
        ch[i] = 0;
        continue;
      }
      const idx0 = this.readPtr;
      const idx1 = (this.readPtr + 1) % this.capacity;
      const s = this.ring[idx0] + (this.ring[idx1] - this.ring[idx0]) * this.fracPos;
      ch[i] = s;
      rmsSum += s * s;

      this.fracPos += step;
      while (this.fracPos >= 1 && this.buffered > 0) {
        this.fracPos -= 1;
        this.readPtr = (this.readPtr + 1) % this.capacity;
        this.buffered--;
        this.playedSourceSamples++;
      }
    }

    this.reportCounter++;
    if (this.reportCounter >= 8) {
      this.reportCounter = 0;
      const rms = Math.sqrt(rmsSum / ch.length);
      const playedMs = Math.round((this.playedSourceSamples * 1000) / this.sourceRate);
      this.port.postMessage({ type: "progress", itemId: this.activeItemId, playedMs, rms });
    }
    return true;
  }
}

registerProcessor("stepvoice-playout-processor", StepVoicePlayoutProcessor);
