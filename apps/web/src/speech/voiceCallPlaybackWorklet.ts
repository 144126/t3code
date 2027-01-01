import { WsolaTimeStretcher } from "@t3tools/shared/liveCall";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/** 30 seconds of native-rate mono ring storage, plus unbounded overflow chunks so fast TTS never laps. */
const RING_SECONDS = 30;
const FADE_SECONDS = 0.02;
const REWIND_SECONDS = 0.25;
/** Brief 30 ms startup reserve absorbs WebSocket jitter without adding noticeable lag. */
const STARTUP_RESERVE_SECONDS = 0.03;

type PlaybackCommand =
  | { readonly kind: "pcm"; readonly buffer: ArrayBuffer; readonly sampleRate: number }
  | { readonly kind: "end" }
  | { readonly kind: "speed"; readonly value: number }
  | { readonly kind: "pause" }
  | { readonly kind: "resume" }
  | { readonly kind: "clear" }
  | { readonly kind: "stop" };

class VoiceCallPlaybackProcessor extends AudioWorkletProcessor {
  private readonly capacity = Math.max(48_000, Math.round(sampleRate * RING_SECONDS));
  private readonly ring = new Float32Array(this.capacity);
  private readonly fadeStep = 1 / Math.max(1, Math.round(sampleRate * FADE_SECONDS));
  private readonly rewindSamples = Math.round(sampleRate * REWIND_SECONDS);
  private readonly startupReserve = Math.round(sampleRate * STARTUP_RESERVE_SECONDS);
  private readonly levelInterval = Math.max(1, Math.round(sampleRate / 20));

  /** Monotonic sample indices into the circular ring (prevents full/empty ambiguity). */
  private writeIndex = 0;
  private readIndex = 0;
  private floorIndex = 0;
  private readonly overflow: Float32Array[] = [];
  private overflowOffset = 0;

  private stretcher: WsolaTimeStretcher | null = null;
  private stretcherRate = 0;
  private resamplePrev = 0;
  private resampleFrac = 0;
  private resampleHasPrev = false;

  private speed = 1;
  private gain = 1;
  private pausing = false;
  private paused = false;
  private clearing = false;
  private primed = false;
  private active = true;
  private reportedSpeaking = false;

