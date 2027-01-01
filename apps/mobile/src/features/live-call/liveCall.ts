import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { readAloudText } from "@t3tools/shared/read-aloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react-native";
import { AppRegistry, AppState } from "react-native";

import { wakeConnections } from "../../connection/call-wakeups";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { liveCall } from "../../native/liveCall";
import type { LiveCallEvent, LiveCallModule } from "../../native/liveCall.types";
import { phononSpeech } from "../../native/phononSpeech";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "../../state/pending-thread-creation";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import {
  environmentThreadDetails,
  environmentThreadShells,
  searchThreadShellsAtom,
} from "../../state/threads";
import { ensureComposerDraftsLoaded } from "../../state/use-composer-drafts";
import { threadDeepLinkOnScreen } from "../agent-awareness/notificationPayload";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { readAloudController } from "../read-aloud/playback";
import { newThreadMessage } from "./newThreadMessage";
import { speakable } from "./speakable";

const PICKER_THREADS = 40;

/** Goes with the first words of a call: a spoken reply must be written to be heard. */
const CALL_NOTE =
  "(We are on a live voice call. Your replies are read aloud to me and I answer by talking. Keep them short, in plain sentences, and say one short line before you start longer work.)";

type Items = OrchestrationV2ThreadProjection["visibleTurnItems"];
const NO_ITEMS: Items = [];

const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
function parseThreadKey(key: string): ScopedThreadRef {
  const [environmentId, threadId] = JSON.parse(key) as [string, string];
  return { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) };
}

/** A thread whose creation is still on its way must not be loaded yet. */
const itemsAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  return Atom.make((get): Items => {
    const { detailRef } = selectThreadCreationDetail({
      threadRef,
      threadKey: scopedThreadKey(threadRef.environmentId, threadRef.threadId),
      queuedMessagesByThreadKey: get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
      outcomes: get(pendingThreadCreationOutcomesAtom),
    });
    return detailRef ? get(environmentThreadDetails.visibleTurnItemsAtom(detailRef)) : NO_ITEMS;
  });
});

const requestsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    // Loads nothing by itself while the thread is still being created.
    if (get(itemsAtom(key)) === NO_ITEMS) return null;
    return get(environmentThreadDetails.pendingRequestsAtom(parseThreadKey(key)));
  }),
);

const recentThreads = () =>
  appAtomRegistry
    .get(searchThreadShellsAtom)
    .filter((thread) => thread.lineage.relationshipToParent !== "subagent")
    .map((thread) => ({
      thread,
      at: Date.parse(thread.latestUserMessageAt ?? thread.updatedAt),
    }))
    .sort((left, right) => right.at - left.at)
    .slice(0, PICKER_THREADS)
    .map(({ thread }) => thread);

function sendThreads(native: LiveCallModule) {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  void native.setThreads(
    recentThreads().map((thread) => ({
      key: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      title: thread.title,
      detail:
        projects.find(
          (project) =>
            project.environmentId === thread.environmentId && project.id === thread.projectId,
        )?.title ?? "",
    })),
  );
}

function voiceSettings() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return (
    (AsyncResult.isSuccess(preferences) ? preferences.value.readAloud : undefined) ??
    DEFAULT_READ_ALOUD_SETTINGS
  );
}

const CALL_WORK = Symbol("live-call");

/** One call in one thread: what is said goes in, and the replies to it are read out. */
class Conversation {
  private readonly releases: Array<() => void> = [];
  /** How much of each reply was said already. */
  private readonly spoken = new Map<string, number>();
  private readonly asked = new Set<string>();
  /** Replies before this message are old. */
  private lastSent: MessageId | null = null;
  private failed: string | null = null;
  private introduced = false;
  /** The computer has not shown the last message yet. */
  private waiting = false;
  private closed = false;
  private sending = Promise.resolve();

  constructor(
    private readonly native: LiveCallModule,
    readonly id: number,
    private ref: ScopedThreadRef | null,
    private readonly openThread: (ref: ScopedThreadRef) => void,
  ) {
    if (ref) {
      this.failed = this.failedRun(ref);
      this.follow(ref);
    }
  }

  addBackgroundEnvironments(environments: Set<EnvironmentId>): void {
    if (this.ref) {
      environments.add(this.ref.environmentId);
      return;
    }
    for (const project of appAtomRegistry.get(environmentProjects.projectsAtom)) {
      environments.add(project.environmentId);
    }
  }

