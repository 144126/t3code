const FENCE = /^\s*(`{3,}|~{3,})/;
const SENTENCE = /[.!?…]["'”’)\]]*(?=\s)/g;
/** A first clause this long is said while its sentence is still being written. */
const FIRST_CLAUSE = /^.{24,}?[,;:—–](?=\s)/;

/** Added to the first spoken message of a call so replies are written to be heard. */
export const VOICE_CALL_NOTE =
  "(We are on a live voice call. Your replies are read aloud to me and I answer by talking. Keep them short, in plain sentences, and say one short line before you start longer work.)";

/**
 * The part of a reply that is ready to be said while the rest is still arriving: whole sentences,
 * list items and headings from `from` on. Code blocks and tables are skipped. `next` is where to
 * resume scanning on the next token update.
 */
export function speakable(markdown: string, from: number, done: boolean, first: boolean) {
  const pieces: string[] = [];
  let at = from;
  while (at < markdown.length) {
    const newline = markdown.indexOf("\n", at);
    const end = newline === -1 ? markdown.length : newline + 1;
    const line = markdown.slice(at, end);
    const whole = newline !== -1 || done;
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      const close = new RegExp(`\\n[ \\t]*${fence}[ \\t]*(?:\\n|$)`).exec(markdown.slice(end - 1));
      if (!close && !done) break;
      at = close ? end - 1 + close.index + close[0].length : markdown.length;
      continue;
    }
    // One or two backticks can still become a code block, and a bar a table.
    if (!whole && /^\s*[`~|]{0,2}$/.test(line)) break;
    if (/^\s*\|/.test(line)) {
      if (!whole) break;
      at = end;
      continue;
    }
    if (whole) {
      if (line.trim()) pieces.push(line);
      at = end;
      continue;
    }
    const sentence = [...line.matchAll(SENTENCE)].at(-1);
    const length = sentence
      ? sentence.index + sentence[0].length
      : first && pieces.length === 0
        ? (FIRST_CLAUSE.exec(line)?.[0].length ?? 0)
        : 0;
    if (length > 0) pieces.push(line.slice(0, length));
    at += length;
    break;
  }
  return {
    markdown: pieces.join(pieces.every((piece) => piece.endsWith("\n")) ? "" : "\n"),
    next: at,
  };
}

const BACKCHANNEL_WORDS = new Set([
  "mhm",
  "mm",
  "mmhmm",
  "hmm",
  "hm",
  "uh",
  "huh",
  "um",
  "ah",
  "oh",
  "yeah",
  "yes",
  "yep",
  "yup",
  "ok",
  "okay",
  "right",
  "sure",
  "alright",
  "all",
  "cool",
  "nice",
  "got",
  "it",
  "i",
  "see",
]);

function normalizedWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * True for brief acknowledgements ("mhm", "yeah", "got it", "okay") said while the assistant is
 * speaking: the reply should resume rather than interrupt.
 */
export function isBackchannel(text: string): boolean {
  const words = normalizedWords(text);
  return (
    words.length > 0 && words.length <= 3 && words.every((word) => BACKCHANNEL_WORDS.has(word))
  );
}

/**
 * Self-echo guard: when speaker audio leaks into the microphone during a barge-in, the ASR
 * transcript largely repeats words the assistant just spoke. Rejects those as echo so playback
 * resumes cleanly instead of feeding the assistant back to itself.
 */
export function isEchoOfSpoken(transcript: string, recentlySpoken: string): boolean {
  const heard = normalizedWords(transcript);
  if (heard.length === 0 || heard.length > 18) return false;
  const spoken = normalizedWords(recentlySpoken);
  if (spoken.length === 0) return false;
  const spokenSet = new Set(spoken);
  let matched = 0;
  for (const word of heard) {
    if (spokenSet.has(word)) matched += 1;
  }
  const ratio = matched / heard.length;
  if (heard.length <= 2) return ratio === 1 && spoken.join(" ").includes(heard.join(" "));
  return ratio >= 0.72;
}

/**
 * Streaming Waveform Similarity Overlap-Add (WSOLA) time stretcher.
 * Changes playback speed without shifting voice pitch, so Web Audio `AudioContext.destination`
 * keeps Chromium's acoustic echo cancellation active even at 0.75×–1.5× speed.
 */
export class WsolaTimeStretcher {
  private readonly winLen: number;
  private readonly hopOut: number;
  private readonly search: number;
  private readonly hann: Float32Array;
  private readonly overlapTail: Float32Array;
  private readonly expectedNext: Float32Array;
  private inBuf: Float32Array;
  private inLen = 0;
  private inPosFrac = 0;
  private primed = false;

