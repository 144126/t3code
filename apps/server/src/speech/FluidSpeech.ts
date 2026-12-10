// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - the Fluid worker is a killable child process outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SpeechStreamText } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { createSpeechAudio } from "./audio.ts";

export const FLUID_SPEECH_MODEL_ID = "fluid-speech-pro";
const MAX_AUDIO_MS = 5 * 60 * 1000;
const FRAME_SAMPLES = 512;

export function isFluidSpeechModel(model: { readonly id: string }): boolean {
  return model.id === FLUID_SPEECH_MODEL_ID;
}

export function fluidModelDirectory(home: string): string {
  return (
    process.env.T3_FLUID_MODEL_DIR?.trim() || NodePath.join(home, "models", "fluid-speech-pro")
  );
}

export function resolveFluidPython(home: string): string {
  const configured = process.env.T3_FLUID_PYTHON?.trim();
  if (configured) return configured;
  const voice = [
    NodePath.join(home, ".venvs", "voice", "bin", "python"),
    NodePath.join(home, ".venvs", "voice", "Scripts", "python.exe"),
  ].find((candidate) => NodeFS.existsSync(candidate));
  return voice ?? (HostProcess.Platform.defaultValue() === "win32" ? "python" : "python3");
}

export function fluidModelReady(directory: string): boolean {
  try {
    return (
      NodeFS.existsSync(NodePath.join(directory, "config.json")) &&
      NodeFS.readdirSync(directory).some((name) => name.endsWith(".onnx"))
    );
  } catch {
    return false;
  }
}

const sizes = new Map<string, number>();
export function fluidModelSize(directory: string): number {
  const cached = sizes.get(directory);
  if (cached !== undefined) return cached;
  let total = 0;
  const pending = [directory];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    try {
      for (const item of NodeFS.readdirSync(entry, { withFileTypes: true })) {
        const file = NodePath.join(entry, item.name);
        if (item.isDirectory()) pending.push(file);
        else if (item.isFile()) total += NodeFS.statSync(file).size;
      }
    } catch {
      // A missing or unreadable model folder reports no size.
    }
  }
  sizes.set(directory, total);
  return total;
}

let pythonProbe: { python: string; problem: string | null } | undefined;
/** Checks once per Python whether the Fluid runtime can actually import its packages. */
export function fluidPythonProblem(home: string): string | null {
  const python = resolveFluidPython(home);
  if (pythonProbe?.python === python) return pythonProbe.problem;
  const result = NodeChildProcess.spawnSync(python, ["-c", "import onnx_asr, numpy"], {
    timeout: 20_000,
    encoding: "utf8",
  });
  const stderr =
    typeof result.stderr === "string" ? result.stderr : (result.stderr?.toString() ?? "");
  const detail = (stderr || result.error?.message || "").trim().split("\n").at(-1);
  const problem =
    result.status === 0
      ? null
      : `Fluid Speech needs Python with onnx-asr and numpy (${python}${detail ? `: ${detail}` : ""}). Install them or set T3_FLUID_PYTHON.`;
  pythonProbe = { python, problem };
  return problem;
}

// Long-lived worker: the 800 MB ONNX model loads once and stays warm across recordings.
const PYTHON_WORKER = String.raw`
import base64, json, os, sys
try:
    import numpy as np
except Exception as error:
    np, NUMPY_ERROR = None, error

D = os.environ["T3_FLUID_MODEL_DIR"]
_model = None

def pieces(x):
    at, F = 0, 320
    while len(x) - at > 25 * 16000:
        e = x[at + 15 * 16000 : at + 25 * 16000].astype(np.float32) ** 2
        e = e[: len(e) // F * F].reshape(-1, F).sum(1)
        cut = at + 15 * 16000 + int(e.argmin()) * F + F // 2
        yield x[at:cut]
        at = cut
    yield x[at:]

def model():
    global _model
    if _model is None:
        if np is None:
            raise RuntimeError(f"Fluid Speech needs numpy for {sys.executable}: {NUMPY_ERROR}")
        try:
            import onnx_asr, onnxruntime as ort
        except Exception as error:
            raise RuntimeError(f"onnx-asr is not installed for {sys.executable}: {error}. Install onnx-asr and numpy, or set T3_FLUID_PYTHON.") from error
        if not os.path.isfile(os.path.join(D, "config.json")):
            raise RuntimeError(f"Fluid Speech Pro is not installed at {D}.")
        so = ort.SessionOptions()
        so.intra_op_num_threads = 4
        _model = onnx_asr.load_model("nemo-parakeet-tdt-0.6b-v3", D, quantization="int8", sess_options=so)
    return _model

def transcribe(pcm):
    m = model()
    one = lambda p: m.recognize(p.astype(np.float32) / 32768, sample_rate=16000).strip()
    return " ".join(w for w in (one(p) for p in pieces(pcm) if len(p) >= 1600) if w)

def reply(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    try:
        message = json.loads(line)
        if message.get("shutdown"):
            break
        if message.get("warm"):
            model()
            reply({"ok": True, "text": ""})
            continue
        raw = np.frombuffer(base64.b64decode(message["pcm"]), np.float32)
        pcm = np.clip(np.round(raw * 32768), -32768, 32767).astype(np.int16)
        reply({"ok": True, "text": transcribe(pcm)})
    except Exception as error:
        reply({"ok": False, "error": f"{type(error).__name__}: {error}"})
`;

