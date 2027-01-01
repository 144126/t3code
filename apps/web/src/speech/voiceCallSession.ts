import { getEnvironmentVoiceCallStreamUrl } from "@t3tools/client-runtime/voice-input";
import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { VoiceCallServerEvent, type VoiceCallClientCommand } from "@t3tools/contracts/voiceCall";
import { speakable, VOICE_CALL_NOTE } from "@t3tools/shared/liveCall";
import { cleanPhononText, readAloudText } from "@t3tools/shared/read-aloud";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { DraftId } from "../composerDraftStore";
import {
  getClientSettings,
  readEnvironmentSettings,
  updateClientSettings,
} from "../hooks/useSettings";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPreparedConnection } from "../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
} from "../state/threads";
import { DEFAULT_INTERACTION_MODE } from "../types";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { readAloudController } from "./readAloud";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import captureWorkletUrl from "./voiceCallCaptureWorklet.ts?worker&url";
import playbackWorkletUrl from "./voiceCallPlaybackWorklet.ts?worker&url";
import { cancelAllVoiceInputSessions } from "./voiceInputSession";

const decodeServerEvent = Schema.decodeUnknownSync(Schema.fromJsonString(VoiceCallServerEvent));

const VOICE_CALL_BACKGROUND_KEY = Symbol("desktop-voice-call");
const LEVEL_HISTORY_LENGTH = 512;
const HEARTBEAT_INTERVAL_MS = 25_000;

export type VoiceCallStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "user-speaking"
  | "transcribing"
  | "thinking"
  | "speaking"
  | "error";

export interface VoiceCallSnapshot {
  readonly status: VoiceCallStatus;
  readonly ownerKey: string | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly draftId: DraftId | null;
  readonly environmentId: EnvironmentId | null;
  readonly threadTitle: string | null;
  readonly muted: boolean;
  readonly startedAt: number | null;
  readonly lastHeardText: string | null;
  readonly error: string | null;
  readonly vadEngine: "silero" | "energy" | null;
  readonly smartTurn: boolean;
  readonly echoCancellationActive: boolean | null;
}

export interface VoiceCallStartTarget {
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly draftId: DraftId | null;
  readonly threadTitle: string;
  readonly runtimeMode: RuntimeMode;
  readonly canSteer: () => boolean;
  readonly openThread?: (() => void) | undefined;
  /** Sends the first spoken turn when a call starts on an uncreated draft thread. */
  readonly sendDraftTurn?: ((text: string) => Promise<boolean> | boolean) | undefined;
}

const IDLE_SNAPSHOT: VoiceCallSnapshot = {
  status: "idle",
  ownerKey: null,
  threadRef: null,
  draftId: null,
  environmentId: null,
  threadTitle: null,
  muted: false,
  startedAt: null,
  lastHeardText: null,
  error: null,
  vadEngine: null,
  smartTurn: false,
  echoCancellationActive: null,
};

export const SILENT_VOICE_CALL_LEVEL_HISTORY = new Float32Array(LEVEL_HISTORY_LENGTH);

/** Opens microphone capture with browser AEC enabled so Chromium cancels AudioContext TTS output. */
async function openCallMicrophone(microphoneId: string, signal: AbortSignal): Promise<MediaStream> {
  const baseAudio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  };
  const constraints: MediaStreamConstraints = {
    audio: microphoneId ? { ...baseAudio, deviceId: { exact: microphoneId } } : baseAudio,
  };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
    if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError")) {
      throw error;
    }
    signal.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudio });
  }
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    signal.throwIfAborted();
  }
  return stream;
}

function buildTranscriptionOptions(environmentId: EnvironmentId): SpeechTranscriptionOptions {
  const clientSettings = getClientSettings();
  const envSettings = readEnvironmentSettings(environmentId);
  const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
    personal: clientSettings.speechCustomWords,
    project: envSettings?.speechProjectCustomWords ?? [],
    hints: [],
  });
  return {
    ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    speechLanguage: clientSettings.speechLanguage,
    speechTranslateToEnglish: clientSettings.speechTranslateToEnglish,
    speechCustomWords,
    ...(speechHints.length > 0 ? { speechHints } : {}),
    speechRemoveFillerWords: clientSettings.speechRemoveFillerWords,
    speechSilenceFiltering: clientSettings.speechSilenceFiltering,
  };
}

