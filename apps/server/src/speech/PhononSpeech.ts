// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the Phonon worker is a killable child process outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ENCODE_SLICE_SAMPLES, mp3Kbps, pcm16Mono, peakLimiter } from "./synthesisAudio.ts";

export const PHONON_SPEECH_MODEL_ID = "phonon-13.3m-en";
export const PHONON_DEFAULT_VOICE = "Juniper";
export const PHONON_VOICES = [
  "Tilly",
  "Reuben",
  "Sterling",
  "Russell",
  "Toby",
  "Harper",
  "Marlowe",
  "Brooklyn",
  "Freya",
] as const;

export const PHONON_CATALOG_VOICES = [
  "Juniper",
  "Zoey",
  "Everly",
  "Harper",
  "Hadley",
  "Delia",
  "Easton",
  "Micah",
  "Trevor",
  "Russell",
  "Preston",
  "Miles",
  "Maeve",
  "Freya",
  "Pippa",
  "Elodie-Rose",
  "Imogen",
  "Lottie",
  "Alfie",
  "Hugh",
  "Edwin",
  "Spencer",
  "Toby",
  "Teddy",
] as const;

export interface PhononModelSpec {
  readonly id: string;
  readonly hfModel: string;
  readonly name: string;
  readonly description: string;
  readonly defaultVoice: string;
  readonly voices: ReadonlyArray<string>;
  readonly recommended?: boolean;
}

export const PHONON_MODELS: ReadonlyArray<PhononModelSpec> = [
  {
    id: "phonon-4.5m-en-9voices",
    hfModel: "hf://gradium/phonon-4.5m-en-9voices",
    name: "Phonon 4.5M",
    description: "Smallest, lowest-memory local English speech (11.5 MB q8, 9 built-in voices).",
    defaultVoice: "Tilly",
    voices: PHONON_VOICES,
  },
  {
    id: "phonon-6.8m-en",
    hfModel: "hf://gradium/phonon-6.8m-en",
    name: "Phonon 6.8M",
    description: "Compact local English speech (14.6 MB q8, full voice catalog).",
    defaultVoice: "Juniper",
    voices: PHONON_CATALOG_VOICES,
  },
  {
    id: "phonon-13.3m-en",
    hfModel: "hf://gradium/phonon-13.3m-en",
    name: "Phonon 13.3M",
    description: "Compact local English speech with stronger text normalization (22.1 MB q8).",
    defaultVoice: "Juniper",
    voices: PHONON_CATALOG_VOICES,
    recommended: true,
  },
];

export const PHONON_DEFAULT_MODEL =
  PHONON_MODELS.find((model) => model.id === PHONON_SPEECH_MODEL_ID) ?? PHONON_MODELS[0]!;

export function resolvePhononModel(modelId: string): PhononModelSpec | undefined {
  if (modelId === "phonon-31m-en") return PHONON_MODELS[0];
  return PHONON_MODELS.find((model) => model.id === modelId);
}

export function isPhononSpeechModel(modelId: string): boolean {
  return resolvePhononModel(modelId) !== undefined;
}

export function resolvePhononPython(home: string): string {
  const configured = process.env.T3_PHONON_PYTHON?.trim();
  if (configured) return configured;
  const voice = [
    NodePath.join(home, ".venvs", "voice", "bin", "python"),
    NodePath.join(home, ".venvs", "voice", "Scripts", "python.exe"),
  ].find((candidate) => NodeFS.existsSync(candidate));
  return voice ?? (HostProcess.Platform.defaultValue() === "win32" ? "python" : "python3");
}

let pythonProbe: { python: string; problem: string | null } | undefined;
/** Checks once per Python whether Phonon (`ptts` + `numpy`) can be imported. */
export function phononPythonProblem(home: string): string | null {
  const python = resolvePhononPython(home);
  if (pythonProbe?.python === python) return pythonProbe.problem;
  const result = NodeChildProcess.spawnSync(python, ["-c", "import ptts, numpy"], {
    timeout: 20_000,
    encoding: "utf8",
  });
  const detail = (result.stderr || result.error?.message || "").trim().split("\n").at(-1);
  const problem =
    result.status === 0
      ? null
      : `Phonon needs Python with ptts and numpy (${python}${detail ? `: ${detail}` : ""}). Install them or set T3_PHONON_PYTHON.`;
  pythonProbe = { python, problem };
  return problem;
}

