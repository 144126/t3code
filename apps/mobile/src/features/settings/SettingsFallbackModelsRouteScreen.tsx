import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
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
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  resolveFallbackModelSelections,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { environmentServerConfigsAtom } from "../../state/server";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  managedSettingReason,
  planServerSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

function useModelSettingTargets(targets: readonly ScopedMobileSettingsTarget[]) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return targets.map(({ environment, projectId, settings }) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: configs.get(environment.environmentId)?.providers ?? null,
  }));
}

/** Row on Settings -> Threads showing the fallback model summary and opening the full order screen. */
export function FallbackModelsSettingRow(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { value, note } = describeFallbackModelsSetting(useModelSettingTargets(props.targets), m);
  return (
    <ListRow
      icon="arrow.triangle.2.circlepath"
      label={gt`Fallback models`}
      detail={value}
      {...(note === null ? {} : { description: note, oneLine: true })}
      disabled={props.disabled}
      onPress={() => navigation.navigate("SettingsFallbackModels")}
    />
  );
}

/** Manages the ordered list of default + fallback models (model + effort pairs) on mobile. */
export function SettingsFallbackModelsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { targets, canWriteSettings } = useScopedSettingsTargets();
  const modelTargets = useModelSettingTargets(targets);
  const writeSettings = useSettingsWriter();
  const reference = targets[0] ?? null;
  const shownModels = modelTargets[0];
  const [rowHeight, setRowHeight] = useState(64);
  const [drag, setDrag] = useState<{ readonly index: number; readonly translation: number } | null>(
    null,
  );
  const [drops, setDrops] = useState(0);
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  const chain = reference
    ? modelFallbackChain(reference.settings)
    : { hasExplicitDefault: false, defaultModel: null, fallbacks: [], entries: [] };
  const mixedFallback =
    targets.length > 1 &&
    targets.some(
      (target) =>
        !Equal.equals(
          resolveFallbackModelSelections(target.settings),
          resolveFallbackModelSelections(targets[0]!.settings),
        ),
    );
  const mixedDefault =
    targets.length > 1 &&
    targets.some(
      (target) =>
        !Equal.equals(
          target.settings.defaultModelSelection,
          targets[0]!.settings.defaultModelSelection,
        ),
    );
  const disabled = !canWriteSettings || targets.length === 0;
  const defaultManaged = managedSettingReason(targets, ["defaultModelSelection"], m);
  const fallbackManaged = managedSettingReason(
    targets,
    ["fallbackModelSelection", "fallbackModelSelections"],
    m,
  );
  const defaultDisabled = disabled || defaultManaged !== undefined;
  const fallbackDisabled = disabled || fallbackManaged !== undefined;
  const managedNote = defaultManaged ?? fallbackManaged;
  const now = useNowMinuteMs();
  const entryKeys = modelChainEntryKeys(chain.entries);

  const applyPatch = (patch: ServerSettingsPatch) => {
    if (disabled) return;
    const selections = [
      ...(patch.defaultModelSelection ? [patch.defaultModelSelection] : []),
      ...(patch.fallbackModelSelections ?? []),
    ];
    const { keeps, note } = skipTargetsWithoutModel(
      modelTargets,
      selections.length === 0 || shownModels === undefined
        ? () => true
        : (target) =>
            selections.every((selection) =>
              offersPickedModel({ shown: shownModels, selection })(target),
            ),
      m,
    );
    if (note !== null) Dialog.alert(note);
    const plan = (current: typeof targets) =>
      planServerSettingsWrites(
        current.filter(
          ({ environment, projectId }) =>
            !keeps({ environmentId: environment.environmentId, projectId }),
        ),
        false,
        patch,
      );
    saving.current = saving.current.then(() => writeSettings(targets, plan));
  };

  const dropIndex = (fromIndex: number, translation: number) => {
    const delta = Math.round(translation / Math.max(rowHeight, 44));
    return Math.max(0, Math.min(chain.entries.length - 1, fromIndex + delta));
  };
  const dragFrom = drag?.index ?? -1;
  const dragTo = drag === null ? -1 : dropIndex(drag.index, drag.translation);

  return (
    <SettingsScreen title={gt`Fallback models`} menus={[environmentMenu]}>
      <ScrollView
        scrollEnabled={drag === null}
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!reference ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <SettingsSection
              title={gt`Model order`}
              footer={
                managedNote ??
                gt`Tried from top to bottom for new threads and when a model runs out mid-thread. Drag handles to reorder, tap any model to edit its model or effort, or swipe left to remove.`
              }
            >
              {!chain.hasExplicitDefault ? (
                <ListRow
                  label={gt`1 · Automatic`}
                  description={
                    mixedDefault
                      ? gt`Defaults differ across environments`
                      : gt`Uses current thread or provider default`
                  }
                  disabled={defaultDisabled}
                  onPress={() =>
                    navigation.navigate("SettingsModel", { setting: "defaultModelSelection" })
                  }
                />
              ) : null}

              {mixedFallback ? (
                <View className="border-t border-border-subtle px-4 py-3">
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Fallback lists differ across environments. Add a model or clear fallbacks to align them.`}
                  </Text>
                </View>
              ) : (
                chain.entries.map((selection, index) => {
                  const position = chain.hasExplicitDefault ? index + 1 : index + 2;
                  const isDefaultSlot = chain.hasExplicitDefault && index === 0;
                  const info = describeModelSelection(modelTargets, selection, m);
                  const provider = shownModels?.providers?.find(
                    (candidate) => candidate.instanceId === selection.instanceId,
                  );
                  const exhausted = provider
                    ? exhaustedUsageWindow(provider, now, selection.model) !== undefined
                    : false;
                  const subtitleParts = [
                    isDefaultSlot ? gt`Default` : null,
                    info.providerName,
                    info.optionsSummary,
                    exhausted ? gt`Out of usage` : null,
                    info.note,
                  ].filter((part): part is string => Boolean(part));
                  const shift =
                    dragFrom === -1 || index === dragFrom
                      ? 0
                      : dragFrom < dragTo && index > dragFrom && index <= dragTo
                        ? -rowHeight
                        : dragFrom > dragTo && index < dragFrom && index >= dragTo
                          ? rowHeight
                          : 0;
                  const hasTopBorder = !chain.hasExplicitDefault || index > 0;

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
                  const canReorder =
                    !fallbackDisabled &&
                    chain.entries.length > 1 &&
                    !(defaultDisabled && isDefaultSlot);
                  const canRemove = isDefaultSlot
                    ? !defaultDisabled && !(fallbackDisabled && chain.fallbacks.length > 0)
                    : !fallbackDisabled;

                  return (
                    <FallbackOrderRow
                      key={`${entryKeys[index]}:${drops}`}
                      position={position}
                      count={chain.entries.length}
                      title={`${position} · ${info.label}`}
                      subtitle={subtitleParts.join(" · ")}
                      hasTopBorder={hasTopBorder}
                      reorderable={canReorder}
                      canMoveUp={canMoveUp}
                      canMoveDown={canMoveDown}
                      canRemove={canRemove}
                      disabled={slotDisabled}
                      offset={index === dragFrom ? (drag?.translation ?? 0) : shift}
                      lifted={index === dragFrom}
                      onHeight={setRowHeight}
                      onPress={() =>
                        navigation.navigate("SettingsFallbackModelPicker", {
                          mode: "edit",
                          index,
                        })
                      }
                      onDragStart={() => setDrag({ index, translation: 0 })}
                      onDragMove={(translation) => setDrag({ index, translation })}
                      onDragEnd={(translation, cancelled) => {
                        setDrag(null);
                        setDrops((count) => count + 1);
                        if (cancelled) return;
                        const to = dropIndex(index, translation);
                        if (
                          defaultDisabled &&
                          chain.hasExplicitDefault &&
                          (index === 0 || to === 0)
                        ) {
                          return;
                        }
                        const patch = reorderModelChain(chain, index, to);
                        if (patch) applyPatch(patch);
                      }}
                      onStep={(direction) => {
                        if (direction === "up" && !chain.hasExplicitDefault && index === 0) {
                          if (defaultDisabled) return;
                          const patch = promoteFallbackToDefault(chain.fallbacks, 0);
                          if (patch) applyPatch(patch);
                          return;
                        }
                        const to = direction === "up" ? index - 1 : index + 1;
                        if (
                          defaultDisabled &&
                          chain.hasExplicitDefault &&
                          (index === 0 || to === 0)
                        ) {
                          return;
                        }
                        const patch = reorderModelChain(chain, index, to);
                        if (patch) applyPatch(patch);
                      }}
                      onRemove={() => {
                        if (!canRemove) return;
                        const patch = removeModelChainEntry(chain, index);
                        if (patch) applyPatch(patch);
                      }}
                    />
                  );
                })
              )}

              {fallbackDisabled ? null : (
                <View
                  className={cn(
                    (chain.entries.length > 0 || !chain.hasExplicitDefault || mixedFallback) &&
                      "border-t border-border-subtle",
                  )}
                >
                  <ListActionRow
                    icon="plus"
                    label={gt`Add fallback model`}
                    disabled={fallbackDisabled}
                    onPress={() =>
                      navigation.navigate("SettingsFallbackModelPicker", { mode: "add" })
                    }
                  />
                </View>
              )}
            </SettingsSection>

            {!fallbackDisabled && (chain.fallbacks.length > 0 || mixedFallback) ? (
              <SettingsSection>
                <ListActionRow
                  tone="danger"
                  icon="trash"
                  label={gt`Clear fallback models`}
                  disabled={fallbackDisabled}
                  onPress={() => applyPatch(fallbackModelPatch([]))}
                />
              </SettingsSection>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function FallbackOrderRow(props: {
  readonly position: number;
  readonly count: number;
  readonly title: string;
  readonly subtitle: string;
  readonly hasTopBorder: boolean;
  readonly reorderable: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canRemove: boolean;
  readonly disabled: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onPress: () => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { lifted, offset } = props;
  const { width: windowWidth } = useWindowDimensions();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));

  const row = (
    <View className="flex-row items-center bg-grouped-card">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${props.title}, ${props.subtitle}`}
        disabled={props.disabled}
        onPress={props.onPress}
        android_ripple={{ color: rippleStyle.backgroundColor }}
        unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
        className="min-w-0 flex-1 bg-grouped-card"
      >
        <ListRowLayout label={props.title} description={props.subtitle} oneLine />
      </RowPressable>
      {props.reorderable ? (
        <SettingsDragHandle
          title={props.title}
          canMoveUp={props.canMoveUp}
          canMoveDown={props.canMoveDown}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
    </View>
  );

  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn(
        props.hasTopBorder && !lifted && "border-t border-border-subtle",
        lifted && "bg-grouped-card shadow-md",
      )}
    >
      {!props.canRemove ? (
        row
      ) : (
        <ThreadSwipeable
          backgroundColor="transparent"
          fullSwipeAction="primary"
          fullSwipeWidth={windowWidth - 40}
          onDelete={props.onRemove}
          primaryAction={{
            accessibilityLabel: gt`Remove ${{ model: props.title }}`,
            destructive: true,
            icon: "trash",
            label: gt`Remove`,
            onPress: props.onRemove,
          }}
          secondaryAction={null}
          threadKey={`fallback-model:${props.position}:${props.title}`}
          threadTitle={props.title}
        >
          {() => row}
        </ThreadSwipeable>
      )}
    </Reanimated.View>
  );
}

