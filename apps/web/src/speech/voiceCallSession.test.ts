import * as Effect from "effect/Effect";
import * as connection from "@t3tools/client-runtime/connection";
import * as runtime from "@t3tools/client-runtime/state/runtime";
import * as voiceInputRuntime from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import * as settings from "../hooks/useSettings";
import * as atomRegistry from "../rpc/atomRegistry";
import * as stateSession from "../state/session";
import * as threads from "../state/threads";
import * as browserMicrophones from "./browserMicrophones";
import * as readAloud from "./readAloud";
import * as runSpeechModule from "./runEnvironmentSpeech";
import type { VoiceCallStartTarget } from "./voiceCallSession";
import * as voiceInputSession from "./voiceInputSession";

function stubGlobal(name: string, value: unknown): Disposable {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  return {
    [Symbol.dispose]() {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    },
  };
}

const dictation = {
  owners: [] as string[],
  listeners: new Set<() => void>(),
  active: () => dictation.owners,
  setOwners(next: string[]) {
    dictation.owners = next;
    for (const listener of dictation.listeners) listener();
  },
  subscribe(listener: () => void) {
    dictation.listeners.add(listener);
    return () => {
      dictation.listeners.delete(listener);
    };
  },
};

const runAtomCommand = vi.fn(async (_registry: unknown, _command: unknown, _input: unknown) => ({
  _tag: "Success" as const,
}));
const VISIBLE_ITEMS_ATOM = {} as never;
const PENDING_REQUESTS_ATOM = {} as never;
const THREAD_SHELL_ATOM = {} as never;

const TEST_SETTINGS = {
  readAloud: {
    provider: "local",
    model: "phonon-4.5m-en-9voices",
    voice: "Tilly",
    speed: 1.5,
    language: "en",
    skipCodeBlocks: false,
  },
  speechCustomWords: [],
  speechLanguage: "auto",
  speechTranslateToEnglish: false,
  speechRemoveFillerWords: false,
  speechSilenceFiltering: true,
};

beforeAll(() => {
  vi.spyOn(connection, "setBackgroundUse").mockImplementation(() => {});
  vi.spyOn(voiceInputRuntime, "getEnvironmentVoiceCallStreamUrl").mockReturnValue(
    Effect.succeed("ws://call.test/ws/voice/call"),
  );
  vi.spyOn(stateSession, "readPreparedConnection").mockReturnValue({} as never);
  vi.spyOn(threads.environmentThreadDetails, "visibleTurnItemsAtom").mockReturnValue(
    VISIBLE_ITEMS_ATOM,
  );
  vi.spyOn(threads.environmentThreadDetails, "pendingRequestsAtom").mockReturnValue(
    PENDING_REQUESTS_ATOM,
  );
  vi.spyOn(threads.environmentThreadShells, "threadShellAtom").mockReturnValue(THREAD_SHELL_ATOM);
  vi.spyOn(atomRegistry.appAtomRegistry, "get").mockImplementation((atom: unknown) =>
    atom === VISIBLE_ITEMS_ATOM ? ([] as never) : (null as never),
  );
  vi.spyOn(atomRegistry.appAtomRegistry, "subscribe").mockReturnValue(() => {});
  vi.spyOn(settings, "getClientSettings").mockReturnValue(TEST_SETTINGS as never);
  vi.spyOn(settings, "readEnvironmentSettings").mockReturnValue({
    speechProjectCustomWords: [],
  } as never);
  vi.spyOn(settings, "updateClientSettings").mockResolvedValue(undefined as never);
  vi.spyOn(readAloud.readAloudController, "stop").mockImplementation(() => {});
  vi.spyOn(browserMicrophones, "chooseRecordingMicrophone").mockResolvedValue("mic-1");
  vi.spyOn(voiceInputSession, "activeVoiceInputOwnerKeys").mockImplementation(dictation.active);
  vi.spyOn(voiceInputSession, "subscribeVoiceInputActivity").mockImplementation(
    dictation.subscribe,
  );
  vi.spyOn(runtime, "runAtomCommand").mockImplementation(runAtomCommand as never);
  vi.spyOn(runSpeechModule, "runEnvironmentSpeech").mockResolvedValue(
    "ws://call.test/ws/voice/call",
  );
});