  private levelEnergy = 0;
  private levelSamples = 0;
  private level = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<PlaybackCommand>) => {
      switch (data.kind) {
        case "pcm":
          this.handlePcm(data.buffer, data.sampleRate);
          return;
        case "end":
          this.flushStretcher();
          return;
        case "speed":
          this.speed = Math.min(1.5, Math.max(0.7, data.value));
          return;
        case "pause":
          if (!this.paused && !this.clearing) {
            this.pausing = true;
          }
          return;
        case "resume":
          if (this.paused || this.pausing) {
            this.paused = false;
            this.pausing = false;
          }
          return;
        case "clear":
          if (this.gain > 0.001 && !this.paused && this.bufferedSamples() > 0) {
            this.clearing = true;
            this.pausing = false;
          } else {
            this.resetAudio();
          }
          return;
        case "stop":
          this.active = false;
          this.resetAudio();
          return;
      }
    };
  }

  private bufferedSamples(): number {
    return this.writeIndex - this.readIndex;
  }

  private freeRingSpace(): number {
    // Keep up to `rewindSamples` behind `readIndex` untouched for barge-in resume.
    const protectedStart = Math.max(this.floorIndex, this.readIndex - this.rewindSamples);
    return Math.max(0, this.capacity - (this.writeIndex - protectedStart));
  }

  private enqueueNative(samples: Float32Array): void {
    if (samples.length === 0) return;
    if (this.overflow.length > 0) {
      this.overflow.push(samples);
      return;
    }
    const space = this.freeRingSpace();
    const fit = Math.min(space, samples.length);
    for (let i = 0; i < fit; i += 1) {
      this.ring[this.writeIndex % this.capacity] = samples[i]!;
      this.writeIndex += 1;
    }
    if (fit < samples.length) {
      this.overflow.push(samples.subarray(fit));
    }
  }

  private drainOverflow(): void {
    while (this.overflow.length > 0) {
      const space = this.freeRingSpace();
      if (space <= 0) return;
      const head = this.overflow[0]!;
      const available = head.length - this.overflowOffset;
      const take = Math.min(space, available);
      for (let i = 0; i < take; i += 1) {
        this.ring[this.writeIndex % this.capacity] = head[this.overflowOffset + i]!;
        this.writeIndex += 1;
      }
      this.overflowOffset += take;
      if (this.overflowOffset >= head.length) {
        this.overflow.shift();
        this.overflowOffset = 0;
      }
    }
  }

  private resampleToNative(input: Float32Array, inRate: number): Float32Array {
    if (input.length === 0) return input;
    if (inRate === sampleRate) return input;
    const step = inRate / sampleRate;
    const outCapacity = Math.ceil((input.length + 2) / step);
    const out = new Float32Array(outCapacity);
    let written = 0;
    let pos = this.resampleFrac;
    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 =
        idx === 0 && this.resampleHasPrev ? this.resamplePrev : input[Math.max(0, idx - 1)]!;
      const s1 = input[idx]!;
      out[written++] = idx === 0 && !this.resampleHasPrev ? s1 : s0 + (s1 - s0) * frac;
      pos += step;
    }
    this.resampleFrac = pos - input.length;
    this.resamplePrev = input[input.length - 1]!;
    this.resampleHasPrev = true;
    return out.subarray(0, written);
  }

  private handlePcm(buffer: ArrayBuffer, inRate: number): void {
    if (this.clearing) return;
    const view = new DataView(buffer);
    const count = Math.floor(buffer.byteLength / 2);
    if (count === 0) return;
    const floatIn = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      floatIn[i] = view.getInt16(i * 2, true) / 32768;
    }
    if (!this.stretcher || this.stretcherRate !== inRate) {
      this.stretcher = new WsolaTimeStretcher(inRate);
      this.stretcherRate = inRate;
      this.resampleFrac = 0;
      this.resampleHasPrev = false;
    }
    const stretched = this.stretcher.process(floatIn, this.speed);
    if (stretched.length > 0) {
      this.enqueueNative(this.resampleToNative(stretched, inRate));
    }
  }

  private flushStretcher(): void {
    if (!this.stretcher || this.clearing) return;
    const tail = this.stretcher.flush();
    if (tail.length > 0) {
      this.enqueueNative(this.resampleToNative(tail, this.stretcherRate));
    }
    this.resampleFrac = 0;
    this.resampleHasPrev = false;
  }

  private resetAudio(): void {
    this.writeIndex = 0;
    this.readIndex = 0;
    this.floorIndex = 0;
    this.overflow.length = 0;
    this.overflowOffset = 0;
    this.stretcher?.reset();
    this.resampleFrac = 0;
    this.resampleHasPrev = false;
    this.gain = 1;
    this.pausing = false;
    this.paused = false;
    this.clearing = false;
    this.primed = false;
    this.level = 0;
    this.levelEnergy = 0;
    this.levelSamples = 0;
    this.emitSpeaking(false);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.port.postMessage({ kind: "level", value: 0 });
  }

  private emitSpeaking(speaking: boolean): void {
    if (this.reportedSpeaking === speaking) return;
    this.reportedSpeaking = speaking;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.port.postMessage({ kind: "speaking", value: speaking });
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (!this.active) return false;
    const outChannels = outputs[0];
    const out = outChannels?.[0];
    if (!out) return true;
    const frames = out.length;

    this.drainOverflow();

    if (this.paused) {
      out.fill(0);
      for (let ch = 1; ch < outChannels.length; ch += 1) outChannels[ch]!.fill(0);
      this.emitSpeaking(false);
      return true;
    }

    const available = this.bufferedSamples();
    if (!this.primed) {
      if (available < this.startupReserve && this.overflow.length === 0) {
        if (available === 0) {
          out.fill(0);
          for (let ch = 1; ch < outChannels.length; ch += 1) outChannels[ch]!.fill(0);
          this.emitSpeaking(false);
          return true;
        }
      }
      this.primed = true;
    }

    if (available === 0) {
      out.fill(0);
      for (let ch = 1; ch < outChannels.length; ch += 1) outChannels[ch]!.fill(0);
      this.primed = false;
      if (this.clearing) {
        this.resetAudio();
      } else {
        this.emitSpeaking(false);
        if (this.level > 0.005) {
          this.level = 0;
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.port.postMessage({ kind: "level", value: 0 });
        }
      }
      return true;
    }

    this.emitSpeaking(!this.clearing);

    let finishedPause = false;
    let finishedClear = false;
    for (let i = 0; i < frames; i += 1) {
      if (this.readIndex >= this.writeIndex) {
        out[i] = 0;
        continue;
      }
      if (this.clearing || this.pausing) {
        this.gain = Math.max(0, this.gain - this.fadeStep);
        if (this.gain === 0) {
          out[i] = 0;
          if (this.clearing) {
            finishedClear = true;
            for (let j = i + 1; j < frames; j += 1) out[j] = 0;
            break;
          }
          if (this.pausing) {
            finishedPause = true;
            for (let j = i + 1; j < frames; j += 1) out[j] = 0;
            break;
          }
        }
      } else if (this.gain < 1) {
        this.gain = Math.min(1, this.gain + this.fadeStep);
      }
      const sample = this.ring[this.readIndex % this.capacity]! * this.gain;
      this.readIndex += 1;
      out[i] = sample;
      this.levelEnergy += sample * sample;
      this.levelSamples += 1;
      if (this.levelSamples >= this.levelInterval) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 7);
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage({ kind: "level", value: this.level });
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }

    for (let ch = 1; ch < outChannels.length; ch += 1) {
      outChannels[ch]!.set(out);
    }

    if (finishedClear) {
      this.resetAudio();
    } else if (finishedPause) {
      this.pausing = false;
      this.paused = true;
      // Rewind slightly so resuming after a false barge-in picks up the phrase cleanly.
      const minRead = Math.max(this.floorIndex, this.writeIndex - this.capacity + 1);
      this.readIndex = Math.max(minRead, this.readIndex - this.rewindSamples);
      this.emitSpeaking(false);
    }

    return true;
  }
}

registerProcessor("t3-voice-call-playback", VoiceCallPlaybackProcessor);
