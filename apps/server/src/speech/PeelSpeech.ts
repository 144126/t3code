// oxlint-disable effecttsgo/node-builtin-import -- the Peel worker is a killable child process outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SpeechStreamText } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { NativeSpeechOptions } from "./native.ts";

export const PEEL_SPEECH_MODEL_ID = "peel-listen-1";
const PEEL_SIZES = ["46mb", "71mb"] as const;
export type PeelModelSize = (typeof PEEL_SIZES)[number];

const SAMPLE_RATE = 16_000;
const SHORTEST_PIECE = 15 * SAMPLE_RATE;
const LONGEST_PIECE = 25 * SAMPLE_RATE;
const QUIET_WINDOW = SAMPLE_RATE / 5;
const QUIET_STRIDE = QUIET_WINDOW / 2;
const MIN_ENCODER_BYTES = 1_000_000;
const DEFAULT_THREADS = 3;

export function isPeelSpeechModel(model: { readonly id: string }): boolean {
  return model.id === PEEL_SPEECH_MODEL_ID;
}

export function peelModelSizeVariant(): PeelModelSize {
  const configured = process.env.T3_PEEL_SIZE?.trim().toLowerCase();
  if (configured === "71mb") return "71mb";
  return "46mb";
}

export function peelModelDirectory(home: string): string {
  return process.env.T3_PEEL_MODEL_DIR?.trim() || NodePath.join(home, "models", "peel");
}

export function resolvePeelPython(home: string): string {
  const configured = process.env.T3_PEEL_PYTHON?.trim();
  if (configured) return configured;
  const voice = [
    NodePath.join(home, ".venvs", "voice", "bin", "python"),
    NodePath.join(home, ".venvs", "voice", "Scripts", "python.exe"),
  ].find((candidate) => NodeFS.existsSync(candidate));
  return voice ?? (HostProcess.Platform.defaultValue() === "win32" ? "python" : "python3");
}

function peelRequiredFiles(directory: string, size: PeelModelSize): readonly string[] {
  return [
    NodePath.join(directory, size, "encoder.int8.onnx"),
    NodePath.join(directory, size, "decoder.int8.onnx"),
    NodePath.join(directory, size, "joiner.int8.onnx"),
    NodePath.join(directory, size, "tokens.txt"),
    NodePath.join(directory, "bpe.vocab"),
    NodePath.join(directory, "low-memory.cfg"),
  ];
}