/** Picks or edits one model + effort entry in the fallback order. */
export function SettingsFallbackModelPickerRouteScreen({
  route,
}: StaticScreenProps<
  { readonly mode: "add" } | { readonly mode: "edit"; readonly index: number }
>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { targets } = useScopedSettingsTargets();
  const modelTargets = useModelSettingTargets(targets);
  const writeSettings = useSettingsWriter();
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const chain = shown
    ? modelFallbackChain(shown.settings)
    : { hasExplicitDefault: false, defaultModel: null, fallbacks: [], entries: [] };

  // When adding, picking a model appends it and switches this sheet to editing that slot so the
  // user can pick its effort level immediately without reopening the picker.
  const [activeIndex, setActiveIndex] = useState<number | null>(
    route.params.mode === "edit" ? route.params.index : null,
  );
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  // Keep optimistic chain state so immediate effort changes right after adding a model
  // build on the newly appended slot even before the server snapshot arrives back.
  const [optimisticChain, setOptimisticChain] = useState<ReturnType<
    typeof modelFallbackChain
  > | null>(null);
  const optimisticChainRef = useRef<ReturnType<typeof modelFallbackChain> | null>(null);
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  const currentChain = optimisticChain ?? chain;
  const savedSelection = activeIndex !== null ? (currentChain.entries[activeIndex] ?? null) : null;
  const selection = picked ?? savedSelection;

  const persist = (patch: ServerSettingsPatch, selectionToCheck: ModelSelection | null) => {
    if (targets.length === 0) {
      Dialog.alert(gt`The environment is not connected. Reconnect it and try again.`);
      return;
    }
    const { keeps, note } = skipTargetsWithoutModel(
      modelTargets,
      selectionToCheck === null || shownModels === undefined
        ? () => true
        : offersPickedModel({ shown: shownModels, selection: selectionToCheck }),
      m,
    );
    if (note !== null) Dialog.alert(note);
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
      const landed = await writeSettings(targets, plan);
      if (!landed) {
        optimisticChainRef.current = null;
        setOptimisticChain(null);
        setPicked(null);
      }
    });
  };

  const applyChainPatch = (
    base: ReturnType<typeof modelFallbackChain>,
    patch: ServerSettingsPatch,
  ) => {
    const nextDefault =
      patch.defaultModelSelection !== undefined ? patch.defaultModelSelection : base.defaultModel;
    const nextFallbacks =
      patch.fallbackModelSelections !== undefined ? patch.fallbackModelSelections : base.fallbacks;
    const nextChain = modelFallbackChain({
      defaultModelSelection: nextDefault,
      fallbackModelSelection: nextFallbacks[0] ?? null,
      fallbackModelSelections: nextFallbacks,
    });
    optimisticChainRef.current = nextChain;
    setOptimisticChain(nextChain);
  };

  const handleSelectModel = (next: ModelSelection) => {
    setPicked(next);
    const base = optimisticChainRef.current ?? chain;
    if (activeIndex === null) {
      const nextIndex = base.entries.length;
      setActiveIndex(nextIndex);
      const patch = appendFallbackModel(base.fallbacks, next);
      applyChainPatch(base, patch);
      persist(patch, next);
      return;
    }
    const patch = updateModelChainEntry(base, activeIndex, next);
    if (patch) {
      applyChainPatch(base, patch);
      persist(patch, next);
    }
  };

  const handleRemove = () => {
    if (activeIndex === null) return;
    const base = optimisticChainRef.current ?? chain;
    const patch = removeModelChainEntry(base, activeIndex);
    if (patch) {
      applyChainPatch(base, patch);
      persist(patch, null);
    }
  };

  const environmentConfig = shown && configs.get(shown.environment.environmentId);
  const canRemoveActive =
    activeIndex !== null &&
    !(
      currentChain.hasExplicitDefault &&
      activeIndex === 0 &&
      managedSettingReason(targets, ["defaultModelSelection"], m) !== undefined
    ) &&
    !(
      (!currentChain.hasExplicitDefault || activeIndex > 0) &&
      managedSettingReason(targets, ["fallbackModelSelection", "fallbackModelSelections"], m) !==
        undefined
    );
  return (
    <ThreadSettingsPickerScreen
      environmentId={shown?.environment.environmentId ?? null}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(
        buildModelOptions(environmentConfig, selection, undefined, null),
      )}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      keepOpenOnSelect
      {...(canRemoveActive
        ? {
            noModel: {
              label:
                currentChain.hasExplicitDefault &&
                activeIndex === 0 &&
                currentChain.fallbacks.length === 0
                  ? gt`Automatic`
                  : gt`Remove from order`,
              selected: false,
              onSelect: handleRemove,
            },
          }
        : {})}
      onSelectModel={(option) => handleSelectModel(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) handleSelectModel({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
