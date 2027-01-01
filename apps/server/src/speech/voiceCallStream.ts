import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  VOICE_CALL_FRAME_BYTES,
  VOICE_CALL_MAX_CHUNK_BYTES,
  VOICE_CALL_MAX_COMMAND_BYTES,
  VOICE_CALL_PATH,
  VoiceCallClientCommand,
  type VoiceCallServerEvent,
  type VoiceCallTtsSettings,
} from "@t3tools/contracts/voiceCall";
import type { SpeechTranscriptionOptions } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechService from "./SpeechService.ts";
import { pcm16BytesToFloat32, VoiceCallTurnTracker } from "./VoiceCallTurns.ts";
import {
  createEnergyVadClient,
  createVoiceCallVadClient,
  type VoiceCallVadClient,
} from "./VoiceCallVad.ts";

const CALL_SOCKET_IDLE_TIMEOUT = "90 seconds";
const MAX_RECENT_SPOKEN_CHARS = 480;
const DEFAULT_TTS_SAMPLE_RATE = 24_000;

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(VoiceCallClientCommand));

class VoiceCallVadError extends Schema.TaggedError<VoiceCallVadError>()("VoiceCallVadError", {
  cause: Schema.Defect(),
}) {}

interface SpeakJob {
  readonly generation: number;
  readonly id: string;
  readonly text: string;
  readonly model: string;
  readonly voice: string;
  readonly speed: number;
  readonly language: string;
}

type OutboundFrame = string | Uint8Array;

function streamLocalPcm(
  local: Pick<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"], "stream" | "streamPcm">,
  job: SpeakJob,
) {
  // Client WSOLA applies playback speed so models with `appliesSpeed: true` never double-scale.
  const request = {
    text: job.text,
    model: job.model,
    voice: job.voice,
    speed: 1,
    language: job.language,
  };
  if (local.streamPcm) return local.streamPcm(request);
  return local.stream(request).pipe(
    Stream.filter(
      (
        part,
      ): part is {
        readonly pcm: Int16Array;
        readonly rate: number;
        readonly startSeconds: number;
        readonly span: { readonly start: number; readonly end: number };
      } => !(part instanceof Uint8Array) && "pcm" in part,
    ),
    Stream.map(({ pcm, rate }) => ({ pcm, rate })),
  );
}

