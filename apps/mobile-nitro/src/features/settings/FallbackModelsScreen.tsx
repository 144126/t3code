import { useAtomValue } from "@effect/atom-react";
import {
  appendFallbackModel,
  describeFallbackModelsSetting,
  describeModelSelection,
  fallbackModelPatch,
  modelChainEntryKeys,
  modelFallbackChain,
  offersPickedModel,
  promoteFallbackToDefault,
  removeModelChainEntry,
  reorderModelChain,
  skipTargetsWithoutModel,
  updateModelChainEntry,
} from "@t3tools/client-runtime/settings-models";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  resolveFallbackModelSelections,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Note, SettingsPage, ValueRow } from "./controls.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  managedSettingReason,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./scopedServerSettings.ts";
import { saveSettingsWrites } from "./settingsWrites.ts";

const SHEET_CLOSE_MS = 600;

const providersAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>).map((environmentId) =>
      get(serverEnvironment.providersValueAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`nitro:fallback-settings-providers:${environmentIds}`)),
);

function nextChainAfterPatch(
  base: ReturnType<typeof modelFallbackChain>,
  patch: ServerSettingsPatch,
): ReturnType<typeof modelFallbackChain> {
  const defaultModelSelection =
    patch.defaultModelSelection !== undefined ? patch.defaultModelSelection : base.defaultModel;
  const fallbackModelSelections =
    patch.fallbackModelSelections !== undefined ? patch.fallbackModelSelections : base.fallbacks;
  return modelFallbackChain({
    defaultModelSelection,
    fallbackModelSelection: fallbackModelSelections[0] ?? null,
    fallbackModelSelections,
  });
}

/** Row on Settings -> Threads summarizing the fallback order and opening `FallbackModelsScreen`. */
export function FallbackModelsSettingRow(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const providers = useAtomValue(
    providersAtom(
      JSON.stringify(props.targets.map(({ environment }) => environment.environmentId)),
    ),
  );
  const modelTargets = props.targets.map(({ environment, projectId, settings }, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: providers[index] ?? null,
  }));
  const { value, note } = describeFallbackModelsSetting(modelTargets, m);
  return (
    <ValueRow
      icon="arrow.triangle.2.circlepath"
      label={m(msg("Fallback models"))}
      value={value}
      {...(note === null ? {} : { line: note })}
      chevron="right"
      disabled={props.disabled}
      onPress={() => navigation.push("FallbackModels")}
    />
  );
}