export function peelModelReady(
  directory: string,
  size: PeelModelSize = peelModelSizeVariant(),
): boolean {
  try {
    const files = peelRequiredFiles(directory, size);
    for (let index = 0; index < files.length; index += 1) {
      const stat = NodeFS.statSync(files[index]!);
      if (!stat.isFile()) return false;
      if (index === 0 && stat.size <= MIN_ENCODER_BYTES) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const sizes = new Map<string, number>();
export function peelModelBytes(
  directory: string,
  size: PeelModelSize = peelModelSizeVariant(),
): number {
  const key = `${directory}\0${size}`;
  const cached = sizes.get(key);
  if (cached !== undefined) return cached;
  let total = 0;
  let complete = true;
  const files = peelRequiredFiles(directory, size);
  for (let index = 0; index < files.length; index += 1) {
    try {
      const stat = NodeFS.statSync(files[index]!);
      if (!stat.isFile() || (index === 0 && stat.size <= MIN_ENCODER_BYTES)) {
        complete = false;
      } else {
        total += stat.size;
      }
    } catch {
      complete = false;
    }
  }
  if (complete && total > 0) sizes.set(key, total);
  return total;
}

let verifiedPython: string | undefined;
/** Checks whether the Peel runtime can import its packages; caches verified Pythons only. */
export function peelPythonProblem(home: string): string | null {
  const python = resolvePeelPython(home);
  if (verifiedPython === python) return null;
  const result = NodeChildProcess.spawnSync(python, ["-c", "import numpy, sherpa_onnx"], {
    timeout: 20_000,
    encoding: "utf8",
  });
  if (result.status === 0) {
    verifiedPython = python;
    return null;
  }
  const detail = (result.stderr || result.error?.message || "").trim().split("\n").at(-1);
  return `Peel Listen 1 needs Python with sherpa-onnx and numpy (${python}${detail ? `: ${detail}` : ""}). Install them or set T3_PEEL_PYTHON.`;
}

/** Finds the quietest 200 ms energy window between 15 s and 25 s so long audio never cuts mid-word. */
export function quietestCut(samples: Float32Array, length = samples.length): number {
  const limit = Math.min(length, LONGEST_PIECE);
  if (limit <= SHORTEST_PIECE + QUIET_WINDOW) return limit;
  let bestStart = SHORTEST_PIECE;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let start = SHORTEST_PIECE; start < limit - QUIET_WINDOW; start += QUIET_STRIDE) {
    let energy = 0;
    for (let i = start; i < start + QUIET_WINDOW; i += 1) {
      const value = samples[i]!;
      energy += value * value;
    }
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }
  return bestStart + QUIET_WINDOW / 2;
}

/**
 * Buffers 16 kHz mono Float32 PCM and yields pieces capped at 25 s (Peel skips words past 30 s),
 * cutting at the quietest moment between 15 s and 25 s so long dictations stream cleanly.
 */
export function createPeelAudioBuffer() {
  let buffer = new Float32Array(LONGEST_PIECE * 2);
  let size = 0;

  const ensureCapacity = (needed: number) => {
    if (needed <= buffer.length) return;
    let nextLength = buffer.length;
    while (nextLength < needed) nextLength *= 2;
    const grown = new Float32Array(nextLength);
    grown.set(buffer.subarray(0, size), 0);
    buffer = grown;
  };

  const takePrefix = (count: number): Float32Array => {
    const piece = buffer.slice(0, count);
    if (count < size) buffer.copyWithin(0, count, size);
    size -= count;
    return piece;
  };

  return {
    append(pcm: Float32Array) {
      if (pcm.length === 0) return;
      ensureCapacity(size + pcm.length);
      buffer.set(pcm, size);
      size += pcm.length;
    },
    takeReady(): Float32Array[] {
      const pieces: Float32Array[] = [];
      while (size > LONGEST_PIECE) {
        pieces.push(takePrefix(quietestCut(buffer, size)));
      }
      return pieces;
    },
    takeFinal(): Float32Array[] {
      const pieces = this.takeReady();
      if (size > 0) pieces.push(takePrefix(size));
      return pieces;
    },
    clear() {
      size = 0;
    },
  };
}

/** Zero-copy piece generator for batch recordings of any length. */
export function* peelBatchPieces(pcm: Float32Array): Generator<Float32Array> {
  let offset = 0;
  while (pcm.length - offset > LONGEST_PIECE) {
    const cut = quietestCut(pcm.subarray(offset, offset + LONGEST_PIECE));
    yield pcm.subarray(offset, offset + cut);
    offset += cut;
  }
  if (offset < pcm.length) yield pcm.subarray(offset);
}

// Long-lived worker: Peel Listen 1 (46 MB int8 transducer) loads once and stays warm across recordings.
const PYTHON_WORKER = String.raw`
import base64, json, os, re, sys

# Isolate the JSON-lines protocol on a duplicated fd so native C/C++ writes to fd 1 never corrupt it.
_proto_fd = os.dup(1)
os.dup2(2, 1)
PROTO = os.fdopen(_proto_fd, "w", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr

try:
    import numpy as np
except Exception as error:
    np, NUMPY_ERROR = None, error

D = os.environ["T3_PEEL_MODEL_DIR"]
SIZE = os.environ.get("T3_PEEL_SIZE", "46mb")
THREADS = int(os.environ.get("T3_PEEL_THREADS", "3"))
DIGITS = os.environ.get("T3_PEEL_DIGITS", "1") != "0"
RATE = 16000
_model = None

def _tidy(text):
    out = []
    for w in re.sub(r"(<[^<> ]+>)", r" \1 ", text).split():
        if w == "<cap>" and out:
            out[-1] = re.sub(r"[a-z]", lambda m: m[0].upper(), out[-1], count=1)
        elif w == "<upp>" and out:
            out[-1] = out[-1].upper()
        elif w in ("<.>", "<,>", "<?>"):
            if out:
                out[-1] += w[1]
        elif w not in ("<unk>", "<cap>", "<upp>"):
            out.append(w)
    return " ".join(out)

_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
         "seventeen eighteen nineteen").split()
_TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split()
_VALUE = {**{w: i for i, w in enumerate(_ONES)}, **{w: 20 + 10 * i for i, w in enumerate(_TENS)}}
_SCALE = {"thousand": 10 ** 3, "million": 10 ** 6, "billion": 10 ** 9}
_PLACE = {w: i for i, w in enumerate(
    "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth "
    "sixteenth seventeenth eighteenth nineteenth".split(), 1)}
_PLACE.update({w[:-1] + "ieth": v for w, v in _VALUE.items() if w in _TENS})
_DECADE = {w[:-1] + "ies": v for w, v in _VALUE.items() if w in _TENS}
_MONTHS = set("january february march april may june july august september october november december".split())
_UNITS = set("seconds minutes hours degrees miles kilometers meters feet inches pounds ounces "
             "grams kilograms cups tablespoons teaspoons liters litres gallons quarts pints megabytes gigabytes minute "
             "hour second cents degree percent dollars".split())
_CLOCK = {"am", "pm", "o'clock"}
_BEFORE_TIME = set("at for to by until till from around about before after it's is".split())
_LABELS = set("number chapter episode season page room channel level step volume route highway".split())
_MATH = set("plus minus times divided multiplied".split())
_LINKS = set("and or to by plus minus times over than".split()) | {"divided by", "multiplied by"}
_NAMES = {"pilots", "niners", "something", "somethings"}

def to_digits(text):
    parts = [re.fullmatch(r"(.*?)([.,?!]*)", w).groups() for w in text.split()]
    w = [p[0].lower() for p in parts] + [""] * 4
    end = [bool(p[1]) for p in parts] + [True] * 4
    follows = lambda j: "" if end[j - 1] else w[j]

    def small(i):
        v = _VALUE.get(w[i])
        if v is not None and v >= 20 and 0 < _VALUE.get(follows(i + 1), 0) < 10:
            return v + _VALUE[w[i + 1]], i + 2
        return None if v is None else (v, i + 1)

    def after(j):
        a = j + (follows(j) == "and" and not end[j])
        more = None if end[j - 1] else small(a)
        return more if more and more[0] and follows(more[1]) != "hundred" else None

    def number(i):
        total, j, limit = 0, i, 10 ** 12
        while True:
            part = small(j) if j == i or not end[j - 1] else None
            if j > i and not part and follows(j) == "and" and not end[j]:
                part = small(j + 1)
                if part and follows(part[1]) == "hundred":
                    part = None
            if not part:
                return (total, j) if j > i else None
            v, k = part
            if v and follows(k) == "hundred":
                v, k = v * 100, k + 1
                more = after(k)
                if more:
                    v, k = v + more[0], more[1]
            scale = _SCALE.get(follows(k), 0)
            if v and 0 < scale < limit:
                total, j, limit = total + v * scale, k + 1, scale
                continue
            return (total + v, k) if v < limit and (v or not total) else (total, j)

    def write(v):
        for name in ("billion", "million"):
            if v >= _SCALE[name] and v % _SCALE[name] == 0:
                return f"{v // _SCALE[name]} {name}"
        return f"{v:,}" if v >= 10000 else str(v)

    def place(v):
        return f"{v}{'th' if v % 100 in (11, 12, 13) else {1: 'st', 2: 'nd', 3: 'rd'}.get(v % 10, 'th')}"

    def find(i):
        before = "" if i == 0 or end[i - 1] else w[i - 1]
        dated = before in _MONTHS or before == "the" and w[i] in _PLACE and follows(i + 1) == "of" and w[i + 2] in _MONTHS
        if w[i] in _PLACE and (dated or _PLACE[w[i]] >= 10):
            return place(_PLACE[w[i]]), i + 1, True
        if w[i] in _TENS and 0 < _PLACE.get(follows(i + 1), 0) < 10:
            if w[i + 1] != "second" or before in _MONTHS or before == "the" and (end[i + 1] or w[i + 2] == "of"):
                return place(_VALUE[w[i]] + _PLACE[w[i + 1]]), i + 2, True
        run = i
        while w[run] in _ONES[:10] or run > i and w[run] == "oh":
            run += 1
            if end[run - 1]:
                break
        said = [0 if x == "oh" else _VALUE[x] for x in w[i:run]]
        sums = before in _MATH or before == "by" and i > 1 and w[i - 2] in _MATH
        if len(said) > 2 and (said == [9, 1, 1] or follows(run) in _UNITS or len(said) > 3 and said != list(range(said[0], said[0] + len(said)))):
            return "".join(map(str, said)), run, True
        few = w[i] == "a" and (follows(i + 1) == "hundred" or follows(i + 1) in _SCALE)
        if few:
            w[i] = "one"
        got = number(i)
        if few:
            w[i] = "a"
        if not got:
            return None
        v, j = got
        nxt, two = follows(j), None if end[j - 1] else small(j)
        if w[j] == "oh" and not end[j - 1] and not end[j] and 0 < _VALUE.get(w[j + 1], 0) < 10:
            two = _VALUE[w[j + 1]], j + 2
        if 17 <= v <= 20 and j == i + 1 and nxt in _DECADE:
            return f"{v}{_DECADE[nxt]}s", j + 1, True
        if 11 <= v <= 20 and nxt == "hundreds":
            return f"{v}00s", j + 1, True
        if two and j == i + 1 and (two[0] >= 10 or w[j] == "oh") and follows(two[1]) not in _VALUE:
            clock = follows(two[1]) in _CLOCK
            measured = follows(two[1]) in _UNITS
            if 1 <= v <= 12 and two[0] < 60 and (clock or before in _BEFORE_TIME and not (measured or sums)):
                return f"{v}:{two[0]:02}", two[1], True
            if 1 <= v <= 9 and (measured or sums or follows(two[1]) in _MATH):
                v, j, two = v * 100 + two[0], two[1], None
                nxt = follows(j)
            elif 17 <= v <= 20 and not measured:
                return f"{v}{two[0]:02}", two[1], True
        if two or nxt in _NAMES:
            while two:
                j = two[1]
                two = None if end[j - 1] else small(j)
            return " ".join(p[0] for p in parts[i:j]), j, None
        out, sure = write(v), v >= 10 or before in _LABELS or nxt in _CLOCK or nxt in _UNITS and v != 1
        if nxt in ("point", "dot") and not end[j]:
            k, tail = j + 1, ""
            while w[k] in _ONES[:10] or w[k] == "oh":
                tail += "0" if w[k] == "oh" else str(_VALUE[w[k]])
                k += 1
                if end[k - 1]:
                    break
            if not tail and small(k):
                tail, k = str(small(k)[0]), small(k)[1]
            if tail:
                out, j, sure = f"{out}.{tail}", k, True
                if follows(j) in _SCALE:
                    out, j = f"{out} {w[j]}", j + 1
        if follows(j) == "percent":
            return out + "%", j + 1, True
        if follows(j) in ("dollars", "dollar"):
            j += 1
            more = after(j)
            if more and follows(more[1]) in ("cents", "cent") and re.fullmatch(r"[\d,]+", out):
                return "$" + f"{out}.{more[0]:02}", more[1] + 1, True
            return "$" + out, j, True
        if few and j == i + 2:
            return f"{parts[i][0]} {parts[i + 1][0]}", j, None
        return out, j, sure

    found, i = [], 0
    while i < len(parts):
        got = find(i)
        found.append([got[0], i, got[1], got[2]] if got else [parts[i][0], i, i + 1, None])
        i = found[-1][2]
    numbers = [f for f in found if f[3] is not None]
    for order in (numbers, numbers[::-1]):
        for a, b in zip(order, order[1:]):
            first, last = sorted((a, b), key=lambda f: f[1])
            between = w[first[2]:last[1]]
            linked = " ".join(between) in _LINKS or between and between[0] in _UNITS and between[1:] in ([], ["and"])
            if a[3] and not b[3] and linked and not any(end[first[2] - 1:last[1]]):
                b[3] = True
    return " ".join((" ".join(p[0] for p in parts[a:b]) if sure is False else t) + parts[b - 1][1] for t, a, b, sure in found)

def _pieces(audio, shortest=15, longest=25):
    while len(audio) > longest * RATE:
        step = RATE // 5
        window = audio[shortest * RATE:longest * RATE]
        loud = [np.square(window[i:i + step]).mean() for i in range(0, len(window) - step, step // 2)]
        cut = shortest * RATE + int(np.argmin(loud)) * (step // 2) + step // 2
        yield audio[:cut]
        audio = audio[cut:]
    if len(audio):
        yield audio

def model():
    global _model
    if _model is None:
        if np is None:
            raise RuntimeError(f"Peel Listen 1 needs numpy for {sys.executable}: {NUMPY_ERROR}")
        try:
            import sherpa_onnx
        except Exception as error:
            raise RuntimeError(f"sherpa-onnx is not installed for {sys.executable}: {error}. Install sherpa-onnx and numpy, or set T3_PEEL_PYTHON.") from error
        path = lambda *parts: os.path.join(D, *parts)
        encoder = path(SIZE, "encoder.int8.onnx")
        if not os.path.isfile(encoder):
            raise RuntimeError(f"Peel Listen 1 ({SIZE}) is not installed at {D}.")
        cfg = path("low-memory.cfg")
        provider = ("cpu:" + cfg) if os.path.isfile(cfg) else "cpu"
        _model = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=encoder,
            decoder=path(SIZE, "decoder.int8.onnx"),
            joiner=path(SIZE, "joiner.int8.onnx"),
            tokens=path(SIZE, "tokens.txt"),
            model_type="transducer",
            num_threads=THREADS,
            decoding_method="modified_beam_search",
            max_active_paths=4,
            modeling_unit="bpe",
            bpe_vocab=path("bpe.vocab"),
            hotwords_score=1.0,
            provider=provider,
        )
    return _model

def transcribe(pcm):
    recognizer = model()
    parts = []
    for part in _pieces(pcm):
        if len(part) < RATE:
            part = np.pad(part, (0, RATE - len(part)))
        part = np.ascontiguousarray(part, dtype=np.float32)
        stream = recognizer.create_stream()
        stream.accept_waveform(RATE, part)
        recognizer.decode_stream(stream)
        tidied = _tidy(stream.result.text)
        if tidied:
            parts.append(tidied)
    text = " ".join(parts)
    return to_digits(text) if (DIGITS and text) else text

def reply(payload):
    PROTO.write(json.dumps(payload, separators=(",", ":")) + "\n")
    PROTO.flush()

for line in sys.stdin:
    try:
        message = json.loads(line)
        if message.get("shutdown"):
            break
        if message.get("ping"):
            reply({"ok": True, "text": ""})
            continue
        if message.get("warm"):
            model()
            reply({"ok": True, "text": ""})
            continue
        raw = np.frombuffer(base64.b64decode(message["pcm"]), dtype=np.float32)
        if raw.size == 0:
            reply({"ok": True, "text": ""})
            continue
        if not np.isfinite(raw).all():
            raw = np.nan_to_num(raw, nan=0.0, posinf=1.0, neginf=-1.0)
        reply({"ok": True, "text": transcribe(raw)})
    except Exception as error:
        reply({"ok": False, "error": f"{type(error).__name__}: {error}"})
`;

type Reply = { readonly ok: boolean; readonly text?: string; readonly error?: string };

class PeelWorker {
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  private readonly waiting: Array<PromiseWithResolvers<Reply>> = [];
  private readonly queue = { current: Promise.resolve() as Promise<unknown> };
  private buffer = "";
  private stderr = "";
  private failure: Error | undefined;

  constructor(python: string, modelDirectory: string, size: PeelModelSize, threads: number) {
    this.child = NodeChildProcess.spawn(python, ["-u", "-c", PYTHON_WORKER], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        T3_PEEL_MODEL_DIR: modelDirectory,
        T3_PEEL_SIZE: size,
        T3_PEEL_THREADS: String(threads),
        PYTHONUNBUFFERED: "1",
      },
    });
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.receive(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4_000);
      process.stderr.write(chunk);
    });
    this.child.on("error", (error) => this.fail(error));
    // Wait for stdio pipes to close so buffered stdout replies and stderr details drain first.
    this.child.on("close", (code, signal) =>
      this.fail(
        new Error(
          `Peel speech process exited (${signal ?? code}).${this.stderr.trim() ? ` ${this.stderr.trim().split("\n").at(-1)}` : ""}`,
        ),
      ),
    );
  }

  private receive(chunk: string) {
    this.buffer += chunk;
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      let reply: Reply | undefined;
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "ok" in parsed &&
          typeof parsed.ok === "boolean"
        )
          reply = parsed as Reply;
      } catch {
        // Ignore any unexpected non-protocol line.
      }
      if (reply) this.waiting.shift()?.resolve(reply);
    }
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.waiting.splice(0)) request.reject(error);
  }

  private request(message: object): Promise<Reply> {
    if (this.failure) return Promise.reject(this.failure);
    const request = Promise.withResolvers<Reply>();
    this.waiting.push(request);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return request.promise;
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.current.then(run);
    this.queue.current = next.catch(() => undefined);
    return next;
  }

  warm(): Promise<void> {
    return this.serialized(async () => {
      await this.text({ warm: true });
    });
  }

  /** Waits for any in-flight decode and verifies the worker is still responsive. */
  ping(): Promise<void> {
    return this.serialized(async () => {
      await this.text({ ping: true });
    });
  }

  transcribe(pcm: Float32Array): Promise<string> {
    const audio = Buffer.from(pcm.buffer as ArrayBuffer, pcm.byteOffset, pcm.byteLength);
    return this.serialized(() => this.text({ pcm: audio.toString("base64") }));
  }

  private async text(message: object): Promise<string> {
    const reply = await this.request(message);
    if (!reply.ok) throw new Error(reply.error ?? "Peel speech failed.");
    return reply.text ?? "";
  }

  dispose(): void {
    this.fail(new Error("Peel speech process stopped."));
    this.child.kill("SIGKILL");
  }
}

