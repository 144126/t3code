import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { PhononSpeech } from "./phononSpeech.types";

/** Only Android builds bundle the voice. */
export const phononSpeech: PhononSpeech | null = null;

export const usesPhononOnPhone = (_settings: ReadAloudSettings) => false;
