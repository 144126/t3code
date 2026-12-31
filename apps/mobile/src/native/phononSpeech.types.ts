import type { createEnvironmentReadAloud } from "@t3tools/client-runtime/read-aloud";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

/** Phonon on the phone itself, started and played like speech an environment makes. */
export interface PhononSpeech {
  readonly voices: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The voice `settings` picks, or the best one when it names none the phone has. */
  readonly voice: (settings: ReadAloudSettings) => string;
  /** The sentences of `text`, worded the way the voice says them right. */
  readonly lines: (text: string) => ReadonlyArray<string>;
  readonly prepare: (settings: ReadAloudSettings) => void;
  readonly start: ReturnType<typeof createEnvironmentReadAloud>["start"];
}
