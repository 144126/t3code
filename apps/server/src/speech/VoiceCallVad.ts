// oxlint-disable effecttsgo/node-builtin-import -- the VAD/turn worker is a killable Python child process outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

export function resolveVoiceCallPython(home: string): string {
  const configured = process.env.T3_VOICE_CALL_PYTHON?.trim() || process.env.T3_PEEL_PYTHON?.trim();
  if (configured) return configured;
  const voice = [
    NodePath.join(home, ".venvs", "voice", "bin", "python"),
    NodePath.join(home, ".venvs", "voice", "Scripts", "python.exe"),
  ].find((candidate) => NodeFS.existsSync(candidate));
  return voice ?? (HostProcess.Platform.defaultValue() === "win32" ? "python" : "python3");
}

function firstExistingFile(candidates: ReadonlyArray<string | undefined>): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    try {
      if (NodeFS.statSync(trimmed).isFile()) return trimmed;
    } catch {
      // Try next path.
    }
  }
  return null;
}

export function resolveSileroVadPath(home: string, stateDir: string): string | null {
  return firstExistingFile([
    process.env.T3_VOICE_CALL_SILERO_PATH,
    NodePath.join(stateDir, "speech", "live", "silero-vad.onnx"),
    NodePath.join(home, ".local", "share", "voice", "silero_vad.onnx"),
    NodePath.join(home, "models", "live", "silero-vad.onnx"),
    NodePath.join(home, "models", "tinyasr", "silero_vad.onnx"),
  ]);
}

export function resolveSmartTurnPath(home: string, stateDir: string): string | null {
  return firstExistingFile([
    process.env.T3_VOICE_CALL_SMART_TURN_PATH,
    NodePath.join(stateDir, "speech", "live", "smart-turn.onnx"),
    NodePath.join(home, "models", "live", "smart-turn.onnx"),
  ]);
}

