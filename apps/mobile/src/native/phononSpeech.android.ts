import { createTimedWords, estimateWordTimings } from "@t3tools/client-runtime/read-aloud";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import {
  cleanPhononText,
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudLevel,
} from "@t3tools/shared/read-aloud";
import { requireOptionalNativeModule } from "expo";
import type { PhononSpeech } from "./phononSpeech.types";

type PhononModule = {
  readonly available: boolean;
  prepare(voice: string): void;
  /** Starts speaking `lines` into the audio at the returned address. */
  start(id: string, lines: ReadonlyArray<string>, voice: string): Promise<string>;
  /** Waits for a line after the first `lines`: when each ends, and how loud each 50 ms is. */
  progress(
    id: string,
    lines: number,
    levels: number,
  ): Promise<{
    readonly ends: ReadonlyArray<number>;
    readonly levels: ReadonlyArray<number>;
    readonly done: boolean;
  }>;
  stop(id: string): void;
};

const native = requireOptionalNativeModule<PhononModule>("T3Phonon");

/**
 * Best first. Harper, Hadley and Tilly scored about level, the highest of Phonon's 30 English
 * voices, for naturalness on coding replies (UTMOS, December 2026). Harper is the owner's pick.
 */
const VOICES = ["Harper", "Hadley", "Tilly", "Imogen", "Juniper", "Easton", "Sterling", "Reuben"];
const LEVEL_SECONDS = READ_ALOUD_LEVEL_INTERVAL_MS / 1000;
/** Quieter than this is the pause around a sentence, not its words. */
const SILENCE = 0.05;

/**
 * The sentences of `text` from `from` on, and where each starts in it. Each is spoken on its own,
 * as Phonon does with long text, so its words can be timed. Hermes has no `Intl.Segmenter`.
 */
export function phononLines(text: string, from = 0) {
  const lines: Array<{ readonly start: number; readonly text: string }> = [];
  const sentences =
    /[^\s](?:[^\n]*?)(?:[.!?…]+["'”’)\]]*(?=\s+[^\s\p{Ll}])|[。！？]["'”’）」』]*|(?=\s*(?:\n|$)))/gu;
  for (const match of text.slice(from).matchAll(sentences)) {
    const start = from + match.index;
    const last = lines.at(-1);
    // "Dr." or "1." alone would be read with a sentence's pause after it.
    if (last && last.text.length < 5 && !text.slice(last.start, start).includes("\n"))
      lines[lines.length - 1] = {
        start: last.start,
        text: text.slice(last.start, start) + match[0],
      };
    else lines.push({ start, text: match[0] });
  }
  return lines.filter((line) => /[\p{L}\p{N}]/u.test(line.text));
}

let nextId = 0;

const speech = (module: PhononModule): PhononSpeech => {
  const voice = (settings: ReadAloudSettings) =>
    settings.model === "" && VOICES.includes(settings.voice) ? settings.voice : VOICES[0]!;
  return {
    voices: VOICES.map((name) => ({ id: name, name })),
    voice,
    lines: (text) => phononLines(text).map((line) => cleanPhononText(line.text)),
    prepare: (settings) => module.prepare(voice(settings)),
    start: async (text, settings, signal, from) => {
      const lines = phononLines(text, from);
      if (!lines.length) throw new Error("There are no words to read aloud.");
      const id = `reply-${++nextId}`;
      signal.addEventListener("abort", () => module.stop(id), { once: true });
      const url = await module.start(
        id,
        lines.map((line) => cleanPhononText(line.text)),
        voice(settings),
      );
      if (signal.aborted) module.stop(id);
      signal.throwIfAborted();
      return {
        url,
        rate: (speed) => speed,
        urlAt: (seconds) => `${url}?at=${seconds}`,
        timedWords: (clock) => {
          const loudness: number[] = [];
          let line = 0;
          let lineStart = 0;
          return createTimedWords({
            text,
            clock,
            levels: true,
            load: async () => {
              const known = loudness.length;
              const next = await module.progress(id, line, known);
              for (const level of next.levels) loudness.push(readAloudLevel(level));
              const words = next.ends.flatMap((end) => {
                const { start, text: sentence } = lines[line++]!;
                // The words are spread over the part that is not the pause before or after them.
                const loud = loudness
                  .slice(Math.floor(lineStart / LEVEL_SECONDS), Math.ceil(end / LEVEL_SECONDS))
                  .map((level) => level > SILENCE);
                const first = Math.max(0, loud.indexOf(true));
                const last = loud.lastIndexOf(true) + 1 || loud.length;
                const begins = lineStart + first * LEVEL_SECONDS;
                lineStart = end;
                return estimateWordTimings(sentence, (last - first) * LEVEL_SECONDS).map(
                  (word) => ({
                    start: start + word.start,
                    end: start + word.end,
                    startSeconds: begins + word.startSeconds,
                    endSeconds: begins + word.endSeconds,
                  }),
                );
              });
              return {
                words,
                levels: loudness.slice(known).map((level, index) => ({
                  seconds: (known + index + 0.5) * LEVEL_SECONDS,
                  level,
                })),
                done: next.done,
              };
            },
          });
        },
      };
    },
  };
};

export const phononSpeech = native?.available ? speech(native) : null;

/** A local model with no environment to run it on means the phone's own. */
export const usesPhononOnPhone = (settings: ReadAloudSettings) =>
  phononSpeech !== null && settings.provider === "local" && settings.environmentId === null;
