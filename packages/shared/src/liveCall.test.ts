import { describe, expect, it } from "vite-plus/test";
import { isBackchannel, isEchoOfSpoken, speakable, WsolaTimeStretcher } from "./liveCall.ts";

describe("speakable", () => {
  it("streams whole sentences and skips fenced code blocks and tables", () => {
    const md = [
      "First sentence here. Second sentence.",
      "```ts",
      "const hidden = 1;",
      "```",
      "| col | val |",
      "| --- | --- |",
      "| a   | b   |",
      "After the table.",
    ].join("\n");
    const result = speakable(md, 0, true, true);
    expect(result.markdown).toContain("First sentence here.");
    expect(result.markdown).toContain("After the table.");
    expect(result.markdown).not.toContain("hidden");
    expect(result.markdown).not.toContain("col");
    expect(result.next).toBe(md.length);
  });

  it("speaks a long first clause while the reply is still streaming", () => {
    const streaming = "Sure, I can check why the login button broke, and then fix the";
    const first = speakable(streaming, 0, false, true);
    expect(first.markdown).toBe("Sure, I can check why the login button broke,");
    expect(first.next).toBe(first.markdown.length);

    const rest = speakable(`${streaming} handler now.`, first.next, true, false);
    expect(rest.markdown).toContain("and then fix the handler now.");
  });

  it("holds open fenced code blocks until closed", () => {
    const openFence = "Here is code:\n```ts\nconst x = 1;";
    const step1 = speakable(openFence, 0, false, true);
    expect(step1.markdown).toBe("Here is code:\n");
    const closed = `${openFence}\n\`\`\`\nDone.`;
    const step2 = speakable(closed, step1.next, true, false);
    expect(step2.markdown).toBe("Done.");
  });
});

describe("isBackchannel", () => {
  it("identifies brief acknowledgements and rejects real interruptions", () => {
    expect(isBackchannel("mhm")).toBe(true);
    expect(isBackchannel("Yeah, okay.")).toBe(true);
    expect(isBackchannel("Got it")).toBe(true);
    expect(isBackchannel("Wait stop and check the database")).toBe(false);
    expect(isBackchannel("No, do not push that")).toBe(false);
    expect(isBackchannel("")).toBe(false);
  });
});

describe("isEchoOfSpoken", () => {
  it("catches short self-echoes without rejecting genuine user interruptions", () => {
    const spoken = "Sure, let me check why the login button is failing on the settings page.";
    expect(isEchoOfSpoken("why the login button is failing", spoken)).toBe(true);
    expect(isEchoOfSpoken("login button", spoken)).toBe(true);
    expect(isEchoOfSpoken("Actually check the signup flow instead", spoken)).toBe(false);
    expect(isEchoOfSpoken("Stop", spoken)).toBe(false);
  });
});

describe("WsolaTimeStretcher", () => {
  it("preserves duration scaling and waveform smoothness at 1.5x and 0.75x", () => {
    const sr = 24_000;
    const seconds = 1.5;
    const input = new Float32Array(Math.round(sr * seconds));
    for (let i = 0; i < input.length; i += 1) {
      input[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }

    for (const rate of [0.75, 1.0, 1.25, 1.5]) {
      const stretcher = new WsolaTimeStretcher(sr);
      const outChunks: Float32Array[] = [];
      // Feed in Phonon-sized 80 ms chunks (1920 samples).
      for (let offset = 0; offset < input.length; offset += 1920) {
        const piece = stretcher.process(input.subarray(offset, offset + 1920), rate);
        if (piece.length > 0) outChunks.push(piece);
      }
      const tail = stretcher.flush();
      if (tail.length > 0) outChunks.push(tail);

      const total = outChunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const output = new Float32Array(total);
      let at = 0;
      for (const chunk of outChunks) {
        output.set(chunk, at);
        at += chunk.length;
      }

      const expected = input.length / rate;
      expect(Math.abs(output.length - expected) / expected).toBeLessThan(0.08);

      // Smoothness check: no harsh clicks/jumps on a 220 Hz sine wave.
      let maxStep = 0;
      for (let i = 1; i < output.length; i += 1) {
        const step = Math.abs(output[i]! - output[i - 1]!);
        if (step > maxStep) maxStep = step;
      }
      expect(maxStep).toBeLessThan(0.2);
    }
  });
});