function resolveCallTtsSettings() {
  const readAloud = getClientSettings().readAloud ?? DEFAULT_READ_ALOUD_SETTINGS;
  return {
    model: readAloud.provider === "local" ? readAloud.model : "",
    voice: readAloud.provider === "local" ? readAloud.voice : "",
    speed: readAloud.speed,
    language: readAloud.language,
    skipCodeBlocks: readAloud.skipCodeBlocks,
  };
}

class VoiceCallController {
  private snapshot: VoiceCallSnapshot = IDLE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(LEVEL_HISTORY_LENGTH);
  private readonly presentedOwners = new Map<string, number>();
  private readonly presentationListeners = new Set<() => void>();

  private sessionAbort: AbortController | null = null;
  private socket: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private captureContext: AudioContext | null = null;
  private captureWorklet: AudioWorkletNode | null = null;
  private playbackContext: AudioContext | null = null;
  private playbackWorklet: AudioWorkletNode | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private threadUnsubscribers: Array<() => void> = [];

  private activeTarget: VoiceCallStartTarget | null = null;
  private boundRef: ScopedThreadRef | null = null;
  private runtimeMode: RuntimeMode = "approval-required";
  private introduced = false;
  private waitingForReply = false;
  private agentWorking = false;
  private userSpeaking = false;
  private transcribing = false;
  private aiPlaying = false;
  private lastSentMessageId: MessageId | null = null;
  private lastFailedRunId: string | null = null;
  private readonly spokenOffsets = new Map<string, number>();
  private readonly dismissedMessages = new Set<string>();
  private readonly announcedRequests = new Set<string>();
  private currentTtsSampleRate = 24_000;
  private speakSeq = 0;
  private minAcceptedSpeakSeq = 0;
  private acceptingPcm = false;
  private sendQueue: Promise<void> = Promise.resolve();
  private generation = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceCallSnapshot => this.snapshot;

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  presentOwner(ownerKey: string): () => void {
    this.presentedOwners.set(ownerKey, (this.presentedOwners.get(ownerKey) ?? 0) + 1);
    for (const listener of this.presentationListeners) listener();
    return () => {
      const next = (this.presentedOwners.get(ownerKey) ?? 1) - 1;
      if (next > 0) this.presentedOwners.set(ownerKey, next);
      else this.presentedOwners.delete(ownerKey);
      for (const listener of this.presentationListeners) listener();
    };
  }

  readonly subscribePresentation = (listener: () => void): (() => void) => {
    this.presentationListeners.add(listener);
    return () => this.presentationListeners.delete(listener);
  };

  isOwnerPresented(ownerKey: string | null): boolean {
    return ownerKey !== null && this.presentedOwners.has(ownerKey);
  }

  openCallThread(): void {
    this.activeTarget?.openThread?.();
  }

  /** Updates live metadata (e.g. when a draft promotes to a server thread or gets renamed). */
  adoptTarget(target: VoiceCallStartTarget): void {
    if (this.snapshot.status === "idle") return;
    const matchesOwner =
      this.snapshot.ownerKey === target.ownerKey ||
      (this.snapshot.threadRef !== null &&
        this.snapshot.threadRef.environmentId === target.environmentId &&
        this.snapshot.threadRef.threadId === target.threadId) ||
      (this.snapshot.draftId !== null && this.snapshot.draftId === target.draftId);
    if (!matchesOwner) return;

    this.activeTarget = target;
    this.runtimeMode = target.runtimeMode;
    const nextRef = scopeThreadRef(target.environmentId, target.threadId);
    if (
      target.isServerThread &&
      (this.boundRef === null ||
        this.boundRef.environmentId !== nextRef.environmentId ||
        this.boundRef.threadId !== nextRef.threadId)
    ) {
      this.bindThread(nextRef);
    }
    this.publish({
      ...this.snapshot,
      ownerKey: target.ownerKey,
      threadRef: target.isServerThread ? nextRef : this.snapshot.threadRef,
      threadTitle: target.threadTitle || this.snapshot.threadTitle,
    });
  }

