// oxlint-disable effecttsgo/node-builtin-import -- the test verifies the spawned worker protocol and a temporary Python stub.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  loadPhononSpeechModel,
  PHONON_DEFAULT_MODEL,
  PHONON_DEFAULT_VOICE,
  PHONON_MODELS,
  PHONON_SPEECH_MODEL_ID,
  resolvePhononModel,
} from "./PhononSpeech.ts";

function writeFakePhononPython(directory: string): string {
  const script = NodePath.join(directory, "fake-phonon-python");
  NodeFS.writeFileSync(
    script,
    `#!/usr/bin/env python3
import base64, json, struct, sys
print(json.dumps({"type": "ready", "ok": True, "sample_rate": 24000}), flush=True)
for raw in sys.stdin:
    try:
        message = json.loads(raw)
    except Exception:
        continue
    if message.get("kind") == "quit":
        break
    if message.get("kind") == "synthesize":
        samples = [0.0, 0.25, -0.25, 0.5]
        audio = struct.pack("<" + "f" * len(samples), *samples)
        print(json.dumps({
            "type": "pcm",
            "id": message["id"],
            "start": 0,
            "end": 5,
            "b64": base64.b64encode(audio).decode("ascii"),
        }), flush=True)
        print(json.dumps({"type": "done", "id": message["id"], "ok": True}), flush=True)
`,
  );
  NodeFS.chmodSync(script, 0o755);
  return script;
}

describe("PhononSpeech", () => {
  it("uses Phonon 13.3M with Harper as the default model and voice", () => {
    expect(PHONON_SPEECH_MODEL_ID).toBe("phonon-13.3m-en");
    expect(PHONON_DEFAULT_VOICE).toBe("Harper");
    expect(PHONON_DEFAULT_MODEL.hfModel).toBe("hf://gradium/phonon-13.3m-en");
    expect(resolvePhononModel(PHONON_SPEECH_MODEL_ID)).toMatchObject({
      name: "Phonon 13.3M",
      defaultVoice: "Harper",
      recommended: true,
    });
  });

  it("emits MP3 chunks as unsigned bytes even though lamejs returns Int8Array", async () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-phonon-test-"));
    const previousPython = process.env.T3_PHONON_PYTHON;
    process.env.T3_PHONON_PYTHON = writeFakePhononPython(tempDir);
    try {
      const model = await loadPhononSpeechModel({
        home: process.env.HOME ?? "/tmp",
        model: PHONON_MODELS[0]!,
      });
      try {
        const chunks: Uint8Array[] = [];
        const pcm: Int16Array[] = [];
        await model.stream(
          {
            lines: [{ start: 0, end: 5, text: "Hello" }],
            voice: "Harper",
          },
          (bytes) => chunks.push(bytes),
          (samples) => pcm.push(samples),
        );
        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.every((chunk) => chunk instanceof Uint8Array)).toBe(true);
        expect(pcm.length).toBeGreaterThan(0);
      } finally {
        await model.dispose();
      }
    } finally {
      if (previousPython === undefined) delete process.env.T3_PHONON_PYTHON;
      else process.env.T3_PHONON_PYTHON = previousPython;
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
