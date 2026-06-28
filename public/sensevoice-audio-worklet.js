class SenseVoiceAudioWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = options?.processorOptions || {};
    this.targetSampleRate = processorOptions.targetSampleRate || 16000;
    this.frameSamples = processorOptions.frameSamples || 800;
    this.pendingInput = new Float32Array(0);
    this.pendingOutput = new Float32Array(0);
    this.sourceOffset = 0;
    this.enabled = processorOptions.startEnabled !== false;

    this.port.onmessage = (event) => {
      if (event.data?.type === 'flush') {
        this.flushPendingOutput();
        return;
      }

      if (event.data?.type === 'set-enabled') {
        this.enabled = Boolean(event.data.enabled);
        if (!this.enabled) {
          this.flushPendingOutput();
          this.pendingInput = new Float32Array(0);
          this.pendingOutput = new Float32Array(0);
          this.sourceOffset = 0;
        }
      }
    };
  }

  mixToMono(channels) {
    const first = channels?.[0];
    if (!first) return null;
    if (channels.length === 1) return first;

    const mono = new Float32Array(first.length);
    for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
      const channel = channels[channelIndex];
      for (let i = 0; i < mono.length; i += 1) {
        mono[i] += channel[i] / channels.length;
      }
    }
    return mono;
  }

  resampleToTarget(input) {
    const ratio = sampleRate / this.targetSampleRate;
    const output = [];
    let pos = this.sourceOffset;

    while (pos + 1 < input.length) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      output.push(input[i0] * (1 - frac) + input[i0 + 1] * frac);
      pos += ratio;
    }

    const consumed = Math.max(0, Math.floor(pos));
    this.sourceOffset = pos - consumed;
    this.pendingInput = input.slice(consumed);

    return Float32Array.from(output);
  }

  emitFrames(samples) {
    if (samples.length === 0) return;

    const merged = new Float32Array(this.pendingOutput.length + samples.length);
    merged.set(this.pendingOutput, 0);
    merged.set(samples, this.pendingOutput.length);

    let offset = 0;
    while (merged.length - offset >= this.frameSamples) {
      const frame = merged.slice(offset, offset + this.frameSamples);
      this.port.postMessage(
        {
          type: 'audio-frame',
          samples: frame.buffer,
        },
        [frame.buffer],
      );
      offset += this.frameSamples;
    }

    this.pendingOutput = merged.slice(offset);
  }

  flushPendingOutput() {
    if (this.pendingOutput.length === 0) return;

    const frame = new Float32Array(this.frameSamples);
    frame.set(this.pendingOutput);
    this.pendingOutput = new Float32Array(0);
    this.port.postMessage(
      {
        type: 'audio-frame',
        samples: frame.buffer,
      },
      [frame.buffer],
    );
  }

  process(inputs, outputs) {
    const channels = inputs[0];
    const output = outputs[0]?.[0];

    if (output) {
      output.fill(0);
    }

    const mono = this.mixToMono(channels);
    if (!this.enabled || !mono || mono.length === 0) {
      return true;
    }

    const input = new Float32Array(this.pendingInput.length + mono.length);
    input.set(this.pendingInput, 0);
    input.set(mono, this.pendingInput.length);

    this.emitFrames(this.resampleToTarget(input));
    return true;
  }
}

registerProcessor('sensevoice-audio-worklet', SenseVoiceAudioWorklet);
