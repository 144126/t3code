// oxlint-disable effecttsgo/node-builtin-import -- test resolves local host speech model paths outside Effect.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createEnergyVadClient,
  createVoiceCallVadClient,
  resolveSileroVadPath,
  resolveSmartTurnPath,
} from "./VoiceCallVad.ts";

describe("VoiceCallVad", () => {
  it("falls back cleanly to energy VAD when models are absent", async () => {
    const client = createEnergyVadClient();
    const silence = new Uint8Array(1024);
    const loud = new Int16Array(512).fill(12_000);
    const loudBytes = new Uint8Array(loud.buffer, loud.byteOffset, loud.byteLength);

    expect(client.vadEngine).toBe("energy");
    expect(client.hasSmartTurn).toBe(false);
    expect(await client.scoreVad(silence)).toBe(0);
    expect(await client.scoreVad(loudBytes)).toBeGreaterThan(0.8);
    expect(await client.scoreTurnFinished(loudBytes)).toBe(1);
    client.dispose();
  });

  it("loads local Silero VAD and Smart Turn when installed on this machine", async () => {
    const home = NodeOS.homedir();
    const stateDir = NodePath.join(home, ".t3", "userdata");
    const silero = resolveSileroVadPath(home, stateDir);
    const smartTurn = resolveSmartTurnPath(home, stateDir);
    if (!silero || !smartTurn) return;

    const client = await createVoiceCallVadClient({ home, stateDir });
    try {
      expect(client.vadEngine).toBe("silero");
      expect(client.hasSmartTurn).toBe(true);
      const silence = new Uint8Array(1024);
      const vadScore = await client.scoreVad(silence);
      expect(vadScore).toBeGreaterThanOrEqual(0);
      expect(vadScore).toBeLessThan(0.3);

      const turnScore = await client.scoreTurnFinished(new Uint8Array(16_000 * 2));
      expect(Number.isFinite(turnScore)).toBe(true);
      expect(turnScore).toBeGreaterThanOrEqual(0);
      expect(turnScore).toBeLessThanOrEqual(1);
    } finally {
      client.dispose();
    }
  });
});