export function phononModelReady(home: string): boolean {
  return phononPythonProblem(home) === null;
}

let lamejsPromise: Promise<typeof import("@breezystack/lamejs")> | undefined;
const loadLamejs = () =>
  (lamejsPromise ??= (async () => {
    const packagePath = NodeModule.findPackageJSON("@breezystack/lamejs", import.meta.url);
    if (!packagePath) throw new Error("The MP3 encoder package is unavailable.");
    const { module } = JSON.parse(await NodeFSP.readFile(packagePath, "utf8")) as {
      module: string;
    };
    const entry = NodePath.join(NodePath.dirname(packagePath), module);
    return import(NodeURL.pathToFileURL(entry).href) as Promise<
      typeof import("@breezystack/lamejs")
    >;
  })());

// Long-lived worker: keeps the Phonon 4.5M model warm in memory across clicks.
const PYTHON_WORKER = String.raw`
import base64, json, os, queue, sys, threading

PROTO = sys.stdout
sys.stdout = sys.stderr

def send(obj):
    PROTO.write(json.dumps(obj, separators=(",", ":")) + "\n")
    PROTO.flush()

try:
    import numpy as np
    import ptts
except Exception as error:
    send({"type": "ready", "ok": False, "error": f"Phonon needs ptts and numpy for {sys.executable}: {error}"})
    sys.exit(1)

MODEL = os.environ.get("T3_PHONON_MODEL", "hf://gradium/phonon-13.3m-en")
QUANT = os.environ.get("T3_PHONON_QUANT", "q8")
THREADS = int(os.environ.get("T3_PHONON_THREADS", "4"))

try:
    ptts.set_num_threads(THREADS)
    tts = ptts.TTS(MODEL, lang="en", quant=QUANT)
    sample_rate = int(getattr(tts, "sample_rate", 24000) or 24000)
except Exception as error:
    send({"type": "ready", "ok": False, "error": f"Failed to load Phonon 4.5M: {error}"})
    sys.exit(1)

send({"type": "ready", "ok": True, "sample_rate": sample_rate})

work_queue = queue.Queue()
cancel_lock = threading.Lock()
cancelled_ids = set()

def reader():
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        kind = msg.get("kind")
        if kind == "cancel":
            with cancel_lock:
                cancelled_ids.add(msg.get("id"))
        elif kind == "synthesize":
            work_queue.put(msg)
        elif kind == "quit":
            work_queue.put(None)
            return
    work_queue.put(None)

threading.Thread(target=reader, daemon=True).start()

def is_cancelled(req_id):
    with cancel_lock:
        return req_id in cancelled_ids

while True:
    msg = work_queue.get()
    if msg is None:
        break
    req_id = msg.get("id")
    voice = msg.get("voice") or "Juniper"
    lines = msg.get("lines") or []
    try:
        for line in lines:
            if is_cancelled(req_id):
                break
            text = (line.get("text") or "").strip()
            if not text:
                continue
            start = int(line.get("start", 0))
            end = int(line.get("end", 0))
            with tts.stream(text, voice=voice) as audio:
                for pcm in audio:
                    if is_cancelled(req_id):
                        break
                    arr = np.asarray(pcm, dtype=np.float32)
                    if arr.size == 0:
                        continue
                    send({
                        "type": "pcm",
                        "id": req_id,
                        "start": start,
                        "end": end,
                        "b64": base64.b64encode(arr.tobytes()).decode("ascii"),
                    })
        send({"type": "done", "id": req_id, "ok": True})
    except Exception as error:
        send({"type": "done", "id": req_id, "ok": False, "error": str(error)})
    finally:
        with cancel_lock:
            cancelled_ids.discard(req_id)
`;

export interface PhononSpeechSpan {
  readonly start: number;
  readonly end: number;
}

