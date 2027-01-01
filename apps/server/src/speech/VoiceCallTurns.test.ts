import { VOICE_CALL_FRAME_SAMPLES } from "@t3tools/contracts/voiceCall";
import { describe, expect, it } from "vite-plus/test";
import { VoiceCallTurnTracker } from "./VoiceCallTurns.ts";

const frame = (value = 0.1) => new Float32Array(VOICE_CALL_FRAME_SAMPLES).fill(value);

const flushPromises = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe("VoiceCallTurnTracker", () => {
  it("completes a turn quickly once Smart Turn says finished", async () => {
    const events: string[] = [];
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: true,
      transcribe: async () => "Check the login tests",
      isTurnFinished: async () => 0.92,
      getRecentSpokenText: () => "",
      onSpeechStart: (bargeIn) => events.push(`start:${bargeIn}`),
      onBargeInCommit: () => events.push("commit"),
      onBargeInResume: () => events.push("resume"),
      onTranscribing: () => events.push("transcribing"),
      onTurn: (text, interrupted) => events.push(`turn:${interrupted}:${text}`),
      onError: (msg) => events.push(`error:${msg}`),
    });

    for (let i = 0; i < 6; i += 1) tracker.pushFrame(frame(0.2), 0.9, false);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, false);
    await flushPromises();

    expect(events).toContain("start:false");
    expect(events).toContain("turn:false:Check the login tests");
    expect(tracker.isTalking).toBe(false);
  });

  it("holds the turn open when Smart Turn detects a mid-thought pause", async () => {
    const turns: string[] = [];
    let call = 0;
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: true,
      transcribe: async () => (call === 1 ? "Wait I want to" : "Wait I want to run the build"),
      isTurnFinished: async () => {
        call += 1;
        return call === 1 ? 0.08 : 0.95;
      },
      getRecentSpokenText: () => "",
      onSpeechStart: () => {},
      onBargeInCommit: () => {},
      onBargeInResume: () => {},
      onTranscribing: () => {},
      onTurn: (text) => turns.push(text),
      onError: () => {},
    });

    // Speak, pause briefly (incomplete), keep speaking, then finish.
    for (let i = 0; i < 6; i += 1) tracker.pushFrame(frame(0.2), 0.9, false);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, false);
    await flushPromises();
    expect(turns).toEqual([]);
    expect(tracker.isTalking).toBe(true);

    for (let i = 0; i < 6; i += 1) tracker.pushFrame(frame(0.2), 0.9, false);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, false);
    await flushPromises();
    expect(turns).toEqual(["Wait I want to run the build"]);
  });

  it("pauses on barge-in and resumes playback when the user only says a backchannel", async () => {
    const events: string[] = [];
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: true,
      transcribe: async () => "uh huh okay",
      isTurnFinished: async () => 0.96,
      getRecentSpokenText: () => "Let me explain how the cache invalidates.",
      onSpeechStart: (bargeIn) => events.push(`start:${bargeIn}`),
      onBargeInCommit: () => events.push("commit"),
      onBargeInResume: () => events.push("resume"),
      onTranscribing: () => {},
      onTurn: (text) => events.push(`turn:${text}`),
      onError: () => {},
    });

    for (let i = 0; i < 8; i += 1) tracker.pushFrame(frame(0.2), 0.9, true);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, true);
    await flushPromises();

    expect(events).toEqual(["start:true", "resume"]);
  });

  it("resumes playback when a barge-in transcript matches leaked speaker echo", async () => {
    const events: string[] = [];
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: true,
      transcribe: async () => "how the cache invalidates",
      isTurnFinished: async () => 0.95,
      getRecentSpokenText: () => "Let me explain how the cache invalidates on every write.",
      onSpeechStart: (bargeIn) => events.push(`start:${bargeIn}`),
      onBargeInCommit: () => events.push("commit"),
      onBargeInResume: () => events.push("resume"),
      onTranscribing: () => {},
      onTurn: (text) => events.push(`turn:${text}`),
      onError: () => {},
    });

    for (let i = 0; i < 8; i += 1) tracker.pushFrame(frame(0.2), 0.9, true);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, true);
    await flushPromises();

    expect(events).toEqual(["start:true", "resume"]);
  });

  it("commits barge-in and emits an interrupted turn for real speech", async () => {
    const events: string[] = [];
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: true,
      transcribe: async () => "Wait skip that and check the tests instead",
      isTurnFinished: async () => 0.94,
      getRecentSpokenText: () => "Let me explain how the cache invalidates.",
      onSpeechStart: (bargeIn) => events.push(`start:${bargeIn}`),
      onBargeInCommit: () => events.push("commit"),
      onBargeInResume: () => events.push("resume"),
      onTranscribing: () => {},
      onTurn: (text, interrupted) => events.push(`turn:${interrupted}:${text}`),
      onError: () => {},
    });

    for (let i = 0; i < 8; i += 1) tracker.pushFrame(frame(0.2), 0.9, true);
    for (let i = 0; i < 5; i += 1) tracker.pushFrame(frame(0), 0.05, true);
    await flushPromises();

    expect(events).toEqual([
      "start:true",
      "commit",
      "turn:true:Wait skip that and check the tests instead",
    ]);
  });

  it("does not force-commit a short backchannel during silence and still finishes under mid-band VAD noise", async () => {
    const events: string[] = [];
    const pendingTranscribe = Promise.withResolvers<string>();
    const tracker = new VoiceCallTurnTracker({
      hasSmartTurn: false,
      transcribe: () => pendingTranscribe.promise,
      isTurnFinished: async () => 1,
      getRecentSpokenText: () => "",
      onSpeechStart: (bargeIn) => events.push(`start:${bargeIn}`),
      onBargeInCommit: () => events.push("commit"),
      onBargeInResume: () => events.push("resume"),
      onTranscribing: () => {},
      onTurn: (text) => events.push(`turn:${text}`),
      onError: () => {},
    });

    // 8 voiced barge-in frames (~256 ms), then 60 frames of mid-band 0.42 noise (~1.9 s) while STT runs.
    for (let i = 0; i < 8; i += 1) tracker.pushFrame(frame(0.2), 0.9, true);
    for (let i = 0; i < 60; i += 1) tracker.pushFrame(frame(0.02), 0.42, true);
    expect(events).toEqual(["start:true"]);

    pendingTranscribe.resolve("okay");
    await flushPromises();
    expect(events).toEqual(["start:true", "resume"]);
    expect(tracker.isTalking).toBe(false);
  });
});