// Persistent lightweight worker: runs Silero VAD v5 (~0.16 ms/frame) and Smart Turn v3.2 (~59 ms/check).
const PYTHON_VAD_TURN_WORKER = String.raw`
import base64, json, os, sys

_proto_fd = os.dup(1)
os.dup2(2, 1)
PROTO = os.fdopen(_proto_fd, "w", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr

def send(obj):
    PROTO.write(json.dumps(obj, separators=(",", ":")) + "\n")
    PROTO.flush()

try:
    import numpy as np
    import onnxruntime as ort
except Exception as error:
    send({"type": "ready", "ok": False, "error": f"Voice call VAD needs numpy and onnxruntime: {error}"})
    sys.exit(1)

SILERO_PATH = os.environ.get("T3_SILERO_VAD_PATH", "").strip()
SMART_TURN_PATH = os.environ.get("T3_SMART_TURN_PATH", "").strip()

vad_session = None
vad_state = None
vad_ctx = None
vad_sr = np.array(16000, dtype=np.int64)

if SILERO_PATH and os.path.isfile(SILERO_PATH):
    try:
        so = ort.SessionOptions()
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        vad_session = ort.InferenceSession(SILERO_PATH, so, providers=["CPUExecutionProvider"])
        vad_state = np.zeros((2, 1, 128), dtype=np.float32)
        vad_ctx = np.zeros((1, 64), dtype=np.float32)
    except Exception as error:
        sys.stderr.write(f"Failed to load Silero VAD: {error}\n")
        vad_session = None

turn_session = None
turn_input_name = None

def _build_mel_filters(sr=16000, n_fft=400, n_mels=80):
    def to_mel(hz):
        return hz * 3.0 / 200.0 if hz < 1000.0 else 15.0 + np.log(hz / 1000.0) * 27.0 / np.log(6.4)
    def to_hz(m):
        return m * 200.0 / 3.0 if m < 15.0 else 1000.0 * np.exp((m - 15.0) * np.log(6.4) / 27.0)
    edges = np.array([to_hz(to_mel(sr / 2.0) * i / (n_mels + 1)) for i in range(n_mels + 2)], dtype=np.float64)
    freqs = np.arange(n_fft // 2 + 1, dtype=np.float64) * sr / n_fft
    filters = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(n_mels):
        left, center, right = edges[m], edges[m + 1], edges[m + 2]
        slope = np.minimum((freqs - left) / (center - left), (right - freqs) / (right - center))
        filters[m] = np.maximum(0.0, slope) * 2.0 / (right - left)
    return filters

WHISPER_WIN = np.hanning(401)[:-1].astype(np.float32)
WHISPER_FILTERS = _build_mel_filters()

def _whisper_features(audio):
    samples = 8 * 16000
    a = audio[-samples:]
    if len(a) < samples:
        a = np.concatenate([np.zeros(samples - len(a), dtype=np.float32), a])
    mean = float(a.mean())
    std = float(np.sqrt(np.mean((a - mean) ** 2) + 1e-7))
    a = (a - mean) / std
    padded = np.pad(a, (200, 200), mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, 400)[::160][:800]
    spec = np.fft.rfft(frames * WHISPER_WIN, axis=1)
    power = (spec.real ** 2 + spec.imag ** 2).astype(np.float32)
    mel = WHISPER_FILTERS @ power.T
    log_spec = np.log10(np.maximum(mel, 1e-10))
    log_spec = np.maximum(log_spec, log_spec.max() - 8.0)
    return ((log_spec + 4.0) / 4.0)[None, :, :]

if SMART_TURN_PATH and os.path.isfile(SMART_TURN_PATH):
    try:
        so2 = ort.SessionOptions()
        so2.intra_op_num_threads = 2
        so2.inter_op_num_threads = 1
        turn_session = ort.InferenceSession(SMART_TURN_PATH, so2, providers=["CPUExecutionProvider"])
        turn_input_name = turn_session.get_inputs()[0].name
    except Exception as error:
        sys.stderr.write(f"Failed to load Smart Turn: {error}\n")
        turn_session = None

send({
    "type": "ready",
    "ok": True,
    "silero": vad_session is not None,
    "smart_turn": turn_session is not None,
})

def reset_vad():
    global vad_state, vad_ctx
    if vad_session is not None:
        vad_state = np.zeros((2, 1, 128), dtype=np.float32)
        vad_ctx = np.zeros((1, 64), dtype=np.float32)

def run_vad(pcm_bytes):
    global vad_state, vad_ctx
    x = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) / 32768.0
    if x.size == 0:
        return 0.0
    if vad_session is None:
        rms = float(np.sqrt(np.mean(x * x)))
        return min(1.0, max(0.0, (rms - 0.012) / 0.04))
    if x.size < 512:
        x = np.pad(x, (0, 512 - x.size))
    elif x.size > 512:
        x = x[:512]
    row = x[None, :]
    out, vad_state = vad_session.run(
        None,
        {"input": np.concatenate([vad_ctx, row], axis=1), "state": vad_state, "sr": vad_sr},
    )
    vad_ctx = row[:, -64:]
    return float(out[0][0])

def run_turn(pcm_bytes):
    if turn_session is None:
        return 1.0
    x = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) / 32768.0
    if x.size == 0:
        return 1.0
    feat = _whisper_features(x)
    out = turn_session.run(None, {turn_input_name: feat})
    return float(np.ravel(out[0])[0])

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        msg = json.loads(raw)
        kind = msg.get("kind")
        req_id = msg.get("id")
        if kind == "quit":
            break
        if kind == "reset":
            reset_vad()
            send({"type": "ack", "id": req_id})
        elif kind == "vad":
            prob = run_vad(base64.b64decode(msg["pcm"]))
            send({"type": "vad", "id": req_id, "prob": prob})
        elif kind == "turn":
            prob = run_turn(base64.b64decode(msg["pcm"]))
            send({"type": "turn", "id": req_id, "prob": prob})
        else:
            send({"type": "error", "id": req_id, "error": f"Unknown command: {kind}"})
    except Exception as error:
        send({"type": "error", "id": msg.get("id") if isinstance(msg, dict) else None, "error": str(error)})
`;

export interface VoiceCallVadClient {
  readonly vadEngine: "silero" | "energy";
  readonly hasSmartTurn: boolean;
  readonly scoreVad: (pcm16Frame: Uint8Array) => Promise<number>;
  readonly scoreTurnFinished: (pcm16Tail: Uint8Array) => Promise<number>;
  readonly reset: () => Promise<void>;
  readonly dispose: () => void;
}

/** Energy-only fallback when Python/onnxruntime/Silero are unavailable. */
export function createEnergyVadClient(): VoiceCallVadClient {
  return {
    vadEngine: "energy",
    hasSmartTurn: false,
    scoreVad: async (pcm16Frame) => {
      const view = new DataView(pcm16Frame.buffer, pcm16Frame.byteOffset, pcm16Frame.byteLength);
      const count = Math.floor(pcm16Frame.byteLength / 2);
      if (count === 0) return 0;
      let energy = 0;
      for (let i = 0; i < count; i += 1) {
        const sample = view.getInt16(i * 2, true) / 32768;
        energy += sample * sample;
      }
      const rms = Math.sqrt(energy / count);
      return Math.min(1, Math.max(0, (rms - 0.015) / 0.045));
    },
    scoreTurnFinished: async () => 1,
    reset: async () => undefined,
    dispose: () => undefined,
  };
}