  async start(target: VoiceCallStartTarget): Promise<void> {
    if (this.snapshot.status !== "idle" && this.snapshot.status !== "error") {
      if (this.snapshot.ownerKey === target.ownerKey) {
        this.stop();
        return;
      }
      this.stop();
    }

    const gen = ++this.generation;
    readAloudController.stop();
    cancelAllVoiceInputSessions();

    const prepared = readPreparedConnection(target.environmentId);
    if (!prepared) {
      this.publish({
        ...IDLE_SNAPSHOT,
        status: "error",
        ownerKey: target.ownerKey,
        environmentId: target.environmentId,
        threadTitle: target.threadTitle,
        error: mSource(msg("Connect to this environment before starting a voice call.")),
      });
      return;
    }

    const abort = new AbortController();
    this.sessionAbort = abort;
    this.activeTarget = target;
    this.runtimeMode = target.runtimeMode;
    this.introduced = false;
    this.waitingForReply = false;
    this.agentWorking = false;
    this.userSpeaking = false;
    this.transcribing = false;
    this.aiPlaying = false;
    this.lastSentMessageId = null;
    this.spokenOffsets.clear();
    this.dismissedMessages.clear();
    this.announcedRequests.clear();
    this.minAcceptedSpeakSeq = this.speakSeq + 1;
    this.acceptingPcm = false;
    this.levelHistory.fill(0);
    this.notifyLevels();

    const initialRef = target.isServerThread
      ? scopeThreadRef(target.environmentId, target.threadId)
      : null;

    this.publish({
      status: "connecting",
      ownerKey: target.ownerKey,
      threadRef: initialRef,
      draftId: target.draftId,
      environmentId: target.environmentId,
      threadTitle: target.threadTitle,
      muted: false,
      startedAt: Date.now(),
      lastHeardText: null,
      error: null,
      vadEngine: null,
      smartTurn: false,
      echoCancellationActive: null,
    });

    setBackgroundUse(VOICE_CALL_BACKGROUND_KEY, [target.environmentId]);

    const openedStream: { current: MediaStream | null } = { current: null };
    try {
      const micId = await chooseRecordingMicrophone();
      abort.signal.throwIfAborted();

      const [mediaStream, wsUrl] = await Promise.all([
        openCallMicrophone(micId, abort.signal).then((media) => {
          openedStream.current = media;
          return media;
        }),
        runEnvironmentSpeech(getEnvironmentVoiceCallStreamUrl(prepared), { signal: abort.signal }),
      ]);
      if (this.generation !== gen || abort.signal.aborted) {
        mediaStream.getTracks().forEach((track) => track.stop());
        return;
      }

      this.stream = mediaStream;
      openedStream.current = null;
      const track = mediaStream.getAudioTracks()[0];
      const rawEc = track?.getSettings?.().echoCancellation as boolean | string | undefined;
      const echoCancellationActive =
        typeof rawEc === "boolean" ? rawEc : typeof rawEc === "string" ? rawEc !== "false" : null;
      if (track) {
        track.addEventListener(
          "ended",
          () => {
            if (this.generation === gen) {
              this.fail("The microphone disconnected.");
            }
          },
          { once: true },
        );
      }

      // Single playback AudioContext feeding destination directly so Chromium AEC cancels TTS.
      const playbackContext = new AudioContext({ latencyHint: "interactive" });
      this.playbackContext = playbackContext;
      await playbackContext.audioWorklet.addModule(playbackWorkletUrl);
      if (this.generation !== gen || abort.signal.aborted) return;

      const playbackWorklet = new AudioWorkletNode(playbackContext, "t3-voice-call-playback", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      this.playbackWorklet = playbackWorklet;
      playbackWorklet.connect(playbackContext.destination);
      const tts = resolveCallTtsSettings();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      playbackWorklet.port.postMessage({ kind: "speed", value: tts.speed });
      playbackWorklet.port.onmessage = ({
        data,
      }: MessageEvent<{ kind: "level"; value: number } | { kind: "speaking"; value: boolean }>) => {
        if (this.generation !== gen) return;
        if (data.kind === "level") {
          if (this.aiPlaying && !this.userSpeaking) {
            this.pushLevel(data.value);
          }
          return;
        }
        if (data.kind === "speaking") {
          this.aiPlaying = data.value;
          this.sendCommand({ type: "playback_state", speaking: data.value });
          this.syncDerivedStatus();
        }
      };
      await playbackContext.resume();
      if (this.generation !== gen || abort.signal.aborted) return;

      // Capture AudioContext resamples mic frames to 512-sample 16 kHz PCM16 for Silero VAD.
      const captureContext = new AudioContext({ latencyHint: "interactive" });
      this.captureContext = captureContext;
      await captureContext.audioWorklet.addModule(captureWorkletUrl);
      if (this.generation !== gen || abort.signal.aborted) return;

      const captureWorklet = new AudioWorkletNode(captureContext, "t3-voice-call-capture", {
        channelCount: 1,
      });
      this.captureWorklet = captureWorklet;
      if (this.snapshot.muted) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        captureWorklet.port.postMessage({ kind: "mute", value: true });
      }
      captureContext.createMediaStreamSource(mediaStream).connect(captureWorklet);
      captureWorklet.connect(captureContext.destination);
      captureWorklet.port.onmessage = ({
        data,
      }: MessageEvent<
        { kind: "level"; value: number } | { kind: "frame"; buffer: ArrayBuffer }
      >) => {
        if (this.generation !== gen) return;
        if (data.kind === "level") {
          if (!this.aiPlaying || this.userSpeaking) {
            this.pushLevel(data.value);
          }
          return;
        }
        if (
          data.kind === "frame" &&
          this.socket &&
          this.socket.readyState === WebSocket.OPEN &&
          !this.snapshot.muted
        ) {
          this.socket.send(data.buffer);
        }
      };
      await captureContext.resume();
      if (this.generation !== gen || abort.signal.aborted) return;

      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      this.socket = ws;

      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(abort.signal.reason ?? new Error("Voice call cancelled."));
        abort.signal.addEventListener("abort", onAbort, { once: true });
        ws.addEventListener(
          "open",
          () => {
            abort.signal.removeEventListener("abort", onAbort);
            resolve();
          },
          { once: true },
        );
        ws.addEventListener(
          "error",
          () => {
            abort.signal.removeEventListener("abort", onAbort);
            reject(new Error("Could not connect the voice call stream."));
          },
          { once: true },
        );
      });
      if (this.generation !== gen || abort.signal.aborted) return;

