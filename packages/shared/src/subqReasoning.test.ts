import { describe, expect, it } from "vite-plus/test";

import { classifySubqReasoning, isSubqEncryptedReasoning } from "./subqReasoning.ts";

describe("subqReasoning", () => {
  it("recognizes encrypted traces and ignores plain thoughts", () => {
    expect(isSubqEncryptedReasoning("rt1.1.abc+/=")).toBe(true);
    expect(isSubqEncryptedReasoning("  rt1.0.AAAA  ")).toBe(true);
    expect(isSubqEncryptedReasoning("I should check the tests first.")).toBe(false);
    expect(isSubqEncryptedReasoning("")).toBe(false);
  });

  it("holds back partial traces while streaming and releases plain text", () => {
    expect(classifySubqReasoning("r")).toBe("pending");
    expect(classifySubqReasoning("rt1.")).toBe("pending");
    expect(classifySubqReasoning("rt1.1")).toBe("pending");
    expect(classifySubqReasoning("rt1.1.abc")).toBe("encrypted");
    expect(classifySubqReasoning("rt1.0.")).toBe("encrypted");
    expect(classifySubqReasoning("Right, the answer is 4.")).toBe("plain");
  });
});