type WorkerResponse =
  | {
      readonly type: "ready";
      readonly ok: boolean;
      readonly silero?: boolean;
      readonly smart_turn?: boolean;
      readonly error?: string;
    }
  | { readonly type: "vad"; readonly id: number; readonly prob: number }
  | { readonly type: "turn"; readonly id: number; readonly prob: number }
  | { readonly type: "ack"; readonly id: number }
  | { readonly type: "error"; readonly id: number | null; readonly error: string };

export async function createVoiceCallVadClient(input: {
  readonly home: string;
  readonly stateDir: string;
  readonly signal?: AbortSignal;
}): Promise<VoiceCallVadClient> {
  const sileroPath = resolveSileroVadPath(input.home, input.stateDir);
  const smartTurnPath = resolveSmartTurnPath(input.home, input.stateDir);
  if (!sileroPath && !smartTurnPath) {
    return createEnergyVadClient();
  }
  const python = resolveVoiceCallPython(input.home);
  const child = NodeChildProcess.spawn(python, ["-u", "-c", PYTHON_VAD_TURN_WORKER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      T3_SILERO_VAD_PATH: sileroPath ?? "",
      T3_SMART_TURN_PATH: smartTurnPath ?? "",
      PYTHONUNBUFFERED: "1",
    },
  });

  let alive = true;
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, PromiseWithResolvers<WorkerResponse>>();
  const ready = Promise.withResolvers<{ readonly silero: boolean; readonly smartTurn: boolean }>();

  const failAll = (error: Error) => {
    alive = false;
    ready.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let parsed: WorkerResponse;
      try {
        parsed = JSON.parse(line) as WorkerResponse;
      } catch {
        continue;
      }
      if (parsed.type === "ready") {
        if (parsed.ok) {
          ready.resolve({
            silero: Boolean(parsed.silero),
            smartTurn: Boolean(parsed.smart_turn),
          });
        } else {
          failAll(new Error(parsed.error || "VAD worker failed to start."));
        }
        continue;
      }
      if (parsed.id !== null) {
        const waiter = pending.get(parsed.id);
        if (waiter) {
          pending.delete(parsed.id);
          if (parsed.type === "error") waiter.reject(new Error(parsed.error));
          else waiter.resolve(parsed);
        }
      }
    }
  });

  child.on("error", (error) => failAll(error));
  child.on("close", (code, signal) => failAll(new Error(`VAD worker exited (${signal ?? code}).`)));

  const dispose = () => {
    if (!alive) return;
    alive = false;
    try {
      child.stdin.write(`${JSON.stringify({ kind: "quit" })}\n`);
      child.stdin.end();
    } catch {
      // Ignore broken pipe.
    }
    child.kill("SIGKILL");
  };

  const onAbort = () => dispose();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let caps: { readonly silero: boolean; readonly smartTurn: boolean };
  try {
    caps = await ready.promise;
  } catch {
    dispose();
    return createEnergyVadClient();
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }

  const sendRequest = (payload: Record<string, unknown>): Promise<WorkerResponse> => {
    if (!alive) return Promise.reject(new Error("VAD worker stopped."));
    const id = nextId++;
    const waiter = Promise.withResolvers<WorkerResponse>();
    pending.set(id, waiter);
    child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
      if (error && pending.delete(id)) waiter.reject(error);
    });
    return waiter.promise;
  };

  return {
    vadEngine: caps.silero ? "silero" : "energy",
    hasSmartTurn: caps.smartTurn,
    scoreVad: async (pcm16Frame) => {
      const b64 = Buffer.from(
        pcm16Frame.buffer,
        pcm16Frame.byteOffset,
        pcm16Frame.byteLength,
      ).toString("base64");
      const res = await sendRequest({ kind: "vad", pcm: b64 });
      return res.type === "vad" ? res.prob : 0;
    },
    scoreTurnFinished: async (pcm16Tail) => {
      if (!caps.smartTurn) return 1;
      const b64 = Buffer.from(
        pcm16Tail.buffer,
        pcm16Tail.byteOffset,
        pcm16Tail.byteLength,
      ).toString("base64");
      const res = await sendRequest({ kind: "turn", pcm: b64 });
      return res.type === "turn" ? res.prob : 1;
    },
    reset: async () => {
      if (!alive) return;
      await sendRequest({ kind: "reset" }).catch(() => undefined);
    },
    dispose,
  };
}