afterAll(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  const { voiceCallController } = await import("./voiceCallSession");
  for (const key of ["A", "B", "env-1:thread-a", "env-1:thread-b"]) {
    voiceCallController.stop(key);
    voiceCallController.dismissError(key);
  }
  dictation.setOwners([]);
});

class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  binaryType = "blob";
  readonly sent: Array<string | ArrayBuffer> = [];

  constructor(readonly url: string) {
    super();
    queueMicrotask(() => {
      if (this.readyState !== FakeSocket.CONNECTING) return;
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  emit(data: string | ArrayBuffer) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  binaryFrames(): ArrayBuffer[] {
    return this.sent.filter((item): item is ArrayBuffer => item instanceof ArrayBuffer);
  }

  commands(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === "string")
      .map((item) => JSON.parse(item) as Record<string, unknown>);
  }
}

function setupAudio() {
  const resources = new DisposableStack();
  const sockets: FakeSocket[] = [];
  const contexts: Array<{ state: string; close: () => Promise<void> }> = [];
  const trackStops: Array<ReturnType<typeof vi.fn>> = [];
  let capturePort: FakePort | null = null;
  let getUserMedia!: ReturnType<typeof vi.fn>;

  class FakeAudioContext {
    state = "suspended";
    readonly destination = {};
    readonly audioWorklet = { addModule: vi.fn(async () => {}) };

    constructor() {
      contexts.push(this);
    }

    createMediaStreamSource() {
      return { connect() {} };
    }

    async resume() {
      this.state = "running";
    }

    async close() {
      this.state = "closed";
    }
  }

  class FakeAudioWorkletNode {
    readonly port: FakePort = {
      onmessage: null,
      postMessage: () => {},
      close: () => {},
    };

    constructor(
      _context: FakeAudioContext,
      readonly name: string,
    ) {
      if (name === "t3-voice-call-capture") capturePort = this.port;
    }

    connect() {}
    disconnect() {}
  }

  class FakeWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }

  resources.use(stubGlobal("AudioContext", FakeAudioContext));
  resources.use(stubGlobal("AudioWorkletNode", FakeAudioWorkletNode));
  resources.use(stubGlobal("WebSocket", FakeWebSocket));

  getUserMedia = vi.fn(async () => {
    const stop = vi.fn();
    trackStops.push(stop);
    const track = {
      stop,
      getSettings: () => ({ echoCancellation: true }),
      addEventListener: vi.fn(),
    };
    return {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
  });
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
    writable: true,
  });
  resources.defer(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
    } else {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  return {
    sockets,
    contexts,
    trackStops,
    getUserMedia,
    emitCaptureFrame: (buffer = new ArrayBuffer(1024)) =>
      capturePort?.onmessage?.({ data: { kind: "frame", buffer } }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

type FakePort = {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: (data: unknown) => void;
  close: () => void;
};

function makeTarget(ownerKey: string): VoiceCallStartTarget {
  return {
    ownerKey,
    environmentId: "env-1" as EnvironmentId,
    threadId: ownerKey as ThreadId,
    isServerThread: true,
    draftId: null,
    threadTitle: `Thread ${ownerKey}`,
    runtimeMode: "approval-required",
    canSteer: () => true,
  };
}

it("shares one microphone across calls, mutes earlier calls, and fans out when several are unmuted", async () => {
  using audio = setupAudio();
  const { voiceCallController } = await import("./voiceCallSession");

  await voiceCallController.start(makeTarget("A"));
  const socketA = audio.sockets[0]!;
  socketA.emit(
    JSON.stringify({ type: "ready", smartTurn: true, vadEngine: "silero", ttsSampleRate: 24_000 }),
  );
  expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
  expect(voiceCallController.getSnapshots().map((s) => [s.ownerKey, s.muted])).toEqual([
    ["A", false],
  ]);

  audio.emitCaptureFrame();
  expect(socketA.binaryFrames()).toHaveLength(1);

  await voiceCallController.start(makeTarget("B"));
  const socketB = audio.sockets[1]!;
  socketB.emit(
    JSON.stringify({ type: "ready", smartTurn: true, vadEngine: "silero", ttsSampleRate: 24_000 }),
  );
  expect(audio.getUserMedia).toHaveBeenCalledTimes(1);
  expect(audio.contexts).toHaveLength(2);
  expect(voiceCallController.getSnapshots().map((s) => [s.ownerKey, s.muted])).toEqual([
    ["A", true],
    ["B", false],
  ]);
  expect(socketA.commands().at(-1)).toEqual({ type: "mute", muted: true });

  const aFramesBefore = socketA.binaryFrames().length;
  const bFramesBefore = socketB.binaryFrames().length;
  audio.emitCaptureFrame();
  expect(socketA.binaryFrames()).toHaveLength(aFramesBefore);
  expect(socketB.binaryFrames()).toHaveLength(bFramesBefore + 1);

  voiceCallController.toggleMute("A");
  expect(voiceCallController.getSnapshotForOwner("A").muted).toBe(false);
  expect(socketA.commands().at(-1)).toEqual({ type: "mute", muted: false });

  const aBeforeFanout = socketA.binaryFrames().length;
  const bBeforeFanout = socketB.binaryFrames().length;
  audio.emitCaptureFrame();
  expect(socketA.binaryFrames()).toHaveLength(aBeforeFanout + 1);
  expect(socketB.binaryFrames()).toHaveLength(bBeforeFanout + 1);

  voiceCallController.stop("B");
  expect(audio.trackStops[0]).not.toHaveBeenCalled();
  expect(voiceCallController.getSnapshots().map((s) => s.ownerKey)).toEqual(["A"]);
  voiceCallController.stop("A");
  expect(audio.trackStops[0]).toHaveBeenCalledTimes(1);
});

it("mutes calls for dictation, lets dictation-time unmute route audio, and drops same-thread call turns", async () => {
  using audio = setupAudio();
  const { voiceCallController } = await import("./voiceCallSession");
  const keyA = "env-1:thread-a";
  const keyB = "env-1:thread-b";

  await voiceCallController.start(makeTarget(keyA));
  await voiceCallController.start(makeTarget(keyB));
  const socketA = audio.sockets[0]!;
  const socketB = audio.sockets[1]!;
  for (const socket of [socketA, socketB]) {
    socket.emit(
      JSON.stringify({
        type: "ready",
        smartTurn: true,
        vadEngine: "silero",
        ttsSampleRate: 24_000,
      }),
    );
  }
  // B is unmuted by default; unmute A too before dictation starts.
  voiceCallController.toggleMute(keyA);
  expect(voiceCallController.getSnapshotForOwner(keyA).muted).toBe(false);

  dictation.setOwners([keyA]);
  expect(voiceCallController.getSnapshotForOwner(keyA).muted).toBe(true);
  expect(voiceCallController.getSnapshotForOwner(keyA).dictationHeld).toBe(true);
  expect(voiceCallController.getSnapshotForOwner(keyB).muted).toBe(true);
  expect(voiceCallController.getSnapshotForOwner(keyB).dictationHeld).toBe(false);

  // Same-thread call hears audio while dictating, but its transcript must not send a turn.
  voiceCallController.toggleMute(keyA);
  expect(voiceCallController.getSnapshotForOwner(keyA).muted).toBe(false);
  const framesBefore = socketA.binaryFrames().length;
  audio.emitCaptureFrame();
  expect(socketA.binaryFrames()).toHaveLength(framesBefore + 1);
  expect(socketB.binaryFrames()).toHaveLength(0);

  runAtomCommand.mockClear();
  socketA.emit(JSON.stringify({ type: "transcript", text: "hello", interrupted: false }));
  expect(runAtomCommand).not.toHaveBeenCalled();
  expect(voiceCallController.getSnapshotForOwner(keyA).lastHeardText).toBeNull();

  // Another-thread call can be unmuted during dictation and still dispatches normally.
  voiceCallController.toggleMute(keyB);
  socketB.emit(JSON.stringify({ type: "transcript", text: "other thread", interrupted: false }));
  await vi.waitFor(() => expect(runAtomCommand).toHaveBeenCalledTimes(1));
  expect(runAtomCommand.mock.calls[0]?.[2]).toMatchObject({
    input: { threadId: "env-1:thread-b" },
  });
  const dispatched = runAtomCommand.mock.calls[0]![2] as {
    input: { message: { text: string } };
  };
  expect(dispatched.input.message.text).toContain("other thread");

  const aCommandsBefore = socketA.commands().length;
  dictation.setOwners([]);
  expect(voiceCallController.getSnapshotForOwner(keyA).muted).toBe(false);
  // B was muted by dictation and never touched by hand, so it restores to unmuted.
  expect(voiceCallController.getSnapshotForOwner(keyB).muted).toBe(false);
  // A heard dictation audio while held, so its server turn state is reset.
  expect(socketA.commands().slice(aCommandsBefore)).toEqual([
    { type: "mute", muted: true },
    { type: "mute", muted: false },
  ]);

  voiceCallController.stop(keyA);
  voiceCallController.stop(keyB);
});

it("removes one call when its socket closes without touching the others", async () => {
  using audio = setupAudio();
  const { voiceCallController } = await import("./voiceCallSession");

  await voiceCallController.start(makeTarget("A"));
  await voiceCallController.start(makeTarget("B"));
  const socketA = audio.sockets[0]!;
  const socketB = audio.sockets[1]!;
  for (const socket of [socketA, socketB]) {
    socket.emit(
      JSON.stringify({
        type: "ready",
        smartTurn: true,
        vadEngine: "silero",
        ttsSampleRate: 24_000,
      }),
    );
  }

  socketA.close();
  expect(voiceCallController.getSnapshots().map((s) => s.ownerKey)).toEqual(["B"]);
  expect(voiceCallController.getSnapshotForOwner("A").status).toBe("idle");
  expect(voiceCallController.getSnapshotForOwner("B").status).toBe("listening");

  voiceCallController.stop("B");
});

it("starts a new call live while dictation is already active and keeps errors per thread", async () => {
  using audio = setupAudio();
  const { voiceCallController } = await import("./voiceCallSession");
  const keyA = "env-1:thread-a";
  const keyB = "env-1:thread-b";

  dictation.setOwners([keyA]);
  await voiceCallController.start(makeTarget(keyB));
  const socketB = audio.sockets[0]!;
  socketB.emit(
    JSON.stringify({ type: "ready", smartTurn: true, vadEngine: "silero", ttsSampleRate: 24_000 }),
  );
  expect(voiceCallController.getSnapshotForOwner(keyB).muted).toBe(false);

  await voiceCallController.start(makeTarget(keyA));
  const socketA = audio.sockets[1]!;
  expect(socketA.commands().find((command) => command.type === "start")).toMatchObject({
    type: "start",
    muted: false,
  });
  expect(voiceCallController.getSnapshotForOwner(keyB).muted).toBe(true);
  expect(voiceCallController.getSnapshotForOwner(keyA).dictationHeld).toBe(true);

  socketA.emit(
    JSON.stringify({ type: "ready", smartTurn: true, vadEngine: "silero", ttsSampleRate: 24_000 }),
  );
  socketB.emit(JSON.stringify({ type: "error", message: "Call B dropped." }));
  expect(voiceCallController.getSnapshotForOwner(keyB).status).toBe("error");
  expect(voiceCallController.getSnapshotForOwner(keyA).status).toBe("listening");
  expect(voiceCallController.getSnapshots().map((s) => s.ownerKey)).toEqual([keyA]);

  voiceCallController.dismissError(keyB);
  expect(voiceCallController.getSnapshotForOwner(keyB).status).toBe("idle");

  dictation.setOwners([]);
  voiceCallController.stop(keyA);
});