/** Full-duplex voice call socket: streams mic PCM to VAD/STT and TTS PCM back to Web Audio. */
export const runVoiceCallSocket = Effect.fn("speech.runVoiceCallSocket")(function* (input: {
  readonly socket: Socket.Socket;
  readonly speech: Pick<SpeechService.SpeechService["Service"], "prepareModel" | "transcribe">;
  readonly localSynthesis: Pick<
    LocalSpeechSynthesis.LocalSpeechSynthesis["Service"],
    "prepare" | "stream" | "streamPcm"
  >;
  readonly home: string;
  readonly stateDir: string;
  readonly createVad?: typeof createVoiceCallVadClient;
}) {
  const { socket, speech, localSynthesis, home, stateDir } = input;
  const scope = yield* Scope.Scope;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const writer = yield* socket.writer;
  const outbound = yield* Queue.unbounded<OutboundFrame>();
  const enqueue = (frame: OutboundFrame) => {
    Queue.offerUnsafe(outbound, frame);
  };
  const sendEvent = (event: VoiceCallServerEvent) => enqueue(JSON.stringify(event));

  // Single outbound writer fiber guarantees strict ordering between JSON control frames and PCM chunks.
  yield* Effect.forever(
    Queue.take(outbound).pipe(Effect.flatMap((frame) => writer.write(frame))),
  ).pipe(Effect.ignore, Effect.forkIn(scope));

  let ended = false;
  let started = false;
  let assistantSpeaking = false;
  let transcriptionOptions: SpeechTranscriptionOptions | undefined;
  let ttsSettings: VoiceCallTtsSettings = {
    model: "",
    voice: "",
    speed: 1,
    language: "auto",
  };
  let recentSpoken = "";
  let vadClient: VoiceCallVadClient | undefined;
  let tracker: VoiceCallTurnTracker | undefined;
  let frameCarry = new Uint8Array(0);
  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Owned and aborted by the socket scope finalizer.
  const lifetime = new AbortController();

  let ttsGeneration = 0;
  let activeTtsFiber: Fiber.Fiber<void> | undefined;
  const ttsQueue = yield* Queue.unbounded<SpeakJob>();

  const cancelTts = Effect.fn("speech.voiceCall.cancelTts")(function* () {
    ttsGeneration += 1;
    recentSpoken = "";
    yield* Queue.clear(ttsQueue);
    const fiber = activeTtsFiber;
    activeTtsFiber = undefined;
    if (fiber) yield* Fiber.interrupt(fiber);
  });

  const cancelTtsSync = () => {
    runFork(cancelTts());
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      ended = true;
      lifetime.abort();
      tracker?.dispose();
      tracker = undefined;
      vadClient?.dispose();
      vadClient = undefined;
      yield* cancelTts();
    }),
  );

  // Single TTS worker fiber synthesizes queued clauses in order and stops immediately on cancel/barge-in.
  yield* Effect.forever(
    Effect.gen(function* () {
      const job = yield* Queue.take(ttsQueue);
      if (ended || job.generation !== ttsGeneration) return;
      const runJob = Effect.gen(function* () {
        let sentStart = false;
        yield* streamLocalPcm(localSynthesis, job).pipe(
          Stream.runForEach(({ pcm, rate }) =>
            Effect.sync(() => {
              if (ended || job.generation !== ttsGeneration || pcm.length === 0) return;
              if (!sentStart) {
                sentStart = true;
                sendEvent({ type: "tts_start", id: job.id, sampleRate: rate });
              }
              const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
              enqueue(bytes.slice());
            }),
          ),
        );
        if (!ended && job.generation === ttsGeneration) {
          if (!sentStart) {
            sendEvent({ type: "tts_start", id: job.id, sampleRate: DEFAULT_TTS_SAMPLE_RATE });
          }
          sendEvent({ type: "tts_end", id: job.id });
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (!ended && job.generation === ttsGeneration) {
              sendEvent({
                type: "tts_error",
                message: error instanceof Error ? error.message : "Could not synthesize speech.",
              });
            }
          }),
        ),
      );
      const fiber = yield* Effect.forkIn(runJob, scope);
      activeTtsFiber = fiber;
      yield* Fiber.await(fiber);
      if (activeTtsFiber === fiber) activeTtsFiber = undefined;
    }),
  ).pipe(Effect.forkIn(scope));

  const fail = Effect.fn("speech.voiceCall.fail")(function* (message: string) {
    if (ended) return;
    ended = true;
    sendEvent({ type: "error", message });
    yield* Effect.sleep("20 millis");
    yield* writer.write(new Socket.CloseEvent(1008, "Voice call ended")).pipe(Effect.ignore);
  });

  const handleBinary = Effect.fn("speech.voiceCall.handleBinary")(function* (chunk: Uint8Array) {
    if (!started || !vadClient || !tracker) return;
    if (chunk.byteLength > VOICE_CALL_MAX_CHUNK_BYTES) {
      return yield* fail("Voice call audio chunk is too large.");
    }
    const combined =
      frameCarry.byteLength === 0
        ? chunk
        : (() => {
            const merged = new Uint8Array(frameCarry.byteLength + chunk.byteLength);
            merged.set(frameCarry, 0);
            merged.set(chunk, frameCarry.byteLength);
            return merged;
          })();
    let offset = 0;
    while (offset + VOICE_CALL_FRAME_BYTES <= combined.byteLength) {
      const slice = combined.subarray(offset, offset + VOICE_CALL_FRAME_BYTES);
      offset += VOICE_CALL_FRAME_BYTES;
      const prob = yield* Effect.tryPromise({
        try: () => vadClient!.scoreVad(slice),
        catch: (cause) => new VoiceCallVadError({ cause }),
      }).pipe(
        Effect.catchTags({
          VoiceCallVadError: (error) =>
            Effect.logWarning("Voice call VAD worker failed mid-call; switching to energy VAD.", {
              error,
            }).pipe(
              Effect.andThen(
                Effect.promise(async () => {
                  vadClient?.dispose();
                  vadClient = createEnergyVadClient();
                  return vadClient.scoreVad(slice);
                }),
              ),
              Effect.orElseSucceed(() => 0),
            ),
        }),
      );
      tracker.pushFrame(pcm16BytesToFloat32(slice), prob, assistantSpeaking);
    }
    frameCarry = offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0);
  });

  const handleText = Effect.fn("speech.voiceCall.handleText")(function* (raw: string) {
    if (Buffer.byteLength(raw, "utf8") > VOICE_CALL_MAX_COMMAND_BYTES) {
      return yield* fail("Voice call command is too large.");
    }
    const command = yield* decodeCommand(raw);
    switch (command.type) {
      case "start": {
        if (started) return yield* fail("Voice call already started.");
        started = true;
        transcriptionOptions = command.options;
        ttsSettings = command.tts;
        // Pre-warm Peel STT and Phonon TTS in parallel with VAD loading.
        yield* speech.prepareModel.pipe(Effect.ignore, Effect.forkIn(scope));
        yield* localSynthesis.prepare(command.tts.model).pipe(Effect.ignore, Effect.forkIn(scope));
        const createVad = input.createVad ?? createVoiceCallVadClient;
        const loadedVad = yield* Effect.promise(() =>
          createVad({ home, stateDir, signal: lifetime.signal }),
        );
        if (ended) {
          loadedVad.dispose();
          return;
        }
        vadClient = loadedVad;
        tracker = new VoiceCallTurnTracker({
          hasSmartTurn: loadedVad.hasSmartTurn,
          transcribe: (pcm16Bytes) =>
            runPromise(speech.transcribe(pcm16Bytes, transcriptionOptions!, "pcm16")),
          isTurnFinished: (pcm16TailBytes) => loadedVad.scoreTurnFinished(pcm16TailBytes),
          getRecentSpokenText: () => recentSpoken,
          onSpeechStart: (bargeIn) => {
            if (!ended) sendEvent({ type: "vad", speaking: true, bargeIn });
          },
          onBargeInCommit: () => {
            if (ended) return;
            cancelTtsSync();
            assistantSpeaking = false;
            sendEvent({ type: "barge_in_commit" });
          },
          onBargeInResume: () => {
            if (!ended) {
              sendEvent({ type: "vad", speaking: false, bargeIn: false });
              sendEvent({ type: "barge_in_resume" });
            }
          },
          onTranscribing: () => {
            if (!ended) sendEvent({ type: "transcribing" });
          },
          onTurn: (text, interrupted) => {
            if (ended) return;
            sendEvent({ type: "vad", speaking: false, bargeIn: false });
            sendEvent({ type: "transcript", text, interrupted });
          },
          onError: (message) => {
            if (!ended) sendEvent({ type: "error", message });
          },
        });
        if (command.muted) tracker.setMuted(true);
        sendEvent({
          type: "ready",
          smartTurn: loadedVad.hasSmartTurn,
          vadEngine: loadedVad.vadEngine,
          ttsSampleRate: DEFAULT_TTS_SAMPLE_RATE,
        });
        return;
      }
      case "speak": {
        if (!started) return;
        recentSpoken = `${recentSpoken} ${command.text}`.slice(-MAX_RECENT_SPOKEN_CHARS);
        Queue.offerUnsafe(ttsQueue, {
          generation: ttsGeneration,
          id: command.id,
          text: command.text,
          model: command.model ?? ttsSettings.model,
          voice: command.voice ?? ttsSettings.voice,
          speed: ttsSettings.speed,
          language: command.language ?? ttsSettings.language,
        });
        return;
      }
      case "cancel_tts": {
        yield* cancelTts();
        assistantSpeaking = false;
        recentSpoken = "";
        return;
      }
      case "tts_settings": {
        ttsSettings = command.tts;
        yield* localSynthesis.prepare(command.tts.model).pipe(Effect.ignore, Effect.forkIn(scope));
        return;
      }
      case "playback_state": {
        assistantSpeaking = command.speaking;
        return;
      }
      case "mute": {
        tracker?.setMuted(command.muted);
        frameCarry = new Uint8Array(0);
        if (command.muted && vadClient) {
          yield* Effect.promise(() => vadClient!.reset());
        }
        return;
      }
      case "force_end_turn": {
        tracker?.forceEndTurn();
        return;
      }
      case "stop": {
        ended = true;
        yield* cancelTts();
        yield* writer.write(new Socket.CloseEvent(1000)).pipe(Effect.ignore);
        return;
      }
    }
  });

  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return (typeof data === "string" ? handleText(data) : handleBinary(data)).pipe(
      Effect.catch((cause) =>
        Effect.logError("voice call socket operation failed", { cause }).pipe(
          Effect.andThen(fail("Voice call failed. Please start the call again.")),
        ),
      ),
    );
  };

  const reader = yield* socket.reader;
  const activity = yield* Queue.sliding<void>(1);
  const idle = Effect.gen(function* () {
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(CALL_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isNone(heard)) return;
    }
  });
  const read = Effect.gen(function* () {
    const pending = yield* Queue.bounded<string | Uint8Array>(16);
    yield* Effect.forever(
      Queue.take(pending).pipe(
        Effect.flatMap(receive),
        Effect.andThen(Queue.offer(activity, undefined)),
      ),
    ).pipe(Effect.forkScoped);
    while (!ended) {
      const frames = yield* reader.pull;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), { discard: true });
    }
  });

  yield* Effect.raceFirst(read, idle).pipe(Effect.ignore);
});

export const voiceCallStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const speech = yield* SpeechService.SpeechService;
    const localSynthesis = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
    const config = yield* ServerConfig.ServerConfig;
    const home = yield* HostProcess.HomeDirectory;
    return HttpRouter.add(
      "GET",
      VOICE_CALL_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runVoiceCallSocket({
          socket,
          speech,
          localSynthesis,
          home,
          stateDir: config.stateDir,
        }).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
