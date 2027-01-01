import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as NetAddress from "effect/net/NetAddress";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import {
  VOICE_CALL_FRAME_SAMPLES,
  VOICE_CALL_PATH,
  VoiceCallServerEvent,
} from "@t3tools/contracts/voiceCall";
import { runVoiceCallSocket } from "./voiceCallStream.ts";
import type { VoiceCallVadClient } from "./VoiceCallVad.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(VoiceCallServerEvent));

type WireFrame =
  | { readonly kind: "event"; readonly event: VoiceCallServerEvent }
  | { readonly kind: "pcm"; readonly bytes: Uint8Array };

function connectClient(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const queue: WireFrame[] = [];
  let waiter: ReturnType<typeof Promise.withResolvers<WireFrame>> | undefined;
  const push = (item: WireFrame) => {
    if (waiter) {
      const target = waiter;
      waiter = undefined;
      target.resolve(item);
    } else {
      queue.push(item);
    }
  };
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Voice call socket error")), {
      once: true,
    });
  });
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") push({ kind: "event", event: decodeEvent(data) });
    else if (data instanceof ArrayBuffer) push({ kind: "pcm", bytes: new Uint8Array(data) });
  });
  socket.addEventListener("close", () => waiter?.reject(new Error("Voice call socket closed")));
  return {
    socket,
    opened,
    next: () => {
      const item = queue.shift();
      if (item) return Promise.resolve(item);
      waiter = Promise.withResolvers<WireFrame>();
      return waiter.promise;
    },
  };
}

const makeFrameBytes = (amp: number) => {
  const pcm = new Int16Array(VOICE_CALL_FRAME_SAMPLES).fill(amp);
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
};

it.live("streams mic turns to transcripts and streams raw PCM for spoken clauses", () => {
  const routes = HttpRouter.add(
    "GET",
    VOICE_CALL_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      const vad: VoiceCallVadClient = {
        vadEngine: "silero",
        hasSmartTurn: true,
        scoreVad: async (frame) => {
          const sample = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getInt16(
            0,
            true,
          );
          return sample > 1000 ? 0.92 : 0.05;
        },
        scoreTurnFinished: async () => 0.95,
        reset: async () => undefined,
        dispose: () => undefined,
      };
      yield* runVoiceCallSocket({
        socket,
        speech: {
          prepareModel: Effect.void,
          transcribe: () => Effect.succeed("Run the unit tests"),
        },
        localSynthesis: {
          prepare: () => Effect.void,
          stream: () => Stream.empty,
          streamPcm: () =>
            Stream.make({
              pcm: new Int16Array([100, 200, 300, 400]),
              rate: 24_000,
            }),
        },
        home: "/tmp",
        stateDir: "/tmp",
        createVad: async () => vad,
      }).pipe(Effect.scoped);
      return HttpServerResponse.empty();
    }),
  );

  return Effect.gen(function* () {
    yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
    const server = yield* HttpServer.HttpServer;
    const address = server.address as NetAddress.InetAddress;
    const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
    const url = `ws://${host}:${address.port}${VOICE_CALL_PATH}`;

    yield* Effect.promise(async () => {
      const client = connectClient(url);
      await client.opened;
      client.socket.send(
        JSON.stringify({
          type: "start",
          options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          tts: { model: "phonon-4.5m-en-9voices", voice: "Tilly", speed: 1.5, language: "en" },
        }),
      );

      const ready = await client.next();
      expect(ready).toEqual({
        kind: "event",
        event: { type: "ready", smartTurn: true, vadEngine: "silero", ttsSampleRate: 24_000 },
      });

      // Speak 5 voiced frames, then 5 silent frames.
      for (let i = 0; i < 5; i += 1) client.socket.send(makeFrameBytes(8000));
      for (let i = 0; i < 5; i += 1) client.socket.send(makeFrameBytes(0));

      const events: VoiceCallServerEvent[] = [];
      for (let i = 0; i < 6; i += 1) {
        const msg = await client.next();
        if (msg.kind === "event") {
          events.push(msg.event);
          if (msg.event.type === "transcript") break;
        }
      }
      expect(events.some((e) => e.type === "vad" && e.speaking)).toBe(true);
      expect(events.at(-1)).toEqual({
        type: "transcript",
        text: "Run the unit tests",
        interrupted: false,
      });

      // Request streaming TTS PCM back.
      client.socket.send(
        JSON.stringify({ type: "speak", id: "clause-1", text: "Running them now." }),
      );
      const ttsStart = await client.next();
      const ttsPcm = await client.next();
      const ttsEnd = await client.next();
      expect(ttsStart).toEqual({
        kind: "event",
        event: { type: "tts_start", id: "clause-1", sampleRate: 24_000 },
      });
      expect(ttsPcm.kind).toBe("pcm");
      if (ttsPcm.kind === "pcm") {
        expect(ttsPcm.bytes.byteLength).toBe(8);
      }
      expect(ttsEnd).toEqual({ kind: "event", event: { type: "tts_end", id: "clause-1" } });

      client.socket.send(JSON.stringify({ type: "stop" }));
      client.socket.close();
    });
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});
