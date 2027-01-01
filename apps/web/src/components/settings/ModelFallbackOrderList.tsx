import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  appendFallbackModel,
  modelFallbackChain,
  modelProviderNote,
  promoteFallbackToDefault,
  removeModelChainEntry,
  reorderModelChain,
  updateModelChainEntry,
} from "@t3tools/client-runtime/settings-models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsPatch, UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { exhaustedUsageWindow, resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon, PlusIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useNowAfterDeadlines } from "../../hooks/useDeadline";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

interface ModelFallbackOrderListProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly automaticSelection: ModelSelection | null;
  readonly mixedModel: boolean;
  readonly mixedFallback: boolean;
  readonly defaultDisabled?: boolean;
  readonly fallbackDisabled?: boolean;
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  readonly onUpdateSettings: (patch: ServerSettingsPatch) => void;
}

function selectionStatus(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  now: number,
  resolve: ReturnType<typeof useMessages>,
): { readonly kind: "ok" | "exhausted" | "unavailable"; readonly label: string | null } {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  if (
    !provider ||
    !entry?.enabled ||
    !entry.isAvailable ||
    !provider.installed ||
    provider.auth.status === "unauthenticated"
  ) {
    return {
      kind: "unavailable",
      label: modelProviderNote(
        entry && {
          ...entry,
          isAvailable: Boolean(
            entry.isAvailable && provider?.installed && provider.auth.status !== "unauthenticated",
          ),
        },
        resolve,
      ),
    };
  }
  if (exhaustedUsageWindow(provider, now, selection.model)) {
    return { kind: "exhausted", label: null };
  }
  return { kind: "ok", label: null };
}

