import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  appendFallbackModel,
  describeFallbackModelsSetting,
  describeModelSetting,
  fallbackModelPatch,
  modelFallbackChain,
  type ModelSettingTarget,
  offersPickedModel,
  promoteFallbackToDefault,
  removeModelChainEntry,
  reorderModelChain,
  skipTargetsWithoutModel,
  updateModelChainEntry,
} from "./settingsModels.ts";
import { droppedSettingKeys } from "./settingsSaveQueue.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const selection: ModelSelection = { instanceId: claude, model: "opus" };
const provider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  models: [{ slug: "opus", name: "Claude Opus", isCustom: false, capabilities: null }],
} as unknown as ServerProvider;

const target = (
  label: string,
  settings: Partial<ServerSettings> = {},
  providers: ModelSettingTarget["providers"] = [provider],
): ModelSettingTarget => ({
  environmentId: EnvironmentId.make(label),
  label,
  projectId: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  providers,
});

const skipped = (targets: ReadonlyArray<ModelSettingTarget>, model = "opus") =>
  skipTargetsWithoutModel(
    targets,
    offersPickedModel({ shown: targets[0]!, selection: { instanceId: claude, model } }),
  ).note;

describe("a model setting over several environments", () => {
  it("skips and names the ones that cannot run a picked model", () => {
    const off = target("Studio", {
      providerInstances: { [claude]: { driver: provider.driver, enabled: false } },
    });
    const hidden = target("Studio", {
      providerModelPreferences: { [claude]: { hiddenModels: ["opus"], modelOrder: [] } },
    });
    const custom = target("Studio", {
      providerInstances: {
        [claude]: { driver: provider.driver, config: { customModels: ["my-model"] } },
      },
    });

    expect(skipped([target("Laptop"), target("Studio")])).toBeNull();
    expect(skipped([target("Laptop"), target("Studio", {}, null)])).toBeNull();
    for (const other of [off, hidden, target("Studio", {}, [])]) {
      expect(skipped([target("Laptop"), other])).toContain("unavailable on Studio");
    }
    expect(skipped([custom, target("Laptop")], "my-model")).toContain("unavailable on Laptop");
  });

  it("shows one value only when they all have it", () => {
    const chosen = target("Laptop", { defaultModelSelection: selection });
    const describeDefault = (targets: ReadonlyArray<ModelSettingTarget>) =>
      describeModelSetting(targets, "defaultModelSelection");

    expect(describeDefault([target("Laptop"), target("Studio")])).toMatchObject({
      unset: true,
      value: "Automatic",
    });
    expect(describeDefault([chosen, target("Studio")])).toMatchObject({
      selection: null,
      unset: false,
      value: "Mixed",
    });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: { ...selection } })]),
    ).toMatchObject({ selection, value: "Claude Opus", note: null });
    expect(
      describeDefault([chosen, target("Studio", { defaultModelSelection: selection }, [])]).note,
    ).toMatch(/^Studio: /);
  });
});