      ws.addEventListener("message", ({ data }) => {
        if (this.generation !== gen) return;
        if (typeof data === "string") {
          this.handleServerEvent(data);
        } else if (data instanceof ArrayBuffer) {
          if (!this.acceptingPcm) return;
          this.playbackWorklet?.port.postMessage(
            { kind: "pcm", buffer: data, sampleRate: this.currentTtsSampleRate },
            [data],
          );
        }
      });
      ws.addEventListener("close", () => {
        if (
          this.generation === gen &&
          this.snapshot.status !== "idle" &&
          this.snapshot.status !== "error"
        ) {
          this.stop();
        }
      });
      ws.addEventListener("error", () => {
        if (this.generation === gen) {
          this.fail("The voice call connection dropped.");
        }
      });

      this.sendCommand({
        type: "start",
        options: buildTranscriptionOptions(target.environmentId),
        tts: {
          model: tts.model,
          voice: tts.voice,
          speed: tts.speed,
          language: tts.language,
        },
        muted: this.snapshot.muted,
      });

      if (initialRef) {
        this.bindThread(initialRef);
      }

      this.heartbeatTimer = setInterval(() => {
        if (this.generation === gen && this.socket?.readyState === WebSocket.OPEN) {
          this.sendCommand({ type: "playback_state", speaking: this.aiPlaying });
        }
      }, HEARTBEAT_INTERVAL_MS);

