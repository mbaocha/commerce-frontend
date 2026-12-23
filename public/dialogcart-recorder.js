// AudioWorklet. Never forward incoming speech to the output.
class Recorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // 30 s at 16 kHz unless the caller asks for more.
    this.samples = new Float32Array(options?.processorOptions?.max ?? 480000);
    this.size = 0;
    this.waiting = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'stop' && this.samples) {
        const copy = this.samples.slice(0, this.size);
        this.port.postMessage(copy, [copy.buffer]);
      }
      this.clear();
    };
  }

  clear() {
    this.samples?.fill(0);
    this.samples = null;
  }

  process(inputs) {
    if (!this.samples) {
      return false;
    }
    const frame = inputs[0]?.[0];
    // Chromium may schedule an empty quantum before the input graph connects.
    if (!frame && this.size === 0 && ++this.waiting <= 125) {
      return true;
    }
    if (!frame || inputs[0].length !== 1 || this.size + frame.length > this.samples.length) {
      this.clear();
      this.port.postMessage(null);
      return false;
    }
    this.samples.set(frame, this.size);
    this.size += frame.length;
    return true;
  }
}
registerProcessor('dialogcart-recorder', Recorder);