export type PeelSpeechModel = {
  readonly backend: string;
  readonly languages: readonly string[];
  readonly supportsStreaming: boolean;
  readonly supportsLongForm: boolean;
  readonly supportsTranslation: boolean;
  readonly supportsVocabulary: boolean;
  readonly begin: (
    options: NativeSpeechOptions,
    filterSilence: boolean,
    vadPath?: string,
  ) => Promise<void>;
  readonly feed: (
    pcm: Float32Array,
  ) => Promise<{ readonly revision: number; readonly text: SpeechStreamText | null }>;
  readonly finish: () => Promise<string>;
  readonly reset: () => Promise<void>;
  readonly transcribe: (
    pcm: Float32Array,
    options: NativeSpeechOptions,
    filterSilence: boolean,
    vadPath?: string,
  ) => Promise<{ readonly text: string }>;
  readonly dispose: () => Promise<void>;
};

function resolvePeelThreads(): number {
  const configured = Number(process.env.T3_PEEL_THREADS);
  return Number.isInteger(configured) && configured > 0 && configured <= 32
    ? configured
    : DEFAULT_THREADS;
}

type ActiveStreamSession = {
  readonly audio: ReturnType<typeof createPeelAudioBuffer>;
  readonly texts: string[];
  revision: number;
};