  constructor(sampleRate: number) {
    const rawWin = Math.max(256, Math.round(sampleRate * 0.032));
    this.winLen = rawWin % 2 === 0 ? rawWin : rawWin + 1;
    this.hopOut = this.winLen / 2;
    this.search = Math.max(32, Math.round(sampleRate * 0.008));
    this.hann = new Float32Array(this.winLen);
    for (let i = 0; i < this.winLen; i += 1) {
      this.hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.winLen);
    }
    this.overlapTail = new Float32Array(this.hopOut);
    this.expectedNext = new Float32Array(this.hopOut);
    this.inBuf = new Float32Array(this.winLen * 8);
  }

  reset(): void {
    this.inLen = 0;
    this.inPosFrac = 0;
    this.primed = false;
    this.overlapTail.fill(0);
    this.expectedNext.fill(0);
  }

  private ensureInputCapacity(needed: number): void {
    if (needed <= this.inBuf.length) return;
    let next = this.inBuf.length;
    while (next < needed) next *= 2;
    const grown = new Float32Array(next);
    grown.set(this.inBuf.subarray(0, this.inLen), 0);
    this.inBuf = grown;
  }

  process(input: Float32Array, rawRate: number): Float32Array {
    const rate = Math.min(2, Math.max(0.5, rawRate));
    if (Math.abs(rate - 1) < 0.01 && !this.primed && this.inLen === 0) {
      return input;
    }
    if (input.length > 0) {
      this.ensureInputCapacity(this.inLen + input.length);
      this.inBuf.set(input, this.inLen);
      this.inLen += input.length;
    }

    const { winLen, hopOut, search, hann, overlapTail, expectedNext } = this;
    const chunks: Float32Array[] = [];

    if (!this.primed) {
      if (this.inLen < winLen + hopOut) {
        return new Float32Array(0);
      }
      const first = new Float32Array(hopOut);
      for (let i = 0; i < hopOut; i += 1) {
        first[i] = this.inBuf[i]!;
        overlapTail[i] = this.inBuf[hopOut + i]! * hann[hopOut + i]!;
        expectedNext[i] = this.inBuf[hopOut + i]!;
      }
      chunks.push(first);
      this.inPosFrac = hopOut * rate;
      this.primed = true;
    }

    while (Math.round(this.inPosFrac) + search + winLen <= this.inLen) {
      const target = Math.round(this.inPosFrac);
      const lo = Math.max(0, target - search);
      const hi = Math.min(this.inLen - winLen, target + search);
      let best = Math.min(Math.max(target, lo), hi);
      if (hi > lo) {
        let bestScore = Number.NEGATIVE_INFINITY;
        // Stride-2 search halves work while keeping <0.08 ms phase error at 24 kHz.
        for (let cand = lo; cand <= hi; cand += 2) {
          let score = 0;
          for (let i = 0; i < hopOut; i += 2) {
            score += this.inBuf[cand + i]! * expectedNext[i]!;
          }
          if (score > bestScore) {
            bestScore = score;
            best = cand;
          }
        }
      }

      const out = new Float32Array(hopOut);
      for (let i = 0; i < hopOut; i += 1) {
        const sample = overlapTail[i]! + this.inBuf[best + i]! * hann[i]!;
        out[i] = sample < -1 ? -1 : sample > 1 ? 1 : sample;
        overlapTail[i] = this.inBuf[best + hopOut + i]! * hann[hopOut + i]!;
        expectedNext[i] = this.inBuf[best + hopOut + i]!;
      }
      chunks.push(out);
      this.inPosFrac += hopOut * rate;
    }

    // Discard input samples safely behind the search window.
    const keepFrom = Math.max(0, Math.floor(this.inPosFrac) - search);
    if (keepFrom > 0) {
      const remaining = this.inLen - keepFrom;
      if (remaining > 0) this.inBuf.copyWithin(0, keepFrom, this.inLen);
      this.inLen = Math.max(0, remaining);
      this.inPosFrac -= keepFrom;
    }

    if (chunks.length === 0) return new Float32Array(0);
    if (chunks.length === 1) return chunks[0]!;
    const joined = new Float32Array(chunks.length * hopOut);
    for (let i = 0; i < chunks.length; i += 1) {
      joined.set(chunks[i]!, i * hopOut);
    }
    return joined;
  }

  flush(): Float32Array {
    if (!this.primed) {
      if (this.inLen === 0) return new Float32Array(0);
      const tail = this.inBuf.slice(0, this.inLen);
      this.reset();
      return tail;
    }
    const { hopOut, hann, overlapTail } = this;
    const start = Math.min(this.inLen, Math.max(0, Math.round(this.inPosFrac)));
    const remaining = this.inLen - start;
    const outLen = Math.max(hopOut, remaining);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const tailSample = i < hopOut ? overlapTail[i]! : 0;
      const inSample = i < remaining ? this.inBuf[start + i]! : 0;
      const weight = i < hopOut ? hann[i]! : 1;
      const sample = tailSample + inSample * weight;
      out[i] = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    }
    this.reset();
    return out;
  }
}
