import { requireOptionalNativeModule } from "expo";
import type { RecorderState, RecordingStatus } from "expo-audio";
import { msg, type Msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { Platform } from "react-native";
import type { NativeVoiceRecorder } from "../features/voice-input/lazyVoiceRecorder";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";

type PeelModule = {
  transcribe(id: number, uri: string): Promise<string>;
  startLive(id: number, uri: string): Promise<string>;
  cancel(id: number): Promise<void>;
  readonly LiveVoiceRecorder?: new () => NativeVoiceRecorder<RecordingStatus, RecorderState>;
};

const native = requireOptionalNativeModule<PeelModule>("T3VoiceTranscription");

const nativeErrorMessages: Readonly<Record<string, string | Msg>> = {
  "no-speech": msg("No speech was detected. Speak again and retry dictation."),
  busy: msg("On-device speech is busy. Wait for it to finish, then retry dictation."),
  "audio-overflow": msg(
    "The speech engine could not process the complete recording. No text was added. Retry dictation.",
  ),
  "incomplete-audio": msg(
    "Speech recognition could not process the complete recording. No text was added. Retry dictation.",
  ),
};

let nextOperationId = 0;

export function createLiveVoiceRecorder() {
  return Number(Platform.Version) >= 31 && native?.LiveVoiceRecorder
    ? new native.LiveVoiceRecorder()
    : null;
}

/** Peel Listen 1 ships inside the app, so there is no language or download to prepare. */
export async function getLocalVoiceTranscriber(): Promise<VoiceTranscriber | null> {
  if (!native) return null;
  const module = native;
  return {
    prepare: async () => ({
      locale: "en-US",
      ...(module.LiveVoiceRecorder
        ? {
            start: (uri: string, { signal }: { signal: AbortSignal }) =>
              runOperation(module, signal, (id) => module.startLive(id, uri)),
          }
        : {}),
      transcribe: (uri, { signal }) =>
        runOperation(module, signal, (id) => module.transcribe(id, uri)),
    }),
  };
}

async function runOperation<T>(
  module: PeelModule,
  signal: AbortSignal,
  operation: (id: number) => Promise<T>,
): Promise<T> {
  throwIfVoiceTranscriptionAborted(signal);
  const id = ++nextOperationId;
  let cancellation: Promise<void> | undefined;
  const abort = () => {
    cancellation = module.cancel(id).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await operation(id);
    throwIfVoiceTranscriptionAborted(signal);
    return result;
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(
        (typeof code === "string" ? nativeErrorMessages[code] : undefined) ??
          msg("Voice transcription failed."),
      ),
      cause: error,
    });
  } finally {
    signal.removeEventListener("abort", abort);
    await cancellation;
  }
}