export async function loadPeelSpeechModel(input: {
  readonly modelDirectory: string;
  readonly python: string;
  readonly size?: PeelModelSize;
  readonly threads?: number;
  readonly signal?: AbortSignal;
}): Promise<PeelSpeechModel> {
  input.signal?.throwIfAborted();
  const size = input.size ?? peelModelSizeVariant();
  if (!peelModelReady(input.modelDirectory, size))
    throw new Error(`Peel Listen 1 (${size}) is not installed at ${input.modelDirectory}.`);
  const worker = new PeelWorker(
    input.python,
    input.modelDirectory,
    size,
    input.threads ?? resolvePeelThreads(),
  );
  const onAbort = () => worker.dispose();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await worker.warm();
  } catch (error) {
    worker.dispose();
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }

  let current: ActiveStreamSession | undefined;

  const decodePieces = async (
    session: ActiveStreamSession,
    pieces: readonly Float32Array[],
  ): Promise<SpeechStreamText | null> => {
    if (pieces.length === 0) return null;
    for (const piece of pieces) {
      if (current !== session) return null;
      if (piece.length === 0) continue;
      const text = (await worker.transcribe(piece)).trim();
      if (current !== session) return null;
      if (text) session.texts.push(text);
    }
    return { committed: session.texts.join(" ").trim(), tentative: "" };
  };
  const open = (): ActiveStreamSession => {
    current?.audio.clear();
    const session: ActiveStreamSession = {
      audio: createPeelAudioBuffer(),
      texts: [],
      revision: 0,
    };
    current = session;
    return session;
  };
  const close = (expected?: ActiveStreamSession) => {
    if (expected && current !== expected) return;
    current?.audio.clear();
    current = undefined;
  };

  return {
    backend: "CPU",
    languages: ["en"],
    supportsStreaming: false,
    supportsLongForm: true,
    supportsTranslation: false,
    supportsVocabulary: false,
    begin: async () => {
      open();
    },
    feed: async (pcm) => {
      const session = current;
      if (!session) throw new Error("Peel speech stream is not ready.");
      session.audio.append(pcm);
      return {
        revision: ++session.revision,
        text: await decodePieces(session, session.audio.takeReady()),
      };
    },
    finish: async () => {
      const session = current;
      if (!session) throw new Error("Peel speech stream is not ready.");
      const last = await decodePieces(session, session.audio.takeFinal());
      const text = last?.committed ?? session.texts.join(" ").trim();
      close(session);
      return text;
    },
    reset: async () => {
      close();
      await worker.ping();
    },
    transcribe: async (pcm) => {
      // Batch calls share the worker's serialized queue; leave any active dictation stream intact.
      const parts: string[] = [];
      for (const piece of peelBatchPieces(pcm)) {
        if (piece.length === 0) continue;
        const text = (await worker.transcribe(piece)).trim();
        if (text) parts.push(text);
      }
      return { text: parts.join(" ").trim() };
    },
    dispose: async () => {
      close();
      worker.dispose();
    },
  };
}
