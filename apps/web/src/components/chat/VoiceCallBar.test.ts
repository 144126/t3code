import { describe, expect, it } from "vite-plus/test";
import { formatCallElapsed, resolveVoiceCallStatusLabel } from "./VoiceCallBar";
import type { VoiceCallSnapshot } from "../../speech/voiceCallSession";

const gt = ((strings: TemplateStringsArray, ...values: unknown[]) =>
  strings.reduce((acc, part, idx) => acc + part + (values[idx] ?? ""), "")) as Parameters<
  typeof resolveVoiceCallStatusLabel
>[1];

const baseSnapshot: VoiceCallSnapshot = {
  status: "listening",
  ownerKey: "server:env:thread",
  threadRef: null,
  draftId: null,
  environmentId: null,
  threadTitle: "Test",
  muted: false,
  dictationHeld: false,
  startedAt: 1000,
  lastHeardText: null,
  error: null,
  vadEngine: "silero",
  smartTurn: true,
  echoCancellationActive: true,
};

describe("VoiceCallBar helpers", () => {
  it("formats elapsed durations with padded minutes and hours", () => {
    expect(formatCallElapsed(null, 5000)).toBe("0:00");
    expect(formatCallElapsed(1000, 1000)).toBe("0:00");
    expect(formatCallElapsed(1000, 65_000)).toBe("1:04");
    expect(formatCallElapsed(0, 3_661_000)).toBe("1:01:01");
  });

  it("maps every live call state to a distinct user-facing label", () => {
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "connecting" }, gt)).toBe(
      "Connecting…",
    );
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "listening" }, gt)).toBe(
      "Listening",
    );
    expect(
      resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "listening", muted: true }, gt),
    ).toBe("Muted");
    expect(
      resolveVoiceCallStatusLabel(
        { ...baseSnapshot, status: "listening", muted: false, dictationHeld: true },
        gt,
      ),
    ).toBe("Paused");
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "user-speaking" }, gt)).toBe(
      "Hearing you",
    );
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "transcribing" }, gt)).toBe(
      "Transcribing…",
    );
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "thinking" }, gt)).toBe(
      "Thinking…",
    );
    expect(resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "speaking" }, gt)).toBe(
      "Speaking",
    );
    expect(
      resolveVoiceCallStatusLabel({ ...baseSnapshot, status: "speaking", muted: true }, gt),
    ).toBe("Speaking (muted)");
    expect(
      resolveVoiceCallStatusLabel(
        { ...baseSnapshot, status: "error", error: "Microphone disconnected." },
        gt,
      ),
    ).toBe("Microphone disconnected.");
  });
});
