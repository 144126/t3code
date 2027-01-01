import {
  VOICE_CALL_FRAME_SAMPLES,
  VOICE_CALL_INPUT_SAMPLE_RATE,
} from "@t3tools/contracts/voiceCall";
import { isBackchannel, isEchoOfSpoken } from "@t3tools/shared/liveCall";
import { quietestCut } from "./PeelSpeech.ts";

/** 1 second of pre-roll kept before speech starts so the very first syllable is never clipped. */
const LEAD_IN_SAMPLES = VOICE_CALL_INPUT_SAMPLE_RATE;
const VOICE_THRESHOLD = 0.5;
const BARGE_IN_VOICE_THRESHOLD = 0.68;

/** 3 frames (~96 ms) starts a normal turn; 7 frames (~224 ms) triggers barge-in over AI speech. */
const START_FRAMES = 3;
const BARGE_IN_FRAMES = 7;

/** 4 frames (~128 ms) of quiet triggers parallel Smart Turn + STT check. */
const PAUSE_CHECK_FRAMES = 4;
/** Without Smart Turn, wait ~704 ms of silence before ending a turn. */
const FALLBACK_END_FRAMES = 22;
/** Even if Smart Turn hears an unfinished thought, give up after ~2.0 s of silence. */
const GIVE_UP_FRAMES = 62;
/** Continuous barge-in past ~1.5 s is definitely a real interruption, regardless of words. */
const BARGE_IN_FORCE_COMMIT_FRAMES = 47;

/** Smart Turn scores the last 8 seconds. */
const SMART_TURN_SAMPLES = 8 * VOICE_CALL_INPUT_SAMPLE_RATE;
/** Settle completed audio on pauses once we hold ≥ 8 s so long monologues stay fast. */
const SETTLE_SAMPLES = 8 * VOICE_CALL_INPUT_SAMPLE_RATE;
/** Hard cap matching Peel Listen 1's 25 s safe piece length. */
const MAX_PIECE_SAMPLES = 25 * VOICE_CALL_INPUT_SAMPLE_RATE;

function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

interface PendingPause {
  readonly sampleLength: number;
  readonly cutsSnapshot: number;
  text: string | null;
  ended: boolean | null;
}

export interface VoiceCallTurnHooks {
  readonly hasSmartTurn: boolean;
  readonly transcribe: (pcm16Bytes: Uint8Array) => Promise<string>;
  readonly isTurnFinished: (pcm16TailBytes: Uint8Array) => Promise<number>;
  readonly getRecentSpokenText: () => string;
  readonly onSpeechStart: (bargeIn: boolean) => void;
  readonly onBargeInCommit: () => void;
  readonly onBargeInResume: () => void;
  readonly onTranscribing: () => void;
  readonly onTurn: (text: string, interrupted: boolean) => void;
  readonly onError: (message: string) => void;
}

/**
 * Full-duplex turn-taking state machine for desktop voice calls.
 * Receives 32 ms (512-sample) 16 kHz frames + Silero VAD probabilities, runs Smart Turn and
 * transcription in parallel on natural pauses, handles pause-and-confirm barge-in with
 * backchannel/self-echo recovery, and seamlessly chunks unlimited-length monologues.
 */
export class VoiceCallTurnTracker {
  private audio = new Float32Array(MAX_PIECE_SAMPLES * 2);
  private size = 0;
  private readonly recent = new Float32Array(SMART_TURN_SAMPLES);
  private turnSamples = 0;
  private readonly settledTexts: string[] = [];
  private voicedFrames = 0;
  private silentFrames = 0;
  private speechFrames = 0;
  private cuts = 0;
  private talking = false;
  private bargeInPending = false;
  private bargeInCommitted = false;
  private muted = false;
  private pause: PendingPause | null = null;
  private closed = false;
  private transcribeChain: Promise<void> = Promise.resolve();
  private judgeChain: Promise<void> = Promise.resolve();

  private readonly hooks: VoiceCallTurnHooks;

  constructor(hooks: VoiceCallTurnHooks) {
    this.hooks = hooks;
  }