      this.publish({
        ...this.snapshot,
        echoCancellationActive,
      });
    } catch (error) {
      openedStream.current?.getTracks().forEach((track) => track.stop());
      if (this.generation !== gen) return;
      const message = error instanceof Error ? error.message : "Could not start the voice call.";
      this.fail(message);
    }
  }

  toggleMute(): void {
    if (this.snapshot.status === "idle" || this.snapshot.status === "error") return;
    const muted = !this.snapshot.muted;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.captureWorklet?.port.postMessage({ kind: "mute", value: muted });
    this.sendCommand({ type: "mute", muted });
    if (muted) {
      this.userSpeaking = false;
      this.transcribing = false;
    }
    this.publish({ ...this.snapshot, muted });
    this.syncDerivedStatus();
  }

  /** Silences AI speech immediately without hanging up the call. */
  interruptSpeech(): void {
    if (this.snapshot.status === "idle") return;
    this.minAcceptedSpeakSeq = this.speakSeq + 1;
    this.acceptingPcm = false;
    this.dismissActiveAssistantMessages();
    this.sendCommand({ type: "cancel_tts" });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.playbackWorklet?.port.postMessage({ kind: "clear" });
    this.aiPlaying = false;
    this.syncDerivedStatus();
  }

  setSpeed(speed: number): void {
    const current = getClientSettings().readAloud ?? DEFAULT_READ_ALOUD_SETTINGS;
    void updateClientSettings({ readAloud: { ...current, speed } });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.playbackWorklet?.port.postMessage({ kind: "speed", value: speed });
    if (this.socket?.readyState === WebSocket.OPEN) {
      const tts = resolveCallTtsSettings();
      this.sendCommand({
        type: "tts_settings",
        tts: {
          model: tts.model,
          voice: tts.voice,
          speed,
          language: tts.language,
        },
      });
    }
  }

  dismissError(): void {
    if (this.snapshot.status === "error") {
      this.publish(IDLE_SNAPSHOT);
    }
  }

  stop(): void {
    this.generation += 1;
    this.teardownResources();
    this.publish(IDLE_SNAPSHOT);
  }

  private fail(message: string): void {
    const prev = this.snapshot;
    this.generation += 1;
    this.teardownResources();
    this.publish({
      ...IDLE_SNAPSHOT,
      status: "error",
      ownerKey: prev.ownerKey,
      threadRef: prev.threadRef,
      draftId: prev.draftId,
      environmentId: prev.environmentId,
      threadTitle: prev.threadTitle,
      error: message,
    });
  }

  private teardownResources(): void {
    setBackgroundUse(VOICE_CALL_BACKGROUND_KEY, []);
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const unsub of this.threadUnsubscribers) unsub();
    this.threadUnsubscribers = [];
    this.boundRef = null;
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    if (this.socket) {
      try {
        if (this.socket.readyState === WebSocket.OPEN) {
          this.socket.send(JSON.stringify({ type: "stop" }));
        }
        this.socket.close();
      } catch {
        // Ignore teardown socket errors.
      }
      this.socket = null;
    }
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      this.captureWorklet?.port.postMessage({ kind: "stop" });
      this.captureWorklet?.disconnect();
      this.captureWorklet?.port.close();
    } catch {}
    this.captureWorklet = null;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      this.playbackWorklet?.port.postMessage({ kind: "stop" });
      this.playbackWorklet?.disconnect();
      this.playbackWorklet?.port.close();
    } catch {}
    this.playbackWorklet = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.captureContext?.close().catch(() => {});
    this.captureContext = null;
    void this.playbackContext?.close().catch(() => {});
    this.playbackContext = null;
    this.userSpeaking = false;
    this.transcribing = false;
    this.aiPlaying = false;
    this.waitingForReply = false;
    this.agentWorking = false;
    this.levelHistory.fill(0);
    this.notifyLevels();
  }

  private sendCommand(command: VoiceCallClientCommand): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(command));
  }

  private pushLevel(value: number): void {
    this.levelHistory.copyWithin(0, 1);
    this.levelHistory[LEVEL_HISTORY_LENGTH - 1] = value;
    this.notifyLevels();
  }

  private notifyLevels(): void {
    for (const listener of this.levelListeners) listener();
  }

  private publish(next: VoiceCallSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private syncDerivedStatus(): void {
    if (this.snapshot.status === "idle" || this.snapshot.status === "error") return;
    if (this.snapshot.status === "connecting" && this.snapshot.vadEngine === null) return;

    const status: VoiceCallStatus = this.userSpeaking
      ? "user-speaking"
      : this.transcribing
        ? "transcribing"
        : this.aiPlaying
          ? "speaking"
          : this.waitingForReply || this.agentWorking
            ? "thinking"
            : "listening";

    if (status !== this.snapshot.status) {
      this.publish({ ...this.snapshot, status });
    }
  }

  private handleServerEvent(raw: string): void {
    let event: VoiceCallServerEvent;
    try {
      event = decodeServerEvent(raw);
    } catch {
      return;
    }
    switch (event.type) {
      case "ready":
        this.currentTtsSampleRate = event.ttsSampleRate;
        this.publish({
          ...this.snapshot,
          status: this.waitingForReply || this.agentWorking ? "thinking" : "listening",
          vadEngine: event.vadEngine,
          smartTurn: event.smartTurn,
        });
        return;
      case "vad":
        this.userSpeaking = event.speaking;
        if (event.speaking && event.bargeIn) {
          // Pause playback with a 20 ms fade while confirming whether this is real speech or "mhm".
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.playbackWorklet?.port.postMessage({ kind: "pause" });
        }
        this.syncDerivedStatus();
        return;
      case "barge_in_resume":
        this.userSpeaking = false;
        this.transcribing = false;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.playbackWorklet?.port.postMessage({ kind: "resume" });
        this.syncDerivedStatus();
        return;
      case "barge_in_commit":
        this.minAcceptedSpeakSeq = this.speakSeq + 1;
        this.acceptingPcm = false;
        this.dismissActiveAssistantMessages();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.playbackWorklet?.port.postMessage({ kind: "clear" });
        this.aiPlaying = false;
        this.syncDerivedStatus();
        return;
      case "transcribing":
        this.userSpeaking = false;
        this.transcribing = true;
        this.syncDerivedStatus();
        return;
      case "transcript":
        this.userSpeaking = false;
        this.transcribing = false;
        if (event.interrupted) {
          this.minAcceptedSpeakSeq = this.speakSeq + 1;
          this.acceptingPcm = false;
          this.dismissActiveAssistantMessages();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.playbackWorklet?.port.postMessage({ kind: "clear" });
          this.aiPlaying = false;
        }
        this.publish({ ...this.snapshot, lastHeardText: event.text });
        this.enqueueUserTurn(event.text);
        return;
      case "tts_start": {
        const seq = Number(event.id.replace(/^call-/, ""));
        this.acceptingPcm = Number.isFinite(seq) && seq >= this.minAcceptedSpeakSeq;
        if (this.acceptingPcm) {
          this.currentTtsSampleRate = event.sampleRate;
        }
        return;
      }
      case "tts_end":
        if (this.acceptingPcm) {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.playbackWorklet?.port.postMessage({ kind: "end" });
        }
        this.acceptingPcm = false;
        return;
      case "tts_error":
        this.publish({ ...this.snapshot, error: event.message });
        return;
      case "error":
        this.fail(event.message);
        return;
    }
  }

  private dismissActiveAssistantMessages(): void {
    if (!this.boundRef) return;
    const items = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(this.boundRef));
    for (const entry of items) {
      if (entry.item.type === "assistant_message") {
        this.dismissedMessages.add(entry.item.id);
      }
    }
  }

  private bindThread(ref: ScopedThreadRef): void {
    for (const unsub of this.threadUnsubscribers) unsub();
    this.threadUnsubscribers = [];
    this.boundRef = ref;

    const initialShell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    this.lastFailedRunId =
      initialShell?.latestRun?.status === "failed" ? initialShell.latestRun.runId : null;
    this.agentWorking = initialShell?.runtime?.activeRunId != null;

    // Seed existing assistant messages as already read so old history is never spoken.
    const existingItems = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(ref));
    for (const entry of existingItems) {
      if (entry.item.type === "assistant_message") {
        this.dismissedMessages.add(entry.item.id);
      }
    }
    const existingRequests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
    for (const req of [
      ...(existingRequests?.approvals ?? []),
      ...(existingRequests?.userInputs ?? []),
    ]) {
      this.announcedRequests.add(req.requestId);
    }

    this.threadUnsubscribers.push(
      appAtomRegistry.subscribe(
        environmentThreadDetails.visibleTurnItemsAtom(ref),
        (items) => this.handleThreadItems(items),
        { immediate: true },
      ),
      appAtomRegistry.subscribe(
        environmentThreadShells.threadShellAtom(ref),
        (shell) => {
          const failedId = shell?.latestRun?.status === "failed" ? shell.latestRun.runId : null;
          if (failedId !== null && failedId !== this.lastFailedRunId) {
            this.lastFailedRunId = failedId;
            this.waitingForReply = false;
            this.speakLine("The agent stopped with an error.");
          }
          this.agentWorking = shell?.runtime?.activeRunId != null;
          if (!this.agentWorking) this.waitingForReply = false;
          this.syncDerivedStatus();
        },
        { immediate: true },
      ),
      appAtomRegistry.subscribe(
        environmentThreadDetails.pendingRequestsAtom(ref),
        (requests) => {
          if (!this.lastSentMessageId && !this.introduced) return;
          for (const approval of requests?.approvals ?? []) {
            if (this.announcedRequests.has(approval.requestId)) continue;
            this.announcedRequests.add(approval.requestId);
            this.speakLine("I need your okay in the app.");
          }
          for (const input of requests?.userInputs ?? []) {
            if (this.announcedRequests.has(input.requestId)) continue;
            this.announcedRequests.add(input.requestId);
            this.speakLine("I asked you a question on screen.");
          }
        },
        { immediate: true },
      ),
    );
  }

  private handleThreadItems(items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>): void {
    if (this.snapshot.status === "idle" || this.snapshot.status === "error") return;
    let startIndex = -1;
    if (this.lastSentMessageId !== null) {
      startIndex = items.findLastIndex(
        ({ item }) => item.type === "user_message" && item.messageId === this.lastSentMessageId,
      );
    } else if (this.introduced) {
      // Draft promotion: match the newest user message created after this call's first turn.
      startIndex = items.findLastIndex(({ item }) => item.type === "user_message");
      if (startIndex !== -1) {
        const matched = items[startIndex]?.item;
        if (matched?.type === "user_message") {
          this.lastSentMessageId = matched.messageId;
        }
      }
    }
    if (startIndex === -1) return;

    const skipCodeBlocks = resolveCallTtsSettings().skipCodeBlocks;
    for (const { item } of items.slice(startIndex + 1)) {
      if (item.type !== "assistant_message") continue;
      if (this.dismissedMessages.has(item.id)) continue;
      this.waitingForReply = false;
      const from = this.spokenOffsets.get(item.id) ?? 0;
      const part = speakable(item.text, from, !item.streaming, from === 0);
      if (part.next === from) continue;
      this.spokenOffsets.set(item.id, part.next);
      const spoken = cleanPhononText(readAloudText(part.markdown, skipCodeBlocks)).trim();
      if (spoken) {
        this.speakLine(spoken);
      }
    }
    this.syncDerivedStatus();
  }

  private speakLine(text: string): void {
    const cleaned = text.trim();
    if (!cleaned || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const tts = resolveCallTtsSettings();
    this.sendCommand({
      type: "speak",
      id: `call-${++this.speakSeq}`,
      text: cleaned,
      model: tts.model,
      voice: tts.voice,
      language: tts.language,
    });
  }

  private enqueueUserTurn(words: string): void {
    const gen = this.generation;
    this.waitingForReply = true;
    this.syncDerivedStatus();
    this.sendQueue = this.sendQueue
      .then(() => this.dispatchUserTurn(words, gen))
      .catch((error: unknown) => {
        if (this.generation !== gen) return;
        this.waitingForReply = false;
        this.syncDerivedStatus();
        this.speakLine("That did not go through. Please say it again.");
        console.warn("[voice-call] failed to send turn", error);
      });
  }

  private async dispatchUserTurn(words: string, gen: number): Promise<void> {
    if (this.generation !== gen) return;
    const trimmed = words.trim();
    if (!trimmed) return;
    const text =
      this.introduced || trimmed.startsWith("/") ? trimmed : `${trimmed}\n\n${VOICE_CALL_NOTE}`;

    // First turn on an uncreated draft thread uses ChatView's native draft creation/promotion flow.
    if (this.boundRef === null && this.activeTarget && !this.activeTarget.isServerThread) {
      const sendDraft = this.activeTarget.sendDraftTurn;
      if (!sendDraft) {
        throw new Error("Open the thread to start the first turn.");
      }
      const ref = scopeThreadRef(this.activeTarget.environmentId, this.activeTarget.threadId);
      this.introduced = true;
      const accepted = await sendDraft(text);
      if (this.generation !== gen) return;
      if (!accepted) {
        this.introduced = false;
        throw new Error("Could not send the first message.");
      }
      this.bindThread(ref);
      this.publish({ ...this.snapshot, threadRef: ref });
      return;
    }

    const ref = this.boundRef;
    if (!ref) throw new Error("No thread attached to this call.");
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    const running =
      shell?.runtime?.activeRunId != null ||
      shell?.runtime?.status === "preparing" ||
      shell?.runtime?.status === "starting";
    const starting =
      shell?.runtime?.status === "preparing" || shell?.runtime?.status === "starting";
    const canSteer = this.activeTarget?.canSteer() ?? true;
    const dispatchMode = running
      ? !starting && canSteer
        ? ("steer" as const)
        : ("queue" as const)
      : ("auto" as const);

    const messageId = newMessageId();
    this.lastSentMessageId = messageId;
    this.introduced = true;
    const result = await runAtomCommand(appAtomRegistry, startComposerTurn, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        message: {
          messageId,
          role: "user",
          text,
          attachments: [],
        },
        runtimeMode: this.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode,
      },
    });
    if (this.generation !== gen) return;
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error("Could not send your message.");
    }
  }
}

export const voiceCallController = new VoiceCallController();
