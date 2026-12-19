import type { EnvironmentSpeechModel } from "@t3tools/contracts";
import catalog from "./catalog.json" with { type: "json" };
import { COHERE_SPEECH_MODEL_ID } from "./CohereSpeech.ts";

export type SpeechModel = {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly description: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly languages: readonly string[];
  readonly accuracy: number;
  readonly speed: number;
  readonly benchmark: NonNullable<EnvironmentSpeechModel["benchmark"]>;
  readonly recommended: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsLanguageDetection: boolean;
  readonly supportsTranslation: boolean;
};

// Local LiteRT-LM model run by CohereSpeech; its files live outside T3 Code's download store.
export const COHERE_SPEECH_MODEL: SpeechModel = {
  id: COHERE_SPEECH_MODEL_ID,
  revision: "local",
  name: "Cohere Transcribe 2 Nano",
  description: "Local Cohere Transcribe 2 Nano LiteRT-LM speech model",
  filename: COHERE_SPEECH_MODEL_ID,
  size: 0,
  sha256: "",
  languages: ["en"],
  accuracy: 0,
  speed: 0,
  benchmark: { accuracy: {}, secondsPer30s: { accelerated: null } },
  recommended: true,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
};

// Scores remain required by the wire schema but are not displayed.
export const SPEECH_MODELS: readonly SpeechModel[] = [
  ...catalog.models.map((model) => ({ ...model, accuracy: 0, speed: 0 })),
  COHERE_SPEECH_MODEL,
];

export const DEFAULT_SPEECH_MODEL_ID = COHERE_SPEECH_MODEL_ID;
export const getSpeechModel = (modelId: string): SpeechModel | undefined =>
  SPEECH_MODELS.find((model) => model.id === modelId);

export { effectiveSpeechLanguage } from "@t3tools/shared/speech";