describe("ordered model fallback chain helpers", () => {
  const m1: ModelSelection = {
    instanceId: claude,
    model: "opus",
    options: [{ id: "effort", value: "xhigh" }],
  };
  const m2: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.1-sol",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const m3: ModelSelection = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "xhigh" }],
  };
  const m4: ModelSelection = {
    instanceId: ProviderInstanceId.make("claude-2"),
    model: "sonnet",
  };

  it("reorders explicit default and fallbacks atomically", () => {
    const chain = modelFallbackChain({
      defaultModelSelection: m1,
      fallbackModelSelection: m2,
      fallbackModelSelections: [m2, m3, m4],
    });
    expect(chain.entries).toEqual([m1, m2, m3, m4]);

    // Move #3 (m3) up to #1 (default).
    expect(reorderModelChain(chain, 2, 0)).toEqual({
      defaultModelSelection: m3,
      fallbackModelSelection: m1,
      fallbackModelSelections: [m1, m2, m4],
    });

    // Move #1 (m1) down to #4.
    expect(reorderModelChain(chain, 0, 3)).toEqual({
      defaultModelSelection: m2,
      fallbackModelSelection: m3,
      fallbackModelSelections: [m3, m4, m1],
    });
  });

  it("handles Automatic default (#1 null) with multiple fallbacks and promotion", () => {
    const chain = modelFallbackChain({
      defaultModelSelection: null,
      fallbackModelSelection: m2,
      fallbackModelSelections: [m2, m3],
    });
    expect(chain.hasExplicitDefault).toBe(false);
    expect(chain.entries).toEqual([m2, m3]);

    expect(reorderModelChain(chain, 1, 0)).toEqual({
      fallbackModelSelection: m3,
      fallbackModelSelections: [m3, m2],
    });
    expect(promoteFallbackToDefault(chain.fallbacks, 1)).toEqual({
      defaultModelSelection: m3,
      fallbackModelSelection: m2,
      fallbackModelSelections: [m2],
    });
  });

  it("supports updating, appending, and removing entries with promotion", () => {
    const chain = modelFallbackChain({
      defaultModelSelection: m1,
      fallbackModelSelection: m2,
      fallbackModelSelections: [m2, m3],
    });
    const m2Edited = { ...m2, options: [{ id: "reasoningEffort", value: "xhigh" }] };
    expect(updateModelChainEntry(chain, 1, m2Edited)).toEqual({
      fallbackModelSelection: m2Edited,
      fallbackModelSelections: [m2Edited, m3],
    });
    expect(appendFallbackModel(chain.fallbacks, m4)).toEqual({
      fallbackModelSelection: m2,
      fallbackModelSelections: [m2, m3, m4],
    });
    // Removing #1 promotes #2 to #1 and #3 to fallback #1.
    expect(removeModelChainEntry(chain, 0)).toEqual({
      defaultModelSelection: m2,
      fallbackModelSelection: m3,
      fallbackModelSelections: [m3],
    });
    // Removing the only default returns to Automatic.
    const single = modelFallbackChain({
      defaultModelSelection: m1,
      fallbackModelSelection: null,
      fallbackModelSelections: [],
    });
    expect(removeModelChainEntry(single, 0)).toEqual({
      defaultModelSelection: null,
      fallbackModelSelection: null,
      fallbackModelSelections: [],
    });
  });

  it("describes fallback lists across environments, including legacy single-fallback targets", () => {
    const single = target("Laptop", {
      fallbackModelSelection: m1,
      fallbackModelSelections: [],
    });
    const synced = target("Studio", {
      fallbackModelSelection: m1,
      fallbackModelSelections: [m1],
    });
    expect(describeFallbackModelsSetting([single, synced])).toMatchObject({
      mixed: false,
      value: "Claude Opus",
      fallbacks: [m1],
    });

    const multi = target("Laptop", {
      fallbackModelSelection: m1,
      fallbackModelSelections: [m1, m2, m3],
    });
    expect(describeFallbackModelsSetting([multi])).toMatchObject({
      mixed: false,
      value: "Claude Opus + 2 more",
      fallbacks: [m1, m2, m3],
    });
    expect(describeFallbackModelsSetting([multi, synced])).toMatchObject({
      mixed: true,
      value: "Mixed",
    });
  });

  it("handles older servers dropping fallbackModelSelections cleanly", () => {
    const previous = DEFAULT_SERVER_SETTINGS;
    // Older server ignores fallbackModelSelections but persists slot 0 in fallbackModelSelection.
    const singlePatch = fallbackModelPatch([m1]);
    const oldServerSingleSaved: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      fallbackModelSelection: m1,
      fallbackModelSelections: [],
    };
    expect(droppedSettingKeys({ patch: singlePatch, previous }, oldServerSingleSaved)).toEqual([]);

    // Saving 2+ fallbacks to an older server still reports fallbackModelSelections as dropped.
    const multiPatch = fallbackModelPatch([m1, m2]);
    expect(droppedSettingKeys({ patch: multiPatch, previous }, oldServerSingleSaved)).toEqual([
      "fallbackModelSelections",
    ]);
  });
});