export interface PhononSpeechLine extends PhononSpeechSpan {
  readonly text: string;
}

export interface PhononSpeechRequest {
  readonly lines: ReadonlyArray<PhononSpeechLine>;
  readonly voice: string;
  /** False skips MP3 encoding and delivers PCM only (used by low-latency voice calls). */
  readonly encodeMp3?: boolean;
}

export interface PhononSpeechModel {
  readonly alive: boolean;
  readonly stream: (
    request: PhononSpeechRequest,
    onChunk: (bytes: Uint8Array) => void,
    onPcm: (pcm: Int16Array, rate: number, span: PhononSpeechSpan) => void,
  ) => Promise<void>;
  readonly cancel: () => void;
  readonly dispose: () => Promise<void>;
}

type WorkerMessage =
  | {
      readonly type: "ready";
      readonly ok: boolean;
      readonly sample_rate?: number;
      readonly error?: string;
    }
  | {
      readonly type: "pcm";
      readonly id: number;
      readonly start: number;
      readonly end: number;
      readonly b64: string;
    }
  | { readonly type: "done"; readonly id: number; readonly ok: boolean; readonly error?: string };

type LameModule = Awaited<ReturnType<typeof loadLamejs>>;

export async function loadPhononSpeechModel(options: {
  readonly home: string;
  readonly model?: PhononModelSpec;
  readonly threads?: number;
  readonly signal?: AbortSignal;
}): Promise<PhononSpeechModel> {
  const python = resolvePhononPython(options.home);
  let lame: LameModule | null = null;
  const ensureLame = async (): Promise<LameModule> => (lame ??= await loadLamejs());

  const child = NodeChildProcess.spawn(python, ["-u", "-c", PYTHON_WORKER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      T3_PHONON_MODEL: options.model?.hfModel ?? PHONON_DEFAULT_MODEL.hfModel,
      T3_PHONON_THREADS: String(options.threads ?? 4),
    },
  });

  let alive = true;
  let sampleRate = 24000;
  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
  });

  let readyResolve: (() => void) | null = null;
  let readyReject: ((error: Error) => void) | null = null;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  type ActiveJob = {
    readonly id: number;
    readonly encodeMp3: boolean;
    cancelled: boolean;
    lastSpan: PhononSpeechSpan;
    encoder: InstanceType<LameModule["Mp3Encoder"]> | null;
    limiter: ReturnType<typeof peakLimiter> | null;
    readonly onChunk: (bytes: Uint8Array) => void;
    readonly onPcm: (pcm: Int16Array, rate: number, span: PhononSpeechSpan) => void;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  };

  let activeJob: ActiveJob | null = null;
  let nextId = 1;

  const emitChunk = (job: ActiveJob, bytes: Uint8Array | Int8Array) => {
    if (bytes.length > 0 && !job.cancelled) {
      // lamejs types say Uint8Array but returns Int8Array; re-view the same bytes unsigned.
      job.onChunk(
        bytes instanceof Uint8Array
          ? bytes
          : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      );
    }
  };

  const emitSamples = (job: ActiveJob, samples: Float32Array, span: PhononSpeechSpan) => {
    if (job.cancelled || samples.length === 0) return;
    job.lastSpan = span;
    if (job.encodeMp3) {
      job.encoder ??= new lame!.Mp3Encoder(1, sampleRate, mp3Kbps(sampleRate));
    }
    job.limiter ??= peakLimiter(sampleRate, 1);
    const limited = job.limiter.limit(samples);
    const pcm = pcm16Mono(limited, 1);
    if (pcm.length > 0) job.onPcm(pcm, sampleRate, span);
    if (!job.encodeMp3 || !job.encoder) return;
    for (let start = 0; start < pcm.length && !job.cancelled; start += ENCODE_SLICE_SAMPLES) {
      emitChunk(job, job.encoder.encodeBuffer(pcm.subarray(start, start + ENCODE_SLICE_SAMPLES)));
    }
  };

  const failPending = (reason: string) => {
    const error = new Error(reason);
    if (readyReject) {
      const reject = readyReject;
      readyResolve = null;
      readyReject = null;
      reject(error);
    }
    if (activeJob) {
      const job = activeJob;
      activeJob = null;
      job.reject(error);
    }
  };

  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    let message: WorkerMessage;
    try {
      message = JSON.parse(line) as WorkerMessage;
    } catch {
      return;
    }
    if (message.type === "ready") {
      if (message.ok) {
        sampleRate = message.sample_rate ?? 24000;
        const resolve = readyResolve;
        readyResolve = null;
        readyReject = null;
        resolve?.();
      } else {
        failPending(message.error || "Phonon worker failed to start.");
      }
      return;
    }
    const job = activeJob;
    if (!job || message.id !== job.id) return;
    if (message.type === "pcm") {
      const raw = Buffer.from(message.b64, "base64");
      const aligned = new ArrayBuffer(raw.byteLength);
      new Uint8Array(aligned).set(raw);
      emitSamples(job, new Float32Array(aligned), { start: message.start, end: message.end });
      return;
    }
    if (message.type === "done") {
      activeJob = null;
      if (!message.ok && !job.cancelled) {
        job.reject(new Error(message.error || "Phonon synthesis failed."));
        return;
      }
      if (!job.cancelled && job.limiter) {
        const tail = pcm16Mono(job.limiter.flush(), 1);
        if (tail.length > 0 && !job.encodeMp3) {
          job.onPcm(tail, sampleRate, job.lastSpan);
        }
        if (job.encodeMp3 && job.encoder) {
          for (let start = 0; start < tail.length; start += ENCODE_SLICE_SAMPLES) {
            emitChunk(
              job,
              job.encoder.encodeBuffer(tail.subarray(start, start + ENCODE_SLICE_SAMPLES)),
            );
          }
          emitChunk(job, job.encoder.flush());
        }
      }
      job.resolve();
    }
  });

  child.on("error", (error) => {
    alive = false;
    failPending(`Phonon worker error: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    alive = false;
    const detail = stderrTail.trim().split("\n").at(-1);
    failPending(
      `Phonon worker exited (${signal ?? code ?? "unknown"})${detail ? `: ${detail}` : ""}`,
    );
  });

  const dispose = async () => {
    if (!alive) return;
    alive = false;
    try {
      child.stdin.write(`${JSON.stringify({ kind: "quit" })}\n`);
      child.stdin.end();
    } catch {
      // Ignore broken pipe during teardown.
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  if (options.signal) {
    if (options.signal.aborted) {
      await dispose();
      throw new Error("Phonon worker aborted before start.");
    }
    options.signal.addEventListener(
      "abort",
      () => {
        void dispose();
      },
      { once: true },
    );
  }

  await readyPromise;

  return {
    get alive() {
      return alive;
    },
    stream: async (request, onChunk, onPcm) => {
      if (!alive) throw new Error("Phonon worker is not running.");
      // Voice calls stream raw PCM and never need the MP3 encoder.
      if (request.encodeMp3 !== false) await ensureLame();
      return await new Promise<void>((resolve, reject) => {
        if (!alive) {
          reject(new Error("Phonon worker is not running."));
          return;
        }
        const id = nextId++;
        activeJob = {
          id,
          encodeMp3: request.encodeMp3 !== false,
          cancelled: false,
          lastSpan: { start: 0, end: 0 },
          encoder: null,
          limiter: null,
          onChunk,
          onPcm,
          resolve,
          reject,
        };
        const payload = JSON.stringify({
          kind: "synthesize",
          id,
          voice: request.voice || PHONON_DEFAULT_VOICE,
          lines: request.lines,
        });
        child.stdin.write(`${payload}\n`, (error) => {
          if (error && activeJob?.id === id) {
            activeJob = null;
            reject(error);
          }
        });
      });
    },
    cancel: () => {
      if (!activeJob) return;
      activeJob.cancelled = true;
      try {
        child.stdin.write(`${JSON.stringify({ kind: "cancel", id: activeJob.id })}\n`);
      } catch {
        // Ignore broken pipe.
      }
    },
    dispose,
  };
}