/** Ordered list of default + fallback models (model + effort pairs) with drag and button reordering. */
export function ModelFallbackOrderList(props: ModelFallbackOrderListProps) {
  const gt = useGT();
  const m = useMessages();
  const {
    environmentId,
    projectId,
    settings,
    providers,
    entries,
    automaticSelection,
    mixedModel,
    mixedFallback,
    defaultDisabled = false,
    fallbackDisabled = false,
    getModelDisabledReason,
    onOpenProviderSetup,
    onUpdateSettings,
  } = props;

  const chain = modelFallbackChain(settings);
  const resolvedDefault = chain.defaultModel ?? automaticSelection;
  const resetDeadlines: number[] = [];
  const trackedInstanceIds = new Set([
    ...(resolvedDefault ? [resolvedDefault.instanceId] : []),
    ...chain.fallbacks.map((entry) => entry.instanceId),
  ]);
  for (const instanceId of trackedInstanceIds) {
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    for (const window of provider?.usageLimits?.windows ?? []) {
      if ((window.usedPercent ?? 0) < 100 || !window.resetsAt) continue;
      const resetsAtMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetsAtMs)) resetDeadlines.push(resetsAtMs);
    }
  }
  const now = useNowAfterDeadlines(resetDeadlines);
  const activeResolution =
    !mixedModel && !mixedFallback && resolvedDefault
      ? resolveNewThreadModelSelection({
          defaultSelection: resolvedDefault,
          fallbackSelections: chain.fallbacks,
          providers,
          settings,
          projectId,
          now,
        })
      : null;
  const activeFallbackIndex = activeResolution?.fallback?.fallbackIndex ?? null;

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const sortableIds = chain.entries.map((_, index) => `model-slot-${index}`);

  const validateSelection = (
    instanceId: ProviderInstanceId,
    model: string,
    errorTitle: string,
  ): boolean => {
    const reason = getModelDisabledReason(instanceId, model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: errorTitle,
        description: reason,
      });
      return false;
    }
    return true;
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const from = sortableIds.indexOf(String(event.active.id));
    const to = sortableIds.indexOf(String(event.over.id));
    if (fallbackDisabled) return;
    if (defaultDisabled && chain.hasExplicitDefault && (from === 0 || to === 0)) return;
    const patch = reorderModelChain(chain, from, to);
    if (patch) onUpdateSettings(patch);
  };

  const addSeedSelection = chain.entries.at(-1) ?? automaticSelection;
  const addModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    addSeedSelection?.instanceId,
    addSeedSelection?.model,
  );

  const automaticEntry = entries.find(
    (entry) => entry.instanceId === automaticSelection?.instanceId,
  );
  const automaticModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    automaticSelection?.instanceId,
    automaticSelection?.model,
  );
  const automaticDisabledReason = automaticSelection
    ? getModelDisabledReason(automaticSelection.instanceId, automaticSelection.model)
    : null;

  if (!addSeedSelection && entries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {mixedModel
          ? gt({ context: "values differ across targets" })`Mixed`
          : gt`No providers available`}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-lg border border-border/60 bg-background/40">
        {!chain.hasExplicitDefault ? (
          <div
            className={cn(
              "flex flex-wrap items-center gap-x-2 gap-y-1.5 py-2 ps-3 pe-2",
              chain.entries.length > 0 && "border-b border-border/60",
            )}
          >
            <span className="w-4 shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
              1
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {automaticSelection ? (
                <>
                  <ProviderModelPicker
                    environmentId={environmentId}
                    activeInstanceId={automaticSelection.instanceId}
                    model={automaticSelection.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={automaticModelOptions}
                    disabled={defaultDisabled}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    settingLabel={gt`Default model`}
                    {...(mixedModel ? { triggerLabel: gt`Automatic (mixed)` } : {})}
                    getModelDisabledReason={getModelDisabledReason}
                    onOpenProviderSetup={onOpenProviderSetup}
                    onInstanceModelChange={(instanceId, model) => {
                      if (!validateSelection(instanceId, model, gt`Default model not saved`)) {
                        return;
                      }
                      onUpdateSettings({
                        defaultModelSelection: pickModelSelection(
                          mixedModel ? null : automaticSelection,
                          instanceId,
                          model,
                          entries,
                        ),
                      });
                    }}
                  />
                  {!mixedModel && !automaticDisabledReason && !defaultDisabled && automaticEntry ? (
                    <TraitsPicker
                      provider={automaticEntry.driverKind}
                      models={automaticEntry.models}
                      model={automaticSelection.model}
                      modelOptions={automaticSelection.options ?? []}
                      closeOnClick={false}
                      allowPromptInjectedEffort={false}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) => {
                        if (
                          !validateSelection(
                            automaticSelection.instanceId,
                            automaticSelection.model,
                            gt`Default model not saved`,
                          )
                        ) {
                          return;
                        }
                        onUpdateSettings({
                          defaultModelSelection: createModelSelection(
                            automaticSelection.instanceId,
                            automaticSelection.model,
                            options,
                          ),
                        });
                      }}
                    />
                  ) : null}
                  <span className="rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                    <T>Automatic</T>
                  </span>
                </>
              ) : (
                <span className="text-sm text-muted-foreground">
                  <T>Automatic</T>
                </span>
              )}
            </div>
          </div>
        ) : null}

        {chain.entries.length > 0 && !mixedFallback ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
              <ol
                aria-label={gt`Default and fallback models in priority order`}
                className="divide-y divide-border/60"
              >
                {chain.entries.map((selection, index) => {
                  const slotId = sortableIds[index]!;
                  const position = chain.hasExplicitDefault ? index + 1 : index + 2;
                  const isDefaultSlot = chain.hasExplicitDefault && index === 0;
                  const fallbackPosition = chain.hasExplicitDefault ? index : index + 1;
                  const isActiveFallback =
                    !isDefaultSlot && activeFallbackIndex === fallbackPosition;
                  const entry = entries.find(
                    (candidate) => candidate.instanceId === selection.instanceId,
                  );
                  const modelOptions = getCustomModelOptionsByInstance(
                    settings,
                    providers,
                    selection.instanceId,
                    selection.model,
                    { keepHiddenSelection: true },
                  );
                  const status = selectionStatus(selection, providers, entries, now, m);
                  const disabledReason = getModelDisabledReason(
                    selection.instanceId,
                    selection.model,
                  );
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
                  const canDrag =
                    !fallbackDisabled &&
                    chain.entries.length > 1 &&
                    !(defaultDisabled && isDefaultSlot);
                  const canRemove = isDefaultSlot
                    ? !defaultDisabled && !(fallbackDisabled && chain.fallbacks.length > 0)
                    : !fallbackDisabled;

                  return (
                    <SortableModelRow
                      key={slotId}
                      id={slotId}
                      position={position}
                      isDefaultSlot={isDefaultSlot}
                      isActiveFallback={isActiveFallback}
                      status={status}
                      canDrag={canDrag}
                      canMoveUp={canMoveUp}
                      canMoveDown={canMoveDown}
                      canRemove={canRemove}
                      moveUpLabel={
                        !chain.hasExplicitDefault && index === 0
                          ? gt`Make fallback #1 the default model`
                          : gt`Move model #${{ position }} up`
                      }
                      moveDownLabel={gt`Move model #${{ position }} down`}
                      removeLabel={
                        isDefaultSlot
                          ? gt`Remove default model`
                          : gt`Remove fallback model #${{ position: fallbackPosition }}`
                      }
                      onMoveUp={() => {
                        if (!chain.hasExplicitDefault && index === 0) {
                          const patch = promoteFallbackToDefault(chain.fallbacks, 0);
                          if (patch) onUpdateSettings(patch);
                          return;
                        }
                        const patch = reorderModelChain(chain, index, index - 1);
                        if (patch) onUpdateSettings(patch);
                      }}
                      onMoveDown={() => {
                        const patch = reorderModelChain(chain, index, index + 1);
                        if (patch) onUpdateSettings(patch);
                      }}
                      onRemove={() => {
                        const patch = removeModelChainEntry(chain, index);
                        if (patch) onUpdateSettings(patch);
                      }}
                    >
                      <ProviderModelPicker
                        environmentId={environmentId}
                        activeInstanceId={selection.instanceId}
                        model={selection.model}
                        lockedProvider={null}
                        instanceEntries={entries}
                        modelOptionsByInstance={modelOptions}
                        disabled={slotDisabled}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        settingLabel={
                          isDefaultSlot
                            ? gt`Default model`
                            : gt`Fallback model #${{ position: fallbackPosition }}`
                        }
                        {...(isDefaultSlot && mixedModel
                          ? {
                              triggerLabel: gt({
                                context: "values differ across targets",
                              })`Mixed`,
                            }
                          : {})}
                        getModelDisabledReason={getModelDisabledReason}
                        onOpenProviderSetup={onOpenProviderSetup}
                        onInstanceModelChange={(instanceId, model) => {
                          if (
                            !validateSelection(
                              instanceId,
                              model,
                              isDefaultSlot
                                ? gt`Default model not saved`
                                : gt`Fallback model not saved`,
                            )
                          ) {
                            return;
                          }
                          const picked = pickModelSelection(
                            isDefaultSlot && mixedModel ? null : selection,
                            instanceId,
                            model,
                            entries,
                          );
                          const patch = updateModelChainEntry(chain, index, picked);
                          if (patch) onUpdateSettings(patch);
                        }}
                      />
                      {entry &&
                      !(isDefaultSlot && mixedModel) &&
                      !disabledReason &&
                      !slotDisabled ? (
                        <TraitsPicker
                          provider={entry.driverKind}
                          models={entry.models}
                          model={selection.model}
                          modelOptions={selection.options ?? []}
                          closeOnClick={false}
                          allowPromptInjectedEffort={false}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          onModelOptionsChange={(options) => {
                            const updated = createModelSelection(
                              selection.instanceId,
                              selection.model,
                              options,
                            );
                            const patch = updateModelChainEntry(chain, index, updated);
                            if (patch) onUpdateSettings(patch);
                          }}
                        />
                      ) : null}
                    </SortableModelRow>
                  );
                })}
              </ol>
            </SortableContext>
          </DndContext>
        ) : mixedFallback ? (
          <div className="px-3 py-2 text-xs text-muted-foreground">
            <T>
              Fallback lists differ across selected environments. Add a fallback or reset to align
              them.
            </T>
          </div>
        ) : null}

        {addSeedSelection && !fallbackDisabled ? (
          <div
            className={cn(
              "flex items-center justify-between gap-2 px-3 py-2",
              (chain.entries.length > 0 || !chain.hasExplicitDefault || mixedFallback) &&
                "border-t border-border/60",
            )}
          >
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={addSeedSelection.instanceId}
              model={addSeedSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={addModelOptions}
              triggerClassName={cn(
                SETTINGS_PICKER_TRIGGER_CLASSNAME,
                "border-dashed text-muted-foreground hover:text-foreground",
              )}
              settingLabel={gt`Add fallback model`}
              triggerLabel={gt`Add fallback model`}
              triggerSuffix={<PlusIcon className="size-3.5 shrink-0 opacity-75" />}
              getModelDisabledReason={getModelDisabledReason}
              onOpenProviderSetup={onOpenProviderSetup}
              onInstanceModelChange={(instanceId, model) => {
                if (!validateSelection(instanceId, model, gt`Fallback model not saved`)) {
                  return;
                }
                const picked = pickModelSelection(null, instanceId, model, entries);
                onUpdateSettings(appendFallbackModel(mixedFallback ? [] : chain.fallbacks, picked));
              }}
            />
            {chain.entries.length > 1 && !mixedFallback ? (
              <span className="hidden text-2xs text-muted-foreground sm:inline">
                <T>Drag or use arrows to reorder</T>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SortableModelRow(props: {
  readonly id: string;
  readonly position: number;
  readonly isDefaultSlot: boolean;
  readonly isActiveFallback: boolean;
  readonly status: {
    readonly kind: "ok" | "exhausted" | "unavailable";
    readonly label: string | null;
  };
  readonly canDrag: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canRemove: boolean;
  readonly moveUpLabel: string;
  readonly moveDownLabel: string;
  readonly removeLabel: string;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: props.id, disabled: !props.canDrag });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1.5 py-2 ps-2 pe-1.5",
        isDragging && "relative z-10 rounded-lg bg-background shadow-md ring-1 ring-border",
      )}
    >
      <div className="flex shrink-0 items-center gap-1">
        {props.canDrag ? (
          <span
            ref={setActivatorNodeRef}
            {...listeners}
            aria-hidden
            className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/65 hover:text-foreground active:cursor-grabbing"
          >
            <GripVerticalIcon className="size-3.5" />
          </span>
        ) : (
          <span aria-hidden className="w-1 shrink-0" />
        )}
        <span
          className={cn(
            "w-4 shrink-0 text-center text-xs tabular-nums",
            props.isDefaultSlot ? "font-semibold text-foreground" : "text-muted-foreground",
          )}
        >
          {props.position}
        </span>
      </div>

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {props.children}
        {props.isDefaultSlot ? (
          <span className="rounded-sm bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
            <T>Default</T>
          </span>
        ) : null}
        {props.isActiveFallback ? (
          <span className="rounded-sm bg-success/12 px-1.5 py-0.5 text-2xs font-medium text-success-foreground">
            <T>Active</T>
          </span>
        ) : props.status.kind === "exhausted" ? (
          <span className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-2xs text-warning-foreground">
            <T>Out of usage</T>
          </span>
        ) : props.status.kind === "unavailable" ? (
          props.status.label ? (
            <SharedTooltipTrigger
              render={
                <span className="rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground" />
              }
              label={props.status.label}
            >
              <T>Unavailable</T>
            </SharedTooltipTrigger>
          ) : (
            <span className="rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              <T>Unavailable</T>
            </span>
          )
        ) : null}
      </div>

      <div className="ms-auto flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={!props.canMoveUp}
          aria-label={props.moveUpLabel}
          onClick={props.onMoveUp}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={!props.canMoveDown}
          aria-label={props.moveDownLabel}
          onClick={props.onMoveDown}
        >
          <ArrowDownIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={!props.canRemove}
          aria-label={props.removeLabel}
          onClick={props.onRemove}
        >
          <XIcon />
        </Button>
      </div>
    </li>
  );
}
