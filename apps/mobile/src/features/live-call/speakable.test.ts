import { describe, expect, it } from "vite-plus/test";
import { speakable } from "./speakable";

/** Says a reply as it arrives a few letters at a time. */
function stream(reply: string, step: number) {
  const said: string[] = [];
  let next = 0;
  for (let end = step; ; end += step) {
    const done = end >= reply.length;
    const part = speakable(reply.slice(0, end), next, done, said.length === 0);
    if (part.markdown.trim()) said.push(part.markdown.trim());
    next = part.next;
    if (done) return said;
  }
}

describe("speakable", () => {
  it("says each sentence once, as soon as it ends", () => {
    expect(stream("Yes. It works in v2.0 now! Try it", 1)).toEqual([
      "Yes.",
      "It works in v2.0 now!",
      "Try it",
    ]);
  });

  it("starts with the first clause, and only the first", () => {
    expect(
      stream("I looked through the whole file, and it is fine, really. Good, so go on.", 1),
    ).toEqual(["I looked through the whole file,", "and it is fine, really.", "Good, so go on."]);
  });

  it("leaves out code and tables however the text is cut", () => {
    const reply =
      "Run this:\n\n```sh\npnpm i. Then\n```\n\n| a | b |\n|---|---|\n| x. y | z |\n\nDone.";
    for (const step of [1, 2, 3, 7, 200])
      expect(stream(reply, step).join(" ").replace(/\s+/g, " ")).toBe("Run this: Done.");
  });
});
