import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveFallbackModelSelections,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveUsageLimitFallbackSelection } from "@t3tools/shared/usageLimits";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { explicitlyRequested } from "./LimitRecoveryRequest.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, usageLimitFallbackCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

// A fallback chain never walks further than this when collecting the models a thread tried.
const MAX_FALLBACK_CHAIN_DEPTH = 16;

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const due = DueHint.make();
  // Only failures after startup trigger a mid-thread fallback, so old usage-limited threads
  // stay asleep until the user resumes them, while a server restart misses no live failure.
  const fallbackSince = yield* DateTime.now;
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

  const triedRunSelections = Effect.fn("UsageLimitRecoveryWorker.triedRunSelections")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const selections: Array<ModelSelection> = [];
    const seen = new Set<string>();
    let current: OrchestrationV2Run | undefined = yield* projections.getRun(threadId, runId);
    for (let depth = 0; current !== undefined && depth < MAX_FALLBACK_CHAIN_DEPTH; depth++) {
      if (seen.has(current.id)) break;
      seen.add(current.id);
      selections.push(current.modelSelection);
      const previousId = current.manualContinuationOfRunId ?? current.usageLimitContinuationOfRunId;
      if (previousId === undefined) break;
      current = yield* projections.getRun(threadId, previousId);
    }
    return selections;
  });

  const fallbackCommandFor = Effect.fn("UsageLimitRecoveryWorker.fallbackCommand")(function* (
    candidate: ProjectionStore.ProjectionLimitRecoveryCandidate,
    preferences: ServerSettingsValues,
    providerSnapshots: ReadonlyArray<ServerProvider>,
    now: DateTime.Utc,
  ) {
    const fallbackSelections = resolveFallbackModelSelections(preferences);
    if (fallbackSelections.length === 0 || !candidate.latestRunId) return null;
    // Delegated children and workflow steps keep their own retry rules.
    if (
      candidate.lineage.relationshipToParent === "subagent" ||
      candidate.lineage.workflowStep === true
    )
      return null;
    if (
      candidate.snoozedUntil != null &&
      DateTime.toEpochMillis(candidate.snoozedUntil) > DateTime.toEpochMillis(now)
    )
      return null;
    // A person who chose to wait for the reset keeps that choice.
    const recovery = candidate.limitRecovery;
    if (
      recovery?.runId === candidate.latestRunId &&
      recovery.autoResume &&
      explicitlyRequested(recovery)
    )
      return null;
    const appThread = yield* projections.getThread(candidate.id);
    const triedSelections = yield* triedRunSelections(candidate.id, candidate.latestRunId);
    const failedSelection = triedSelections[0];
    if (failedSelection === undefined) return null;
    // A model the user picked after the failure is their choice to keep.
    if (
      appThread.modelSelection.instanceId !== failedSelection.instanceId ||
      appThread.modelSelection.model !== failedSelection.model
    )
      return null;
    const projectSettings = resolveProjectSettings(preferences, appThread.projectId, null).settings;
    const fallback = resolveUsageLimitFallbackSelection({
      failedSelection,
      triedSelections,
      defaultSelection: projectSettings.defaultModelSelection,
      fallbackSelections,
      providers: providerSnapshots,
      now: DateTime.toEpochMillis(now),
      settings: preferences,
      projectId: appThread.projectId,
    });
    return fallback === null ? null : usageLimitFallbackCommand(candidate, fallback.selection);
  });

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const providerSnapshots = yield* providers.getProviders;
    const fallbackSelections = resolveFallbackModelSelections(preferences);
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(fallbackSelections.length > 0 ? { fallbackSince } : {}),
    });
    let acted = false;
    for (const thread of candidates) {
      const fallbackCommand = yield* fallbackCommandFor(
        thread,
        preferences,
        providerSnapshots,
        now,
      );
      const command =
        fallbackCommand ??
        limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
        );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