type Reply = { readonly ok: boolean; readonly text?: string; readonly error?: string };

class FluidWorker {
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  private readonly waiting: Array<PromiseWithResolvers<Reply>> = [];
  private readonly queue = { current: Promise.resolve() as Promise<unknown> };
  private buffer = "";
  private stderr = "";
  private failure: Error | undefined;

  constructor(python: string, modelDirectory: string) {
    this.child = NodeChildProcess.spawn(python, ["-u", "-c", PYTHON_WORKER], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, T3_FLUID_MODEL_DIR: modelDirectory, PYTHONUNBUFFERED: "1" },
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
    this.child.on("exit", (code, signal) =>
      this.fail(
        new Error(
          `Fluid speech process exited (${signal ?? code}).${this.stderr.trim() ? ` ${this.stderr.trim().split("\n").at(-1)}` : ""}`,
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
        // Library noise on stdout is not part of the worker protocol.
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

  private serialized(run: () => Promise<string>): Promise<string> {
    const next = this.queue.current.then(run);
    this.queue.current = next.catch(() => undefined);
    return next;
  }

  warm(): Promise<void> {
    return this.serialized(() => this.text({ warm: true }));
  }

  transcribe(pcm: Float32Array): Promise<string> {
    const audio = Buffer.from(pcm.buffer as ArrayBuffer, pcm.byteOffset, pcm.byteLength);
    return this.serialized(() => this.text({ pcm: audio.toString("base64") }));
  }

  private async text(message: object): Promise<string> {
    const reply = await this.request(message);
    if (!reply.ok) throw new Error(reply.error ?? "Fluid speech failed.");
    return reply.text ?? "";
  }

  dispose(): void {
    this.fail(new Error("Fluid speech process stopped."));
    this.child.kill("SIGKILL");
  }
}

export type FluidSpeechModel = {
  readonly backend: string;
  readonly languages: readonly string[];
  readonly supportsStreaming: boolean;
  readonly supportsLongForm: boolean;
  readonly supportsTranslation: boolean;
  readonly supportsVocabulary: boolean;
  readonly begin: (options: unknown, filterSilence: boolean, vadPath?: string) => Promise<void>;
  readonly feed: (
    pcm: Float32Array,
  ) => Promise<{ readonly revision: number; readonly text: SpeechStreamText | null }>;
  readonly finish: () => Promise<string>;
  readonly reset: () => Promise<void>;
  readonly transcribe: (
    pcm: Float32Array,
    options: unknown,
    filterSilence: boolean,
    vadPath?: string,
  ) => Promise<{ readonly text: string }>;
  readonly dispose: () => Promise<void>;
};

export async function loadFluidSpeechModel(input: {
  readonly modelDirectory: string;
  readonly python: string;
}): Promise<FluidSpeechModel> {
  if (!fluidModelReady(input.modelDirectory))
    throw new Error(`Fluid Speech Pro is not installed at ${input.modelDirectory}.`);
  const worker = new FluidWorker(input.python, input.modelDirectory);
  await worker.warm();
  let audio: ReturnType<typeof createSpeechAudio> | undefined;
  let texts: string[] = [];
  let scored = 0;
  let revision = 0;

  const score = (final: boolean) => {
    if (!audio) return;
    const frames = audio.samples() / FRAME_SAMPLES;
    const count = final ? Math.ceil(frames) : Math.floor(frames);
    if (count > scored) audio.score(scored, new Array(count - scored).fill(1));
    scored = count;
  };
  const decode = async (final: boolean): Promise<SpeechStreamText | null> => {
    if (!audio) return null;
    const chunks = audio.take(final);
    for (const chunk of chunks) if (chunk.length) texts.push(await worker.transcribe(chunk));
    return chunks.length ? { committed: texts.join(" ").trim(), tentative: "" } : null;
  };
  const open = () => {
    const stream = createSpeechAudio({
      frameSamples: FRAME_SAMPLES,
      filterSilence: false,
      nativeStreaming: false,
      longForm: false,
      maxAudioMs: MAX_AUDIO_MS,
    });
    audio = stream;
    texts = [];
    scored = 0;
    revision = 0;
    return stream;
  };
  const close = () => {
    audio = undefined;
    texts = [];
    scored = 0;
  };

  return {
    backend: "CPU",
    languages: ["en"],
    supportsStreaming: false,
    supportsLongForm: true,
    supportsTranslation: false,
    supportsVocabulary: false,
    begin: async () => open(),
    feed: async (pcm) => {
      if (!audio) throw new Error("Fluid speech stream is not ready.");
      audio.append(pcm);
      score(false);
      return { revision: ++revision, text: await decode(false) };
    },
    finish: async () => {
      score(true);
      const last = await decode(true);
      const text = last?.committed ?? texts.join(" ").trim();
      close();
      return text;
    },
    reset: async () => close(),
    transcribe: async (pcm) => {
      const stream = open();
      stream.append(pcm);
      score(true);
      const result = await decode(true);
      close();
      return { text: result?.committed ?? "" };
    },
    dispose: async () => {
      close();
      worker.dispose();
    },
  };
}
