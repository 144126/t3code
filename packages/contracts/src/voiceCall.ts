import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SPEECH_SYNTHESIS_MAX_TEXT } from "./readAloud.ts";
import { SpeechTranscriptionOptions } from "./speech.ts";

export const VOICE_CALL_PATH = "/ws/voice/call";
export const VOICE_CALL_INPUT_SAMPLE_RATE = 16_000;
/** 32 ms at 16 kHz — matches Silero VAD v5's native 512-sample window. */
export const VOICE_CALL_FRAME_SAMPLES = 512;
export const VOICE_CALL_FRAME_BYTES = VOICE_CALL_FRAME_SAMPLES * Int16Array.BYTES_PER_ELEMENT;
export const VOICE_CALL_MAX_CHUNK_BYTES = VOICE_CALL_INPUT_SAMPLE_RATE * 4;
export const VOICE_CALL_MAX_COMMAND_BYTES = 350_000;

export const VoiceCallTtsSettings = Schema.Struct({
  model: Schema.String.check(Schema.isMaxLength(160)),
  voice: Schema.String.check(Schema.isMaxLength(160)),
  speed: Schema.Number.check(Schema.isBetween({ minimum: 0.7, maximum: 1.5 })),
  language: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
});
export type VoiceCallTtsSettings = typeof VoiceCallTtsSettings.Type;

export const VoiceCallClientCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("start"),
    options: SpeechTranscriptionOptions,
    tts: VoiceCallTtsSettings,
    muted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  }),
  Schema.Struct({
    type: Schema.Literal("speak"),
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SPEECH_SYNTHESIS_MAX_TEXT)),
    model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    voice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    language: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("cancel_tts") }),
  Schema.Struct({
    type: Schema.Literal("tts_settings"),
    tts: VoiceCallTtsSettings,
  }),
  Schema.Struct({
    type: Schema.Literal("playback_state"),
    speaking: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("mute"),
    muted: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("force_end_turn") }),
  Schema.Struct({ type: Schema.Literal("stop") }),
]);
export type VoiceCallClientCommand = typeof VoiceCallClientCommand.Type;

export const VoiceCallServerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    smartTurn: Schema.Boolean,
    vadEngine: Schema.Literals(["silero", "energy"]),
    ttsSampleRate: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("vad"),
    speaking: Schema.Boolean,
    bargeIn: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("barge_in_resume") }),
  Schema.Struct({ type: Schema.Literal("barge_in_commit") }),
  Schema.Struct({ type: Schema.Literal("transcribing") }),
  Schema.Struct({
    type: Schema.Literal("transcript"),
    text: Schema.String,
    interrupted: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("tts_start"),
    id: Schema.String,
    sampleRate: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("tts_end"),
    id: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("tts_error"),
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    message: Schema.String,
  }),
]);
export type VoiceCallServerEvent = typeof VoiceCallServerEvent.Type;