  matchesDictationOwner(ownerKey: string | null): boolean {
    return (
      this.ref !== null &&
      ownerKey !== null &&
      ownerKey === `${this.ref.environmentId}:${this.ref.threadId}`
    );
  }

  close() {
    this.closed = true;
    for (const release of this.releases) release();
  }

  private follow(ref: ScopedThreadRef) {
    const key = threadKey(ref);
    this.releases.push(
      appAtomRegistry.subscribe(itemsAtom(key), (items) => this.read(items), { immediate: true }),
      appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(ref), () =>
        this.showWork(ref),
      ),
      appAtomRegistry.subscribe(
        requestsAtom(key),
        (requests) => {
          const open = [...(requests?.userInputs ?? []), ...(requests?.approvals ?? [])];
          for (const { requestId } of open) {
            if (this.asked.has(requestId)) continue;
            this.asked.add(requestId);
            if (this.lastSent) this.say("I need an answer from you in the app.");
          }
        },
        { immediate: true },
      ),
    );
  }

  private failedRun(ref: ScopedThreadRef) {
    const run = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))?.latestRun;
    return run?.status === "failed" ? run.runId : null;
  }

  private showWork(ref: ScopedThreadRef) {
    const failed = this.failedRun(ref);
    if (failed !== null && failed !== this.failed) {
      this.failed = failed;
      this.say("The agent stopped with an error.");
    }
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    void this.native.working(this.id, this.waiting || shell?.runtime?.activeRunId != null);
  }

  private stopWaiting() {
    this.waiting = false;
    void this.native.working(this.id, false);
  }

  private read(items: Items) {
    const sent = items.findLastIndex(
      ({ item }) => item.type === "user_message" && item.messageId === this.lastSent,
    );
    if (sent === -1) return;
    this.waiting = false;
    for (const { item } of items.slice(sent + 1)) {
      if (item.type !== "assistant_message") continue;
      const from = this.spoken.get(item.id) ?? 0;
      const part = speakable(item.text, from, !item.streaming, from === 0);
      if (part.next === from) continue;
      this.spoken.set(item.id, part.next);
      this.say(readAloudText(part.markdown, true));
    }
  }

  private say(text: string) {
    const settings = voiceSettings();
    if (!phononSpeech) return;
    const voice = phononSpeech.voice(settings);
    for (const line of phononSpeech.lines(text))
      void this.native.say(this.id, line, voice, settings.speed);
  }

  /** In order, as the first message makes the thread that the next ones go to. */
  heard(text: string) {
    this.waiting = true;
    void this.native.working(this.id, true);
    this.sending = this.sending
      .then(() => this.send(text))
      .catch((error: unknown) => {
        console.warn("[live-call] could not send", error);
        this.stopWaiting();
        this.say("That did not go through. Please say it again.");
      });
  }

  private async send(words: string) {
    const text = this.introduced ? words : `${words}\n\n${CALL_NOTE}`;
    const { ref } = this;
    if (ref === null) {
      const message = await newThreadMessage(
        text,
        recentThreads().map(({ environmentId, projectId }) => ({ environmentId, projectId })),
      );
      if (!message) {
        this.stopWaiting();
        this.say("I can't reach your computer right now.");
        return;
      }
      this.lastSent = message.messageId;
      await enqueueThreadOutboxMessage(message);
      const created = { environmentId: message.environmentId, threadId: message.threadId };
      this.ref = created;
      this.introduced = true;
      if (this.closed) return;
      this.follow(created);
      refreshBackgroundUse();
      syncDictationState();
      void this.native.setCallThread(this.id, threadKey(created));
      if (AppState.currentState === "active") this.openThread(created);
      return;
    }
    const metadata = makeQueuedMessageMetadata();
    const messageId = MessageId.make(metadata.messageId);
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
    const starting =
      shell?.runtime?.status === "preparing" || shell?.runtime?.status === "starting";
    const running = shell?.runtime?.activeRunId != null || workflow?.activeRun != null;
    this.lastSent = messageId;
    await enqueueThreadOutboxMessage({
      environmentId: ref.environmentId,
      threadId: ref.threadId,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text,
      attachments: [],
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      // Talking over the agent is meant for what it is doing now.
      ...(running || starting
        ? {
            dispatchMode:
              !starting && workflow?.canPromoteToSteer ? ("steer" as const) : ("queue" as const),
          }
        : {}),
      createdAt: metadata.createdAt,
    });
    this.introduced = true;
  }
}

