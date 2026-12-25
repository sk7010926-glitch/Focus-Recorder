class LivePcmWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.targetSampleRate = opts.targetSampleRate || 16000;
    this.frameSamples = opts.frameSamples || 1600; // 100 ms at 16 kHz
    this.paused = false;
    this.buffer = new Float32Array(this.frameSamples);
    this.writeIndex = 0;
    this.totalFramesEmitted = 0;
    this.srcCursor = 0;
    this.prevSample = 0;
    this.gen = 0;

    this.port.onmessage = (e) => {
      if (e.data?.type === 'pause') this.paused = true;
      else if (e.data?.type === 'resume') this.paused = false;
      else if (e.data?.type === 'reset') {
        this.writeIndex = 0;
        this.srcCursor = 0;
        this.prevSample = 0;
        this.totalFramesEmitted = 0;
        this.paused = false;
        if (typeof e.data.gen === 'number') this.gen = e.data.gen;
      }
    };
  }

  emitFrame() {
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < this.frameSamples; i++) {
      const v = this.buffer[i];
      const av = v < 0 ? -v : v;
      sumSq += v * v;
      if (av > peak) peak = av;
    }
    const rms = Math.sqrt(sumSq / this.frameSamples);
    const out = this.buffer.slice();
    const startSec = (this.totalFramesEmitted * this.frameSamples) / this.targetSampleRate;
    const durSec = this.frameSamples / this.targetSampleRate;
    this.totalFramesEmitted++;
    this.port.postMessage(
      {
        type: 'frame',
        gen: this.gen,
        pcm: out,
        rms,
        peak,
        startSec,
        endSec: startSec + durSec,
        sampleRate: this.targetSampleRate,
      },
      [out.buffer]
    );
    this.writeIndex = 0;
  }

  process(inputs) {
    const input = inputs?.[0];
    if (!input || input.length === 0 || !input[0]?.length) {
      return true;
    }
    if (this.paused) {
      return true;
    }

    const chCount = input.length;
    const len = input[0].length;
    const ratio = sampleRate / this.targetSampleRate;

    if (sampleRate === this.targetSampleRate) {
      for (let i = 0; i < len; i++) {
        let s = 0;
        for (let c = 0; c < chCount; c++) s += input[c][i];
        this.buffer[this.writeIndex++] = s / chCount;
        if (this.writeIndex >= this.frameSamples) this.emitFrame();
      }
      return true;
    }

    // Linear resampling from AudioContext sampleRate -> 16 kHz across block boundaries
    while (this.srcCursor < len) {
      const k0 = Math.floor(this.srcCursor);
      const frac = this.srcCursor - k0;
      let s0 = 0;
      if (k0 < 0) {
        s0 = this.prevSample;
      } else {
        for (let c = 0; c < chCount; c++) s0 += input[c][k0];
        s0 /= chCount;
      }
      let s1 = s0;
      if (k0 + 1 < len) {
        s1 = 0;
        for (let c = 0; c < chCount; c++) s1 += input[c][k0 + 1];
        s1 /= chCount;
      }
      this.buffer[this.writeIndex++] = s0 * (1 - frac) + s1 * frac;
      if (this.writeIndex >= this.frameSamples) this.emitFrame();
      this.srcCursor += ratio;
    }

    let lastSample = 0;
    for (let c = 0; c < chCount; c++) lastSample += input[c][len - 1];
    this.prevSample = lastSample / chCount;
    this.srcCursor -= len;
    return true;
  }
}

registerProcessor('live-pcm-processor', LivePcmWorkletProcessor);
