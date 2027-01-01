import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { resolveFallbackModelSelections } from "@t3tools/contracts/settings";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { projectHasThreadsAtom } from "../../state/project-has-threads";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import type { QueuedThreadCreation, QueuedThreadMessage } from "../../state/thread-outbox-model";
import { stickyComposerModelSelectionAtom } from "../../state/use-composer-drafts";
import { vcsEnvironment } from "../../state/vcs";
import { workspaceConnections } from "../../state/workspace";
import { resolveNewThreadRuntimeMode } from "../threads/thread-settings-options";

/** The project new threads start in: the last one used, else the first on a connected computer. */
function defaultProject(recent: ReadonlyArray<{ environmentId: string; projectId: string }>) {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const last = AsyncResult.isSuccess(preferences) ? preferences.value.lastThreadProject : undefined;
  const connected = new Set<string>(
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const projects = appAtomRegistry
    .get(environmentProjects.projectsAtom)
    .filter((project) => project.archivedAt == null && connected.has(project.environmentId));
  for (const ref of last ? [last, ...recent] : recent) {
    const project = projects.find(
      (entry) => entry.environmentId === ref.environmentId && entry.id === ref.projectId,
    );
    if (project) return project;
  }
  return projects[0] ?? null;
}

function modelFor(project: EnvironmentProject, config: ServerConfig, chosen: unknown) {
  const usable = (selection: Parameters<typeof resolveDefaultableModelSelection>[1]) =>
    resolveDefaultableModelSelection(config, selection, project.id);
  const projectDefault = usable(chosen as Parameters<typeof usable>[0]);
  const sticky = usable(appAtomRegistry.get(stickyComposerModelSelectionAtom));
  return resolveNewThreadModelSelection({
    defaultSelection: resolveNewTaskModelSelection({
      draftSelection: null,
      projectDefaultSelection: projectDefault,
      stickySelection: sticky,
      modelOptions: buildModelOptions(config, projectDefault ?? sticky, undefined, project.id),
    }),
    explicitSelection: projectDefault ? null : sticky,
    fallbackSelections: resolveFallbackModelSelections(config.settings),
    providers: config.providers,
    settings: config.settings,
    projectId: project.id,
    now: Date.now(),
  }).selection;
}

/** A new worktree needs a base; without one the thread starts in the project folder. */
async function workspaceFor(
  project: EnvironmentProject,
  mode: "local" | "worktree",
  startFromOrigin: boolean,
): Promise<QueuedThreadCreation> {
  const local = {
    projectId: project.id,
    projectTitle: project.title,
    projectCwd: project.workspaceRoot,
    workspaceMode: "local" as const,
    branch: null,
    worktreePath: null,
  };
  if (mode === "local") return local;
  const refs = await executeAtomQuery(
    appAtomRegistry,
    vcsEnvironment.listRefs({
      environmentId: project.environmentId,
      input: { cwd: project.workspaceRoot, limit: 100 },
    }),
  );
  if (!AsyncResult.isSuccess(refs)) return local;
  const base =
    refs.value.refs.find((ref) => ref.isDefault) ?? refs.value.refs.find((ref) => ref.current);
  if (!base) return local;
  return {
    ...local,
    workspaceMode: "worktree",
    branch: base.name,
    ...(startFromOrigin ? { startFromOrigin: true } : {}),
  };
}

/** What sending from an untouched new-thread screen would send. Null when nothing is connected. */
export async function newThreadMessage(
  text: string,
  recent: ReadonlyArray<{ environmentId: string; projectId: string }>,
): Promise<QueuedThreadMessage | null> {
  const project = defaultProject(recent);
  if (!project) return null;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(project.environmentId));
  if (!config) return null;
  const projectSettings = resolveProjectSettings(config.settings, project.id, project, null);
  const { settings } = projectSettings;
  const modelSelection = modelFor(project, config, settings.defaultModelSelection);
  if (!modelSelection) return null;
  const mode = isScratchProject(project, config.scratchWorkspaceRoot)
    ? "local"
    : resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project.workspaceRoot,
        newProjectsRoot: config.newProjectsRoot,
        projectHasThreads: appAtomRegistry.get(
          projectHasThreadsAtom(project.environmentId)(project.id),
        ),
      });
  const metadata = makeTurnCommandMetadata();
  return {
    environmentId: project.environmentId,
    threadId: ThreadId.make(metadata.threadId),
    messageId: MessageId.make(metadata.messageId),
    commandId: CommandId.make(metadata.commandId),
    text,
    attachments: [],
    modelSelection,
    runtimeMode: resolveNewThreadRuntimeMode(
      undefined,
      settings.defaultRuntimeMode,
      config.managedPolicy,
    ),
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    creation: await workspaceFor(project, mode, settings.newWorktreesStartFromOrigin),
    createdAt: metadata.createdAt,
  };
}