  get isTalking(): boolean {
    return this.talking;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      if (this.bargeInPending && !this.bargeInCommitted) {
        this.hooks.onBargeInResume();
      }
      this.resetTurnState();
    }
  }

  dispose(): void {
    this.closed = true;
    this.resetTurnState();
  }

  private resetTurnState(): void {
    this.size = 0;
    this.turnSamples = 0;
    this.settledTexts.length = 0;
    this.voicedFrames = 0;
    this.silentFrames = 0;
    this.speechFrames = 0;
    this.pause = null;
    this.talking = false;
    this.bargeInPending = false;
    this.bargeInCommitted = false;
  }

  /** Feeds one 512-sample 16 kHz mono frame with its VAD speech probability [0, 1]. */
  pushFrame(samples: Float32Array, voiceProb: number, assistantSpeaking: boolean): void {
    if (this.closed || this.muted) return;
    this.append(samples);

    if (!this.talking) {
      this.drop(this.size - LEAD_IN_SAMPLES);
      const threshold = assistantSpeaking ? BARGE_IN_VOICE_THRESHOLD : VOICE_THRESHOLD;
      const needed = assistantSpeaking ? BARGE_IN_FRAMES : START_FRAMES;
      this.voicedFrames =
        voiceProb >= threshold ? this.voicedFrames + 1 : Math.max(0, this.voicedFrames - 1);
      if (this.voicedFrames < needed) return;

      this.talking = true;
      this.silentFrames = 0;
      this.speechFrames = this.voicedFrames;
      this.turnSamples = this.size;
      this.bargeInPending = assistantSpeaking;
      this.bargeInCommitted = false;
      this.hooks.onSpeechStart(assistantSpeaking);
      return;
    }

    if (voiceProb >= VOICE_THRESHOLD) {
      this.speechFrames += 1;
      this.silentFrames = 0;
      this.pause = null;
      if (
        this.bargeInPending &&
        !this.bargeInCommitted &&
        this.speechFrames >= BARGE_IN_FORCE_COMMIT_FRAMES
      ) {
        this.bargeInCommitted = true;
        this.hooks.onBargeInCommit();
      }
    } else {
      this.silentFrames += 1;
      if (this.silentFrames >= PAUSE_CHECK_FRAMES) {
        this.speechFrames = 0;
      }
    }

    if (this.silentFrames >= PAUSE_CHECK_FRAMES && this.pause === null) {
      this.checkPause();
    }

    this.maybeFinish();

    if (this.size > MAX_PIECE_SAMPLES) {
      this.cutLongSpeech();
    }
  }

  /** Immediately ends the active utterance if the user triggers push-to-send. */
  forceEndTurn(): void {
    if (this.closed || !this.talking) return;
    if (this.pause === null) {
      this.checkPause(true);
    } else {
      this.pause.ended = true;
      this.maybeFinish();
    }
  }

  private append(samples: Float32Array): void {
    if (this.size + samples.length > this.audio.length) {
      let next = this.audio.length;
      while (next < this.size + samples.length) next *= 2;
      const grown = new Float32Array(next);
      grown.set(this.audio.subarray(0, this.size), 0);
      this.audio = grown;
    }
    this.audio.set(samples, this.size);
    this.size += samples.length;

    if (samples.length >= SMART_TURN_SAMPLES) {
      this.recent.set(samples.subarray(samples.length - SMART_TURN_SAMPLES), 0);
    } else {
      this.recent.copyWithin(0, samples.length);
      this.recent.set(samples, SMART_TURN_SAMPLES - samples.length);
    }
    this.turnSamples += samples.length;
  }

  private drop(count: number): void {
    if (count <= 0) return;
    if (count >= this.size) {
      this.size = 0;
      return;
    }
    this.audio.copyWithin(0, count, this.size);
    this.size -= count;
  }

  private checkPause(forceEnd = false): void {
    const current: PendingPause = {
      sampleLength: this.size,
      cutsSnapshot: this.cuts,
      text: null,
      ended: forceEnd ? true : this.hooks.hasSmartTurn ? null : false,
    };
    this.pause = current;

    const wordsAudio = this.audio.slice(0, this.size);
    const tailLen = Math.min(SMART_TURN_SAMPLES, this.turnSamples);
    const tailAudio = this.recent.slice(SMART_TURN_SAMPLES - tailLen);

    if (!forceEnd && this.hooks.hasSmartTurn) {
      const tailBytes = float32ToPcm16Bytes(tailAudio);
      this.judgeChain = this.judgeChain
        .then(async () => {
          if (this.closed || this.pause !== current) return;
          const prob = await this.hooks.isTurnFinished(tailBytes);
          if (this.closed || this.pause !== current) return;
          current.ended = prob > 0.5;
          if (current.ended && current.text === null) {
            this.hooks.onTranscribing();
          }
          this.maybeFinish();
        })
        .catch(() => {
          if (this.closed || this.pause !== current) return;
          current.ended = true;
          this.maybeFinish();
        });
    }

    const wordsBytes = float32ToPcm16Bytes(wordsAudio);
    this.transcribeChain = this.transcribeChain
      .then(async () => {
        if (this.closed) return;
        // User kept speaking and clip is still short: skip stale decode and decode with the rest.
        if (this.pause !== current && wordsAudio.length < SETTLE_SAMPLES) return;
        const text = (await this.hooks.transcribe(wordsBytes)).trim();
        if (this.closed) return;
        if (wordsAudio.length >= SETTLE_SAMPLES && current.cutsSnapshot === this.cuts) {
          if (text) this.settledTexts.push(text);
          this.drop(wordsAudio.length);
          this.cuts += 1;
          current.text = "";
          if (this.pause !== current) this.pause = null;
        } else {
          current.text = text;
        }
        this.maybeFinish();
      })
      .catch((error: unknown) => {
        if (this.closed) return;
        const message = error instanceof Error ? error.message : "Voice transcription failed.";
        if (this.pause === current) {
          if (this.bargeInPending && !this.bargeInCommitted) {
            this.hooks.onBargeInResume();
          }
          this.resetTurnState();
        }
        this.hooks.onError(message);
      });
  }

  private cutLongSpeech(): void {
    const cutLength = quietestCut(this.audio, this.size);
    const pieceBytes = float32ToPcm16Bytes(this.audio.slice(0, cutLength));
    this.drop(cutLength);
    this.cuts += 1;
    this.pause = null;
    this.transcribeChain = this.transcribeChain
      .then(async () => {
        if (this.closed) return;
        const text = (await this.hooks.transcribe(pieceBytes)).trim();
        if (!this.closed && text) this.settledTexts.push(text);
      })
      .catch((error: unknown) => {
        if (this.closed) return;
        this.hooks.onError(error instanceof Error ? error.message : "Voice transcription failed.");
      });
  }

  private maybeFinish(): void {
    const current = this.pause;
    if (!current || !this.talking) return;
    const silenceLimit = this.hooks.hasSmartTurn ? GIVE_UP_FRAMES : FALLBACK_END_FRAMES;
    const readyToEnd = current.ended === true || this.silentFrames >= silenceLimit;
    if (!readyToEnd) return;
    if (current.text === null) {
      this.hooks.onTranscribing();
      return;
    }

    const parts = [...this.settledTexts];
    if (current.text) parts.push(current.text);
    const finalText = parts.join(" ").trim();
    const wasBargeIn = this.bargeInPending;
    const alreadyCommitted = this.bargeInCommitted;

    if (current.cutsSnapshot === this.cuts) {
      this.drop(current.sampleLength);
    }
    this.settledTexts.length = 0;
    this.pause = null;
    this.talking = false;
    this.voicedFrames = 0;
    this.silentFrames = 0;
    this.speechFrames = 0;
    this.turnSamples = 0;
    this.bargeInPending = false;
    this.bargeInCommitted = false;

    if (wasBargeIn) {
      const falseInterruption =
        !alreadyCommitted &&
        (!finalText ||
          isBackchannel(finalText) ||
          isEchoOfSpoken(finalText, this.hooks.getRecentSpokenText()));
      if (falseInterruption) {
        this.hooks.onBargeInResume();
        return;
      }
      if (!alreadyCommitted) {
        this.hooks.onBargeInCommit();
      }
      if (finalText) {
        this.hooks.onTurn(finalText, true);
      }
      return;
    }

    if (finalText) {
      this.hooks.onTurn(finalText, false);
    }
  }
}

export const VOICE_CALL_FRAME_SAMPLES_COUNT = VOICE_CALL_FRAME_SAMPLES;
