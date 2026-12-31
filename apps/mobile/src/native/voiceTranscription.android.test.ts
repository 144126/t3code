import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  transcribe: vi.fn<(id: number, uri: string) => Promise<string>>(),
  startLive: vi.fn<(id: number, uri: string) => Promise<string>>(),
  cancel: vi.fn<(id: number) => Promise<void>>(),
  LiveVoiceRecorder: class {
    readonly uri = "file:///live.pcm";
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get Version() {
      return 31;
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => mocks,
}));

import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../packages/client-runtime/src/voice-input/controller";

import { getLocalVoiceTranscriber } from "./voiceTranscription.android";

it.each([
  ["no-speech", /No speech was detected/],
  ["incomplete-audio", /complete recording/],
] as const)("keeps the draft and explains a failed recording: %s", async (code, expected) => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.cancel.mockResolvedValue(undefined);
  const rejection = Object.assign(new Error("Native SDK failure"), { code });
  mocks.startLive.mockRejectedValue(rejection);
  mocks.transcribe.mockRejectedValue(rejection);
  const transcriber = await getLocalVoiceTranscriber();
  const commit = vi.fn();
  const draft = {
    ownerKey: "acceptance:dictation",
    text: "Preserved draft.",
    selection: { start: 16, end: 16 },
    revision: 1,
  };
  const prepareToRecordAsync = vi.fn(async () => {});
  const controller = new VoiceInputController({
    recorder: {
      uri: "file:///acceptance.m4a",
      prepareToRecordAsync,
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => draft,
    commitDraft: commit,
    onStateChange: () => {},
  });
  await controller.start();
  await controller.stop();

  expect(controller.currentState).toMatchObject({ phase: "error" });
  expect(commit).not.toHaveBeenCalled();
  expect(draft.text).toBe("Preserved draft.");
  expect(controller.currentState.error).toMatch(expected);
  expect(prepareToRecordAsync).toHaveBeenCalledTimes(1);
});

it("hands a live recording to Peel and adds its text", async () => {
  vi.resetAllMocks();
  mocks.startLive.mockResolvedValue("Hey Peel.");
  const signal = new AbortController().signal;
  const prepared = await (await getLocalVoiceTranscriber())!.prepare({ signal });
  await expect(prepared.start!("file:///live.pcm", { signal })).resolves.toBe("Hey Peel.");
  expect(mocks.startLive).toHaveBeenCalledWith(expect.any(Number), "file:///live.pcm");
});
