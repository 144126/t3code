import { PcmResampler } from "./pcmResampler";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/** 32 ms at 16 kHz — matches Silero VAD v5's native 512-sample frame. */
const FRAME_SAMPLES = 512;

class VoiceCallCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate);
  private frame = new Int16Array(FRAME_SAMPLES);
  private frameLength = 0;
  private monoScratch = new Float32Array(128);
  private active = true;
  private muted = false;
  private levelSamples = 0;
  private levelEnergy = 0;
  private level = 0;
  private readonly levelInterval = Math.max(1, Math.round(sampleRate / 20));

  private readonly emitResampled = (pcm: Float32Array, count: number) => {
    let offset = 0;
    while (offset < count) {
      const space = FRAME_SAMPLES - this.frameLength;
      const take = Math.min(space, count - offset);
      for (let i = 0; i < take; i += 1) {
        const sample = pcm[offset + i]!;
        const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
        this.frame[this.frameLength + i] =
          clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      }
      this.frameLength += take;
      offset += take;
      if (this.frameLength === FRAME_SAMPLES) {
        const out = this.frame;
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.frameLength = 0;
        this.port.postMessage({ kind: "frame", buffer: out.buffer }, [out.buffer]);
      }
    }
  };

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<{ kind: string; value?: boolean }>) => {
      if (data.kind === "mute") {
        this.muted = data.value === true;
        if (this.muted) {
          this.frameLength = 0;
          this.level = 0;
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.port.postMessage({ kind: "level", value: 0 });
        }
      } else if (data.kind === "stop") {
        this.active = false;
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.active) return false;
    if (this.muted) return true;
    const channels = inputs[0];
    const first = channels?.[0];
    if (!first) return true;
    const frames = first.length;
    let mono: Float32Array;
    if (channels.length === 1) {
      mono = first;
    } else {
      if (this.monoScratch.length < frames) this.monoScratch = new Float32Array(frames);
      mono = this.monoScratch.subarray(0, frames);
      mono.fill(0);
      const scale = 1 / channels.length;
      for (let ch = 0; ch < channels.length; ch += 1) {
        const channel = channels[ch]!;
        for (let i = 0; i < frames; i += 1) mono[i]! += channel[i]! * scale;
      }
    }

    for (let i = 0; i < frames; i += 1) {
      const sample = mono[i]!;
      this.levelEnergy += sample * sample;
      this.levelSamples += 1;
      if (this.levelSamples >= this.levelInterval) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4.5);
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage({ kind: "level", value: this.level });
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }

    this.resampler.pushInto(mono, this.emitResampled);
    return true;
  }
}

registerProcessor("t3-voice-call-capture", VoiceCallCaptureProcessor);
