// oxlint-disable effecttsgo/node-builtin-import -- unit tests verify temporary model directories and audio buffers directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import {
  createPeelAudioBuffer,
  isPeelSpeechModel,
  loadPeelSpeechModel,
  PEEL_SPEECH_MODEL_ID,
  peelBatchPieces,
  peelModelBytes,
  peelModelReady,
  quietestCut,
} from "./PeelSpeech.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";

const RATE = 16_000;

function makePeelFixtureDir(): string {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peel-test-"));
  const sizeDir = NodePath.join(tempDir, "46mb");
  NodeFS.mkdirSync(sizeDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(sizeDir, "encoder.int8.onnx"), Buffer.alloc(1_000_001, 1));
  NodeFS.writeFileSync(NodePath.join(sizeDir, "decoder.int8.onnx"), "dec");
  NodeFS.writeFileSync(NodePath.join(sizeDir, "joiner.int8.onnx"), "join");
  NodeFS.writeFileSync(NodePath.join(sizeDir, "tokens.txt"), "tok");
  NodeFS.writeFileSync(NodePath.join(tempDir, "bpe.vocab"), "vocab");
  NodeFS.writeFileSync(NodePath.join(tempDir, "low-memory.cfg"), "EnableCpuMemArena=0\n");
  return tempDir;
}

describe("PeelSpeech", () => {
  it("recognizes the Peel speech model id", () => {
    expect(isPeelSpeechModel({ id: PEEL_SPEECH_MODEL_ID })).toBe(true);
    expect(isPeelSpeechModel({ id: "cohere-transcribe-2.0-nano" })).toBe(false);
  });

  it("cuts long audio at the quietest moment between 15 s and 25 s", () => {
    const samples = new Float32Array(26 * RATE).fill(0.5);
    const quietStart = 18 * RATE;
    const quietLength = RATE / 2;
    samples.fill(0, quietStart, quietStart + quietLength);

    const cut = quietestCut(samples);
    expect(cut).toBeGreaterThanOrEqual(quietStart);
    expect(cut).toBeLessThanOrEqual(quietStart + quietLength);
  });

  it("buffers short dictations until finish and streams pieces past 25 s", () => {
    const buffer = createPeelAudioBuffer();
    const tenSeconds = new Float32Array(10 * RATE).fill(0.25);
    buffer.append(tenSeconds);
    expect(buffer.takeReady()).toEqual([]);

    const sixteenSeconds = new Float32Array(16 * RATE).fill(0.25);
    // Insert a silent gap around 19 s total (9 s into the second chunk).
    sixteenSeconds.fill(0, 9 * RATE, 9.5 * RATE);
    buffer.append(sixteenSeconds);

    const ready = buffer.takeReady();
    expect(ready).toHaveLength(1);
    expect(ready[0]!.length).toBeGreaterThanOrEqual(19 * RATE);
    expect(ready[0]!.length).toBeLessThanOrEqual(19.5 * RATE);

    const tail = buffer.takeFinal();
    expect(tail).toHaveLength(1);
    expect(ready[0]!.length + tail[0]!.length).toBe(26 * RATE);
    expect(buffer.takeFinal()).toEqual([]);
  });

  it("slices long batch recordings into zero-copy views without dropping samples", () => {
    const recording = new Float32Array(52 * RATE).fill(0.25);
    recording.fill(0, 17 * RATE, 17.5 * RATE);
    recording.fill(0, 36 * RATE, 36.5 * RATE);

    const pieces = [...peelBatchPieces(recording)];
    expect(pieces.length).toBe(3);
    expect(pieces.reduce((sum, piece) => sum + piece.length, 0)).toBe(recording.length);
    for (const piece of pieces) {
      expect(piece.buffer).toBe(recording.buffer);
      expect(piece.length).toBeLessThanOrEqual(25 * RATE);
    }
  });

  it("validates required Peel files and does not cache missing sizes", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peel-empty-"));
    try {
      expect(peelModelReady(tempDir, "46mb")).toBe(false);
      expect(peelModelBytes(tempDir, "46mb")).toBe(0);

      const sizeDir = NodePath.join(tempDir, "46mb");
      NodeFS.mkdirSync(sizeDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(sizeDir, "encoder.int8.onnx"), Buffer.alloc(1_000_001, 1));
      NodeFS.writeFileSync(NodePath.join(sizeDir, "decoder.int8.onnx"), "dec");
      NodeFS.writeFileSync(NodePath.join(sizeDir, "joiner.int8.onnx"), "join");
      NodeFS.writeFileSync(NodePath.join(sizeDir, "tokens.txt"), "tok");
      NodeFS.writeFileSync(NodePath.join(tempDir, "bpe.vocab"), "vocab");
      NodeFS.writeFileSync(NodePath.join(tempDir, "low-memory.cfg"), "EnableCpuMemArena=0\n");

      expect(peelModelReady(tempDir, "46mb")).toBe(true);
      expect(peelModelReady(tempDir, "71mb")).toBe(false);
      expect(peelModelBytes(tempDir, "46mb")).toBeGreaterThan(1_000_000);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects immediately when loadPeelSpeechModel receives an aborted signal", async () => {
    const tempDir = makePeelFixtureDir();
    try {
      const controller = new AbortController();
      controller.abort(new Error("aborted"));
      await expect(
        loadPeelSpeechModel({
          modelDirectory: tempDir,
          python: "python3",
          signal: controller.signal,
        }),
      ).rejects.toThrow("aborted");
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  effectIt.effect("falls back from legacy Cohere settings to Peel Listen 1", () => {
    const tempDir = makePeelFixtureDir();
    const previousDir = process.env.T3_PEEL_MODEL_DIR;
    process.env.T3_PEEL_MODEL_DIR = tempDir;

    const store = Layer.succeed(
      SpeechModelStore.SpeechModelStore,
      SpeechModelStore.SpeechModelStore.of({
        isReady: () => Effect.succeed(false),
        installedPath: () => Effect.undefined,
        download: () => Effect.succeed(""),
        link: () => Effect.succeed([]),
        linkedFrom: () => Effect.undefined,
        remove: () => Effect.void,
      }),
    );
    const cleanupTagger = Layer.succeed(
      SpeechCleanupTagger.SpeechCleanupTagger,
      SpeechCleanupTagger.SpeechCleanupTagger.of({
        clean: () => Effect.undefined,
        release: Effect.void,
      }),
    );
    const layer = SpeechService.layer.pipe(
      Layer.provide(store),
      Layer.provide(cleanupTagger),
      Layer.provideMerge(ServerSettings.layerTest({ speechModelId: "cohere-transcribe-2.0-nano" })),
      Layer.provide(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const speech = yield* SpeechService.SpeechService;
      const { models } = yield* speech.models(false);
      const peel = models.find((model) => model.id === PEEL_SPEECH_MODEL_ID);
      expect(peel).toMatchObject({
        id: PEEL_SPEECH_MODEL_ID,
        name: "Peel Listen 1",
        state: "installed",
        active: true,
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (previousDir === undefined) delete process.env.T3_PEEL_MODEL_DIR;
          else process.env.T3_PEEL_MODEL_DIR = previousDir;
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }),
      ),
      Effect.provide(layer),
    );
  });
});