const conversations = new Map<number, Conversation>();
let syncDictationState: () => void = () => {};

/** Without this a connection closes soon after the user leaves the app, for every live call. */
function refreshBackgroundUse() {
  const environments = new Set<EnvironmentId>();
  for (const conversation of conversations.values()) {
    conversation.addBackgroundEnvironments(environments);
  }
  setBackgroundUse(CALL_WORK, [...environments]);
}

function handle(
  native: LiveCallModule,
  event: LiveCallEvent,
  open: (ref: ScopedThreadRef) => void,
) {
  switch (event.type) {
    case "call": {
      readAloudController.stop();
      // A connection can die unnoticed while the app sleeps; the first words should not find out.
      wakeConnections();
      const conversation = new Conversation(
        native,
        event.id,
        event.thread === null ? null : parseThreadKey(event.thread),
        open,
      );
      conversations.set(event.id, conversation);
      refreshBackgroundUse();
      syncDictationState();
      return;
    }
    case "said":
      conversations.get(event.id)?.heard(event.text);
      return;
    case "end": {
      const conversation = conversations.get(event.id);
      if (!conversation) return;
      conversations.delete(event.id);
      conversation.close();
      refreshBackgroundUse();
      syncDictationState();
      return;
    }
    case "threads":
      sendThreads(native);
      return;
    case "rest":
      return;
  }
}

/** Tells the button which thread is on screen. Called on every navigation. */
export function setLiveCallPathname(pathname: string) {
  if (!liveCall) return;
  const link = threadDeepLinkOnScreen(pathname)?.split("/");
  const [environmentId, threadId] = (link ?? []).slice(2).map(decodeURIComponent);
  void liveCall.setOpenThread(
    environmentId && threadId ? JSON.stringify([environmentId, threadId]) : null,
  );
}

export const liveCallEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && preferences.value.liveCallEnabled === true;
}).pipe(Atom.withLabel("mobile:live-call-enabled"));

/** Shows or hides the floating button; false when Android has not allowed it yet. */
async function showButton(native: LiveCallModule) {
  if (!appAtomRegistry.get(liveCallEnabledAtom)) {
    await native.hide();
    return;
  }
  // Android starts a microphone service only for an app that is on screen.
  if (AppState.currentState !== "active") return;
  sendThreads(native);
  const m = await getMessages();
  await native.show({
    start: m(msg("Start live call")),
    end: m(msg("End live call")),
    newThread: m(msg("New thread")),
    notification: m(msg("Live call button is on")),
    calls: m(msg("Live calls")),
    mute: m(msg("Mute")),
    unmute: m(msg("Unmute")),
    endCall: m(msg("End")),
  });
}

export function installLiveCall(navigate: (href: string) => void): () => void {
  const native = liveCall;
  if (!native) return () => {};
  ensureComposerDraftsLoaded();
  const open = (ref: ScopedThreadRef) =>
    navigate(
      `/threads/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}`,
    );
  // Runs from the first tap until the call and picker are closed, which keeps timers and
  // connections going behind other apps.
  AppRegistry.registerHeadlessTask("T3LiveCall", () => async () => {
    for (;;) {
      const event = await native.next();
      try {
        handle(native, event, open);
      } catch (error) {
        console.warn("[live-call] event failed", event.type, error);
      }
      if (event.type === "rest") return;
    }
  });
  const voiceInput = appAtomRegistry.get(voiceInputAtom).session;
  let sentDictation: boolean | null = null;
  syncDictationState = () => {
    const snapshot = voiceInput.getSnapshot();
    const active = voiceInputBlocksSubmission(snapshot.state);
    for (const conversation of conversations.values()) {
      void native.setHeld(
        conversation.id,
        active && conversation.matchesDictationOwner(snapshot.ownerKey),
      );
    }
    if (active !== sentDictation) {
      sentDictation = active;
      void native.setDictation(active);
    }
  };
  const unsubscribeDictation = voiceInput.subscribe(syncDictationState);
  syncDictationState();
  const update = () =>
    void showButton(native).catch((error: unknown) =>
      console.warn("[live-call] could not show the button", error),
    );
  const unsubscribe = appAtomRegistry.subscribe(liveCallEnabledAtom, update, { immediate: true });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") update();
  });
  return () => {
    unsubscribe();
    appState.remove();
    unsubscribeDictation();
    syncDictationState = () => {};
    sentDictation = null;
    void native.setDictation(false);
  };
}
