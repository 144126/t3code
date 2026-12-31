import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { expect, it, vi } from "vite-plus/test";
import { phononLines, phononSpeech, usesPhononOnPhone } from "./phononSpeech.android";

const native = vi.hoisted(() => ({
  available: true,
  prepare: vi.fn(),
  start: vi.fn(async (id: string) => `content://app.phonon/${id}`),
  progress: vi.fn(),
  stop: vi.fn(),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Phonon is a native module that only exists on a phone.
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native }));

const texts = (text: string, from?: number) => phononLines(text, from).map((line) => line.text);

it("speaks each sentence on its own, where it sits in the reply", () => {
  const text = "Fixed it. Is v2.5.0 out? Yes!\nNext steps\n- Run e.g. the tests";
  expect(texts(text)).toEqual([
    "Fixed it.",
    "Is v2.5.0 out?",
    "Yes!",
    "Next steps",
    "- Run e.g. the tests",
  ]);
  for (const line of phononLines(text))
    expect(text.slice(line.start, line.start + line.text.length)).toBe(line.text);
});

it("keeps short openers with their sentence and skips lines without words", () => {
  expect(texts("1. Open the app. 2. Tap it.")).toEqual(["1. Open the app.", "2. Tap it."]);
  expect(texts("Before\n---\nAfter")).toEqual(["Before", "After"]);
  expect(texts("One second. Three four.", 4)).toEqual(["second.", "Three four."]);
});

it("is used when a local model has no environment to run on", () => {
  expect(usesPhononOnPhone(DEFAULT_READ_ALOUD_SETTINGS)).toBe(true);
  expect(usesPhononOnPhone({ ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" })).toBe(false);
  expect(
    usesPhononOnPhone({ ...DEFAULT_READ_ALOUD_SETTINGS, environmentId: EnvironmentId.make("pc") }),
  ).toBe(false);
});

it("reads in the best voice until another is picked", () => {
  const picked = { ...DEFAULT_READ_ALOUD_SETTINGS, model: "", voice: "Reuben" };
  expect(phononSpeech?.voice(DEFAULT_READ_ALOUD_SETTINGS)).toBe("Harper");
  expect(phononSpeech?.voice(picked)).toBe("Reuben");
  expect(phononSpeech?.voice({ ...picked, voice: "gone" })).toBe("Harper");
});

it("times words from the pauses in the sound and can seek to them", async () => {
  // Half a second of silence, one of speech, half of silence.
  const levels = Array.from({ length: 40 }, (_, index) => (index >= 10 && index < 30 ? 0.01 : 0));
  native.progress.mockResolvedValueOnce({ ends: [2], levels, done: true });
  const speech = await phononSpeech!.start(
    "AI works.",
    DEFAULT_READ_ALOUD_SETTINGS,
    new AbortController().signal,
    undefined,
  );
  expect(native.start).toHaveBeenLastCalledWith(expect.any(String), ["A I works."], "Harper");
  const timed = speech.timedWords(() => ({ seconds: 0, rate: 1, playing: false }), true);
  await vi.waitFor(() => expect(timed.secondsAt(0)).toBeCloseTo(0.5));
  expect(timed.secondsAt(3)).toBeGreaterThan(0.6);
  expect(timed.secondsAt(3)).toBeLessThan(1.4);
  expect(speech.urlAt(1.5)).toBe(`${speech.url}?at=1.5`);
  timed.stop();
});

it("stops speaking when the reading is cancelled", async () => {
  const reading = new AbortController();
  await phononSpeech!.start("Hello.", DEFAULT_READ_ALOUD_SETTINGS, reading.signal, undefined);
  reading.abort();
  expect(native.stop).toHaveBeenCalledWith(native.start.mock.lastCall![0]);
});