/** Full ordered default + fallback model manager for mobile-nitro. */
export function FallbackModelsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const { selectedTargets, scopeConfigPending } = useSettingsScopeFilter();
  const targets = resolveMobileSettingsTargets(selectedTargets, null);
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const modelTargets = targets.map(({ environment, projectId, settings }, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: providers[index] ?? null,
  }));
  const reference = targets[0] ?? null;
  const shownModels = modelTargets[0];
  const canWrite =
    targets.length > 0 &&
    targets.every((target) =>
      readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
    );
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const now = useNowMinuteMs();

  const navBar = <SettingsFilterBar title={m(msg("Fallback models"))} />;

  if (reference === null || shownModels === undefined) {
    return (
      <View layout={{ flex: 1 }}>
        {navBar}
        <SettingsPage lazy>
          <Note>
            {scopeConfigPending
              ? m(msg("Loading…"))
              : m(msg("Connect an environment to change its settings."))}
          </Note>
        </SettingsPage>
      </View>
    );
  }

  const chain = modelFallbackChain(reference.settings);
  const mixedFallback =
    targets.length > 1 &&
    targets.some(
      (target) =>
        !Equal.equals(
          resolveFallbackModelSelections(target.settings),
          resolveFallbackModelSelections(reference.settings),
        ),
    );
  const mixedDefault =
    targets.length > 1 &&
    targets.some(
      (target) =>
        !Equal.equals(
          target.settings.defaultModelSelection,
          reference.settings.defaultModelSelection,
        ),
    );
  const entryKeys = modelChainEntryKeys(chain.entries);
  const defaultManaged = managedSettingReason(targets, ["defaultModelSelection"], m);
  const fallbackManaged = managedSettingReason(
    targets,
    ["fallbackModelSelection", "fallbackModelSelections"],
    m,
  );
  const defaultDisabled = !canWrite || defaultManaged !== undefined;
  const fallbackDisabled = !canWrite || fallbackManaged !== undefined;
  const managedNote = defaultManaged ?? fallbackManaged;

  const commit = (patch: ServerSettingsPatch, fromSheet = false) => {
    if (!canWrite) return;
    const selections = [
      ...(patch.defaultModelSelection ? [patch.defaultModelSelection] : []),
      ...(patch.fallbackModelSelections ?? []),
    ];
    const { keeps, note } = skipTargetsWithoutModel(
      modelTargets,
      selections.length === 0
        ? () => true
        : (target) =>
            selections.every((selection) =>
              offersPickedModel({ shown: shownModels, selection })(target),
            ),
      m,
    );
    if (note !== null) {
      if (fromSheet) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
      else alert(note, "");
    }
    const plan = (current: typeof targets) =>
      planServerSettingsWrites(
        current.filter(
          ({ environment, projectId }) =>
            !keeps({ environmentId: environment.environmentId, projectId }),
        ),
        false,
        patch,
      );
    saving.current = saving.current.then(async () => {
      const failure = await saveSettingsWrites(targets, plan);
      if (failure !== null) alert(failure.title, failure.message);
    });
  };

  const openSlotPicker = (index: number, initialSelection: ModelSelection) => {
    let workingChain = chain;
    const canRemoveSlot =
      workingChain.hasExplicitDefault && index === 0
        ? !defaultDisabled && !(fallbackDisabled && workingChain.fallbacks.length > 0)
        : !fallbackDisabled;
    openModelPickerForDraft({
      environmentId: reference.environment.environmentId,
      projectId: null,
      selection: initialSelection,
      keepOpenOnSelect: true,
      ...(canRemoveSlot
        ? {
            noModel: {
              label:
                workingChain.hasExplicitDefault &&
                index === 0 &&
                workingChain.fallbacks.length === 0
                  ? m(msg("Automatic"))
                  : m(msg("Remove from order")),
              selected: false,
              onSelect: () => {
                const patch = removeModelChainEntry(workingChain, index);
                if (patch) {
                  workingChain = nextChainAfterPatch(workingChain, patch);
                  commit(patch, true);
                }
              },
            },
          }
        : {}),
      onSelectModel: (next) => {
        const patch = updateModelChainEntry(workingChain, index, next);
        if (patch) {
          workingChain = nextChainAfterPatch(workingChain, patch);
          commit(patch, true);
        }
      },
    });
  };

  const openAddPicker = () => {
    if (fallbackDisabled) return;
    let addedIndex: number | null = null;
    let workingChain = mixedFallback
      ? modelFallbackChain({
          defaultModelSelection: reference.settings.defaultModelSelection,
          fallbackModelSelection: null,
          fallbackModelSelections: [],
        })
      : chain;
    openModelPickerForDraft({
      environmentId: reference.environment.environmentId,
      projectId: null,
      selection: null,
      keepOpenOnSelect: true,
      onSelectModel: (next) => {
        const patch =
          addedIndex === null
            ? appendFallbackModel(workingChain.fallbacks, next)
            : updateModelChainEntry(workingChain, addedIndex, next);
        if (addedIndex === null) addedIndex = workingChain.entries.length;
        if (patch) {
          workingChain = nextChainAfterPatch(workingChain, patch);
          commit(patch, true);
        }
      },
    });
  };

  const openDefaultPicker = () => {
    if (defaultDisabled) return;
    openModelPickerForDraft({
      environmentId: reference.environment.environmentId,
      projectId: null,
      selection: reference.settings.defaultModelSelection,
      keepOpenOnSelect: true,
      noModel: {
        label: m(msg("Automatic")),
        selected: reference.settings.defaultModelSelection === null,
        onSelect: () => commit({ defaultModelSelection: null }, true),
      },
      onSelectModel: (next) => commit({ defaultModelSelection: next }, true),
    });
  };

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SettingsPage lazy>
        {canWrite ? null : (
          <Note>
            {m(
              msg`This connection can view ${{ environment: reference.environment.label }}'s settings but can't change them.`,
            )}
          </Note>
        )}

        <GroupedSection
          separated
          title={m(msg("Model order"))}
          footer={
            managedNote ??
            m(
              msg(
                "Tried from top to bottom for new threads and when a model runs out mid-thread. Tap a model to change it, adjust effort, or reorder. Swipe left to remove.",
              ),
            )
          }
        >
          {!chain.hasExplicitDefault ? (
            <GroupedRow
              title={m(msg("Automatic"))}
              subtitle={
                mixedDefault
                  ? m(msg("Defaults differ across environments"))
                  : m(msg("Uses current thread or provider default"))
              }
              detail="#1"
              chevron
              disabled={defaultDisabled}
              onPress={openDefaultPicker}
            />
          ) : null}

          {mixedFallback ? (
            <Note>
              {m(
                msg(
                  "Fallback lists differ across environments. Add a model or clear fallbacks to align them.",
                ),
              )}
            </Note>
          ) : (
            chain.entries.map((selection, index) => {
              const position = chain.hasExplicitDefault ? index + 1 : index + 2;
              const isDefaultSlot = chain.hasExplicitDefault && index === 0;
              const info = describeModelSelection(modelTargets, selection, m);
              const provider = shownModels.providers?.find(
                (candidate) => candidate.instanceId === selection.instanceId,
              );
              const exhausted = provider
                ? exhaustedUsageWindow(provider, now, selection.model) !== undefined
                : false;
              const subtitle = [
                isDefaultSlot ? m(msg("Default")) : null,
                info.providerName,
                info.optionsSummary,
                exhausted ? m(msg("Out of usage")) : null,
                info.note,
              ]
                .filter((part): part is string => Boolean(part))
                .join(" · ");
              const slotDisabled = isDefaultSlot ? defaultDisabled : fallbackDisabled;
              const canMoveUp = chain.hasExplicitDefault
                ? !fallbackDisabled &&
                  index > 0 &&
                  !(defaultDisabled && (index === 0 || index === 1))
                : !fallbackDisabled && (index > 0 || !defaultDisabled);
              const canMoveDown =
                !fallbackDisabled &&
                index < chain.entries.length - 1 &&
                !(defaultDisabled && isDefaultSlot);
              const canRemove = isDefaultSlot
                ? !defaultDisabled && !(fallbackDisabled && chain.fallbacks.length > 0)
                : !fallbackDisabled;

              const openActions = () => {
                if (slotDisabled && !canMoveUp && !canMoveDown && !canRemove) return;
                const actions: Array<{ readonly title: string; readonly run: () => void }> = [];
                if (!slotDisabled) {
                  actions.push({
                    title: m(msg("Change model or effort")),
                    run: () => openSlotPicker(index, selection),
                  });
                }
                if (canMoveUp) {
                  actions.push({
                    title:
                      !chain.hasExplicitDefault && index === 0
                        ? m(msg("Set as default (#1)"))
                        : m(msg("Move up")),
                    run: () => {
                      const patch =
                        !chain.hasExplicitDefault && index === 0
                          ? promoteFallbackToDefault(chain.fallbacks, 0)
                          : reorderModelChain(chain, index, index - 1);
                      if (patch) commit(patch);
                    },
                  });
                }
                if (canMoveDown) {
                  actions.push({
                    title: m(msg("Move down")),
                    run: () => {
                      const patch = reorderModelChain(chain, index, index + 1);
                      if (patch) commit(patch);
                    },
                  });
                }
                if (canRemove) {
                  actions.push({
                    title: m(msg("Remove")),
                    run: () => {
                      const patch = removeModelChainEntry(chain, index);
                      if (patch) commit(patch);
                    },
                  });
                }
                if (actions.length === 0) return;
                void chooseOption(
                  `#${position} · ${info.label}`,
                  actions.map((action) => ({ title: action.title, selected: false })),
                ).then((chosen) => {
                  actions[chosen]?.run();
                });
              };

              const rowDisabled = slotDisabled && !canMoveUp && !canMoveDown && !canRemove;
              const row = (
                <GroupedRow
                  title={info.label}
                  subtitle={subtitle}
                  detail={`#${position}`}
                  chevron={!rowDisabled}
                  disabled={rowDisabled}
                  onPress={openActions}
                />
              );

              const rowKey = entryKeys[index]!;
              if (!canRemove) return <View key={rowKey}>{row}</View>;

              return (
                <SwipeActions
                  key={rowKey}
                  actions={[
                    {
                      id: "remove",
                      title: m(msg("Remove")),
                      accessibilityLabel: m(msg`Remove ${{ model: info.label }}`),
                      systemImage: "trash",
                      tone: "danger",
                    },
                  ]}
                  resetKey={rowKey}
                  background={theme.groupedCard}
                  onAction={(id) => {
                    if (id === "remove") {
                      const patch = removeModelChainEntry(chain, index);
                      if (patch) commit(patch);
                    }
                  }}
                >
                  {row}
                </SwipeActions>
              );
            })
          )}

          {fallbackDisabled ? null : (
            <GroupedRow
              icon="plus"
              title={m(msg("Add fallback model"))}
              disabled={fallbackDisabled}
              onPress={openAddPicker}
            />
          )}
        </GroupedSection>

        {!fallbackDisabled && (chain.fallbacks.length > 0 || mixedFallback) ? (
          <GroupedSection>
            <GroupedRow
              icon="trash"
              tint={theme.danger}
              title={m(msg("Clear fallback models"))}
              disabled={fallbackDisabled}
              onPress={() => commit(fallbackModelPatch([]))}
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
