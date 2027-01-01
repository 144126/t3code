import { getEnvironmentVoiceCallStreamUrl } from "@t3tools/client-runtime/voice-input";
import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { useSyncExternalStore } from "react";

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
import { activeVoiceInputOwnerKeys, subscribeVoiceInputActivity } from "./voiceInputSession";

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
  readonly dictationHeld: boolean;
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
  dictationHeld: false,
  startedAt: null,
  lastHeardText: null,
  error: null,
  vadEngine: null,
  smartTurn: false,
  echoCancellationActive: null,
};

export const SILENT_VOICE_CALL_LEVEL_HISTORY = new Float32Array(LEVEL_HISTORY_LENGTH);

/** Opens microphone capture with browser AEC enabled so Chromium cancels AudioContext TTS output. */
async function openCallMicrophone(microphoneId: string): Promise<MediaStream> {
  const baseAudio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  };
  const constraints: MediaStreamConstraints = {
    audio: microphoneId ? { ...baseAudio, deviceId: { exact: microphoneId } } : baseAudio,
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
    if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError")) {
      throw error;
    }
    return await navigator.mediaDevices.getUserMedia({ audio: baseAudio });
  }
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

interface CallAudioLease {
  readonly echoCancellationActive: boolean | null;
  readonly playbackNode: AudioWorkletNode;
  readonly release: () => void;
}

/**
 * One microphone capture and one playback context shared by every active call. Calls only gate
 * whether the shared PCM frames go to their own server socket, so unmuting several calls never
 * opens several microphones or audio graphs.
 */
class CallAudioHost {
  private users = 0;
  private opening: Promise<void> | null = null;
  private stream: MediaStream | null = null;
  private captureContext: AudioContext | null = null;
  private captureWorklet: AudioWorkletNode | null = null;
  private playbackContext: AudioContext | null = null;
  private echoCancellationActive: boolean | null = null;
  private readonly frameListeners = new Set<(frame: ArrayBuffer) => void>();
  private readonly levelListeners = new Set<(level: number) => void>();
  private readonly endedListeners = new Set<() => void>();

  readonly subscribeFrames = (listener: (frame: ArrayBuffer) => void): (() => void) => {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  };

  readonly subscribeLevels = (listener: (level: number) => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => {
      this.levelListeners.delete(listener);
    };
  };

  readonly subscribeEnded = (listener: () => void): (() => void) => {
    this.endedListeners.add(listener);
    return () => {
      this.endedListeners.delete(listener);
    };
  };

  private async open(): Promise<void> {
    let stream: MediaStream | null = null;
    let captureContext: AudioContext | null = null;
    let playbackContext: AudioContext | null = null;
    try {
      const microphoneId = await chooseRecordingMicrophone();
      stream = await openCallMicrophone(microphoneId);
      const track = stream.getAudioTracks()[0];
      const rawEc = track?.getSettings?.().echoCancellation as boolean | string | undefined;
      const echoCancellationActive =
        typeof rawEc === "boolean" ? rawEc : typeof rawEc === "string" ? rawEc !== "false" : null;
      track?.addEventListener(
        "ended",
        () => {
          for (const listener of this.endedListeners) listener();
        },
        { once: true },
      );

      captureContext = new AudioContext({ latencyHint: "interactive" });
      playbackContext = new AudioContext({ latencyHint: "interactive" });
      await Promise.all([
        captureContext.audioWorklet.addModule(captureWorkletUrl),
        playbackContext.audioWorklet.addModule(playbackWorkletUrl),
      ]);

      const captureWorklet = new AudioWorkletNode(captureContext, "t3-voice-call-capture", {
        channelCount: 1,
      });
      captureContext.createMediaStreamSource(stream).connect(captureWorklet);
      captureWorklet.connect(captureContext.destination);
      captureWorklet.port.onmessage = ({
        data,
      }: MessageEvent<
        { kind: "level"; value: number } | { kind: "frame"; buffer: ArrayBuffer }
      >) => {
        if (data.kind === "level") {
          for (const listener of this.levelListeners) listener(data.value);
          return;
        }
        for (const listener of this.frameListeners) listener(data.buffer);
      };
      await captureContext.resume();

      this.stream = stream;
      this.captureContext = captureContext;
      this.captureWorklet = captureWorklet;
      this.playbackContext = playbackContext;
      this.echoCancellationActive = echoCancellationActive;
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      void captureContext?.close().catch(() => {});
      void playbackContext?.close().catch(() => {});
      this.opening = null;
      throw error;
    }
  }

  async retain(): Promise<CallAudioLease> {
    this.users += 1;
    try {
      if (!this.opening) this.opening = this.open();
      await this.opening;
      const context = this.playbackContext;
      if (!context) throw new Error("Could not prepare audio playback.");
      const playbackNode = new AudioWorkletNode(context, "t3-voice-call-playback", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      playbackNode.connect(context.destination);
      await context.resume();
      let released = false;
      return {
        echoCancellationActive: this.echoCancellationActive,
        playbackNode,
        release: () => {
          if (released) return;
          released = true;
          try {
            playbackNode.disconnect();
          } catch {
            // The node may already be disconnected by a closed context.
          }
          this.users = Math.max(0, this.users - 1);
          if (this.users === 0) this.dispose();
        },
      };
    } catch (error) {
      this.users = Math.max(0, this.users - 1);
      if (this.users === 0) this.dispose();
      throw error;
    }
  }

  private dispose(): void {
    this.opening = null;
    this.echoCancellationActive = null;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      this.captureWorklet?.port.postMessage({ kind: "stop" });
      this.captureWorklet?.disconnect();
      this.captureWorklet?.port.close();
    } catch {
      // The worklet may already be gone.
    }
    this.captureWorklet = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.captureContext?.close().catch(() => {});
    this.captureContext = null;
    void this.playbackContext?.close().catch(() => {});
    this.playbackContext = null;
    this.frameListeners.clear();
    this.levelListeners.clear();
    this.endedListeners.clear();
  }
}

class ActiveVoiceCall {
  snapshot: VoiceCallSnapshot = IDLE_SNAPSHOT;
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(LEVEL_HISTORY_LENGTH);

  private sessionAbort: AbortController | null = null;
  private socket: WebSocket | null = null;
  private playbackWorklet: AudioWorkletNode | null = null;
  private audioLease: CallAudioLease | null = null;
  private unsubscribeFrames: (() => void) | null = null;
  private unsubscribeLevels: (() => void) | null = null;
  private unsubscribeEnded: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private threadUnsubscribers: Array<() => void> = [];

  private target: VoiceCallStartTarget;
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
  private mutedByDictation = false;
  private dictationHold = false;
  private heardWhileHeld = false;
  private awaitNextSpeech = false;

  constructor(
    private readonly controller: VoiceCallController,
    private readonly audio: CallAudioHost,
    target: VoiceCallStartTarget,
  ) {
    this.target = target;
    this.runtimeMode = target.runtimeMode;
  }

  get ownerKey(): string {
    return this.snapshot.ownerKey ?? this.target.ownerKey;
  }

  isLive(): boolean {
    return this.snapshot.status !== "idle" && this.snapshot.status !== "error";
  }

  matchesTarget(target: VoiceCallStartTarget): boolean {
    return (
      this.snapshot.ownerKey === target.ownerKey ||
      (this.snapshot.threadRef !== null &&
        this.snapshot.threadRef.environmentId === target.environmentId &&
        this.snapshot.threadRef.threadId === target.threadId) ||
      (this.snapshot.draftId !== null && this.snapshot.draftId === target.draftId) ||
      // A draft keeps its thread id when it promotes to a server thread.
      (this.snapshot.draftId !== null &&
        this.target.environmentId === target.environmentId &&
        this.target.threadId === target.threadId)
    );
  }

  isDictationTarget(ownerKeys: ReadonlyArray<string>): boolean {
    const keys: Array<string | null> = [
      this.snapshot.ownerKey,
      this.snapshot.draftId,
      this.snapshot.threadRef === null ? null : scopedThreadKey(this.snapshot.threadRef),
      this.target.ownerKey,
      this.target.draftId,
    ];
    return keys.some((key) => key !== null && ownerKeys.includes(key));
  }

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => {
      this.levelListeners.delete(listener);
    };
  };

  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  openCallThread(): void {
    this.target.openThread?.();
  }

  /** Updates live metadata (e.g. when a draft promotes to a server thread or gets renamed). */
  adoptTarget(target: VoiceCallStartTarget): void {
    if (this.snapshot.status === "idle" || !this.matchesTarget(target)) return;
    this.target = target;
    this.runtimeMode = target.runtimeMode;
    const nextRef = scopeThreadRef(target.environmentId, target.threadId);
    const shouldBind =
      this.isLive() &&
      target.isServerThread &&
      (this.boundRef === null ||
        this.boundRef.environmentId !== nextRef.environmentId ||
        this.boundRef.threadId !== nextRef.threadId);
    if (shouldBind) this.bindThread(nextRef);
    this.publish({
      ...this.snapshot,
      ownerKey: target.ownerKey,
      threadRef: target.isServerThread ? nextRef : this.snapshot.threadRef,
      threadTitle: target.threadTitle || this.snapshot.threadTitle,
    });
  }

  async start(): Promise<void> {
    const target = this.target;
    const gen = ++this.generation;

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
      dictationHeld: this.dictationHold,
      startedAt: Date.now(),
      lastHeardText: null,
      error: null,
      vadEngine: null,
      smartTurn: false,
      echoCancellationActive: null,
    });

    try {
      const tts = resolveCallTtsSettings();
      const lease = await this.audio.retain();
      if (this.generation !== gen || abort.signal.aborted) {
        lease.release();
        return;
      }
      this.audioLease = lease;
      const wsUrl = await runEnvironmentSpeech(getEnvironmentVoiceCallStreamUrl(prepared), {
        signal: abort.signal,
      });
      if (this.generation !== gen || abort.signal.aborted) return;

      const playbackWorklet = lease.playbackNode;
      this.playbackWorklet = playbackWorklet;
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

      this.unsubscribeEnded = this.audio.subscribeEnded(() => {
        if (this.generation === gen) this.fail("The microphone disconnected.");
      });
      this.unsubscribeLevels = this.audio.subscribeLevels((value) => {
        if (this.generation !== gen || this.snapshot.muted) return;
        if (!this.aiPlaying || this.userSpeaking) this.pushLevel(value);
      });
      this.unsubscribeFrames = this.audio.subscribeFrames((frame) => {
        if (this.generation !== gen || this.snapshot.muted) return;
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
        if (this.dictationHold) this.heardWhileHeld = true;
        this.socket.send(frame);
      });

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
          this.controller.stop(this.ownerKey);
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
        echoCancellationActive: lease.echoCancellationActive,
      });
    } catch (error) {
      if (this.generation !== gen) return;
      const message = error instanceof Error ? error.message : "Could not start the voice call.";
      this.fail(message);
    }
  }

  toggleMute(): void {
    if (!this.isLive()) return;
    this.mutedByDictation = false;
    this.setMuted(!this.snapshot.muted);
  }

  /** Mutes for dictation without overwriting a mute the user chose themselves. */
  muteByDictation(): void {
    if (!this.isLive() || this.snapshot.muted) return;
    this.setMuted(true);
    this.mutedByDictation = true;
  }

  restoreDictationMute(): void {
    if (!this.mutedByDictation) return;
    this.mutedByDictation = false;
    if (this.isLive() && this.snapshot.muted) this.setMuted(false);
  }

  clearDictationMute(): void {
    this.mutedByDictation = false;
  }

  setMuted(muted: boolean): void {
    if (!this.isLive() || this.snapshot.muted === muted) return;
    this.publish({ ...this.snapshot, muted });
    this.sendCommand({ type: "mute", muted });
    if (muted) {
      this.userSpeaking = false;
      this.transcribing = false;
      this.levelHistory.fill(0);
      this.notifyLevels();
    }
    this.syncDerivedStatus();
  }

  /**
   * While a dictation records into this call's own thread, the dictation owns the transcript.
   * Audio still reaches the call (so barge-in keeps working), but its turns are not dispatched.
   */
  setDictationHold(held: boolean): void {
    if (this.dictationHold === held) return;
    this.dictationHold = held;
    if (this.snapshot.status !== "idle") {
      this.publish({ ...this.snapshot, dictationHeld: held });
    }
    if (held) {
      this.heardWhileHeld = false;
      this.awaitNextSpeech = false;
      return;
    }
    if (this.heardWhileHeld) {
      this.userSpeaking = false;
      this.transcribing = false;
      this.awaitNextSpeech = true;
      if (this.socket?.readyState === WebSocket.OPEN) {
        // Discard audio the call heard while the dictation owned this thread.
        this.sendCommand({ type: "mute", muted: true });
        this.sendCommand({ type: "mute", muted: this.snapshot.muted });
      }
    }
    this.heardWhileHeld = false;
    this.syncDerivedStatus();
  }

  /** Silences AI speech immediately without hanging up the call. */
  interruptSpeech(): void {
    if (!this.isLive()) return;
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
    if (!this.isLive()) return;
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

  stop(): void {
    this.generation += 1;
    this.teardownResources();
    this.snapshot = IDLE_SNAPSHOT;
  }

  private fail(message: string): void {
    const prev = this.snapshot;
    this.generation += 1;
    this.teardownResources();
    this.publish({
      ...IDLE_SNAPSHOT,
      status: "error",
      ownerKey: prev.ownerKey ?? this.target.ownerKey,
      threadRef: prev.threadRef,
      draftId: prev.draftId ?? this.target.draftId,
      environmentId: prev.environmentId ?? this.target.environmentId,
      threadTitle: prev.threadTitle ?? this.target.threadTitle,
      error: message,
    });
  }

  private teardownResources(): void {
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
    this.unsubscribeFrames?.();
    this.unsubscribeFrames = null;
    this.unsubscribeLevels?.();
    this.unsubscribeLevels = null;
    this.unsubscribeEnded?.();
    this.unsubscribeEnded = null;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      this.playbackWorklet?.port.postMessage({ kind: "stop" });
      this.playbackWorklet?.port.close();
    } catch {
      // Ignore teardown playback errors.
    }
    this.playbackWorklet = null;
    this.audioLease?.release();
    this.audioLease = null;
    this.userSpeaking = false;
    this.transcribing = false;
    this.aiPlaying = false;
    this.waitingForReply = false;
    this.agentWorking = false;
    this.dictationHold = false;
    this.mutedByDictation = false;
    this.heardWhileHeld = false;
    this.awaitNextSpeech = false;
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
    this.controller.callChanged();
  }

  private syncDerivedStatus(): void {
    if (!this.isLive()) return;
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
        if (event.speaking) this.awaitNextSpeech = false;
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
        if (this.dictationHold || this.awaitNextSpeech) {
          this.syncDerivedStatus();
          return;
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
    if (!this.isLive()) return;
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
    if (this.boundRef === null && !this.target.isServerThread) {
      const sendDraft = this.target.sendDraftTurn;
      if (!sendDraft) {
        throw new Error("Open the thread to start the first turn.");
      }
      const ref = scopeThreadRef(this.target.environmentId, this.target.threadId);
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
    const canSteer = this.target.canSteer();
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

class VoiceCallController {
  private readonly audio = new CallAudioHost();
  private readonly calls = new Map<string, ActiveVoiceCall>();
  private readonly listeners = new Set<() => void>();
  private readonly presentedOwners = new Map<string, number>();
  private readonly presentationListeners = new Set<() => void>();
  private activeSnapshots: ReadonlyArray<VoiceCallSnapshot> = [];
  private backgroundKey = "";
  private dictationActive = false;

  constructor() {
    this.dictationActive = activeVoiceInputOwnerKeys().length > 0;
    subscribeVoiceInputActivity(() => this.syncDictation());
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Live calls in start order; error entries stay per-thread for their retry banner. */
  readonly getSnapshots = (): ReadonlyArray<VoiceCallSnapshot> => this.activeSnapshots;

  getSnapshotForOwner(ownerKey: string): VoiceCallSnapshot {
    return this.calls.get(ownerKey)?.snapshot ?? IDLE_SNAPSHOT;
  }

  callChanged(): void {
    this.syncBackgroundUse();
    this.notify();
  }

  private notify(): void {
    this.activeSnapshots = [...this.calls.values()]
      .filter((call) => call.isLive())
      .map((call) => call.snapshot);
    for (const listener of this.listeners) listener();
  }

  private syncBackgroundUse(): void {
    const ids = new Set<EnvironmentId>();
    for (const call of this.calls.values()) {
      const environmentId = call.snapshot.environmentId;
      if (call.isLive() && environmentId !== null) ids.add(environmentId);
    }
    const key = [...ids].sort().join("|");
    if (key === this.backgroundKey) return;
    this.backgroundKey = key;
    setBackgroundUse(VOICE_CALL_BACKGROUND_KEY, [...ids]);
  }

  private findCallForTarget(target: VoiceCallStartTarget): ActiveVoiceCall | undefined {
    for (const call of this.calls.values()) {
      if (call.matchesTarget(target)) return call;
    }
    return undefined;
  }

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
    return () => {
      this.presentationListeners.delete(listener);
    };
  };

  isOwnerPresented(ownerKey: string | null): boolean {
    return ownerKey !== null && this.presentedOwners.has(ownerKey);
  }

  openCallThread(ownerKey: string): void {
    this.calls.get(ownerKey)?.openCallThread();
  }

  adoptTarget(target: VoiceCallStartTarget): void {
    let changed = false;
    for (const call of new Set(this.calls.values())) {
      if (!call.matchesTarget(target)) continue;
      const previousKey = call.ownerKey;
      call.adoptTarget(target);
      const nextKey = call.snapshot.ownerKey ?? target.ownerKey;
      if (nextKey !== previousKey) {
        this.calls.delete(previousKey);
        this.calls.set(nextKey, call);
      }
      changed = true;
    }
    this.syncDictation();
    if (changed) this.notify();
  }

  async start(target: VoiceCallStartTarget): Promise<void> {
    const existing = this.findCallForTarget(target);
    if (existing) {
      if (existing.isLive()) {
        this.stop(existing.ownerKey);
        return;
      }
      this.calls.delete(existing.ownerKey);
    }

    readAloudController.stop();
    // A new call takes the microphone: every other live call stays alive but muted.
    for (const call of this.calls.values()) {
      if (!call.isLive()) continue;
      call.clearDictationMute();
      call.setMuted(true);
    }

    const call = new ActiveVoiceCall(this, this.audio, target);
    this.calls.set(target.ownerKey, call);
    this.syncBackgroundUse();
    this.syncDictation();
    this.notify();
    await call.start();
  }

  stop(ownerKey: string): void {
    const call = this.calls.get(ownerKey);
    if (!call) return;
    this.calls.delete(ownerKey);
    call.stop();
    this.syncBackgroundUse();
    this.syncDictation();
    this.notify();
  }

  dismissError(ownerKey: string): void {
    const call = this.calls.get(ownerKey);
    if (!call || call.isLive()) return;
    this.calls.delete(ownerKey);
    this.syncBackgroundUse();
    this.notify();
  }

  /** Mutes/unmutes one call. Several calls may be unmuted together and share one microphone. */
  toggleMute(ownerKey: string): void {
    this.calls.get(ownerKey)?.toggleMute();
  }

  setSpeed(speed: number): void {
    const current = getClientSettings().readAloud ?? DEFAULT_READ_ALOUD_SETTINGS;
    void updateClientSettings({ readAloud: { ...current, speed } });
    for (const call of this.calls.values()) call.setSpeed(speed);
  }

  /** Pass an owner to stop one call's speech, or omit it to stop every speaking call. */
  interruptSpeech(ownerKey?: string): void {
    if (ownerKey !== undefined) {
      const call = this.calls.get(ownerKey);
      if (call?.snapshot.status === "speaking") call.interruptSpeech();
      return;
    }
    for (const call of this.calls.values()) {
      if (call.snapshot.status === "speaking") call.interruptSpeech();
    }
  }

  hasSpeakingCall(): boolean {
    return [...this.calls.values()].some(
      (call) => call.isLive() && call.snapshot.status === "speaking",
    );
  }

  subscribeLevel(ownerKey: string, listener: () => void): () => void {
    const call = this.calls.get(ownerKey);
    if (!call) return () => {};
    return call.subscribeLevel(listener);
  }

  getLevelHistory(ownerKey: string): Float32Array {
    return this.calls.get(ownerKey)?.getLevelHistory() ?? SILENT_VOICE_CALL_LEVEL_HISTORY;
  }

  private syncDictation(): void {
    const owners = activeVoiceInputOwnerKeys();
    const active = owners.length > 0;
    if (active && !this.dictationActive) {
      for (const call of this.calls.values()) {
        if (call.isLive()) call.muteByDictation();
      }
    }
    this.dictationActive = active;
    for (const call of this.calls.values()) {
      call.setDictationHold(active && call.isDictationTarget(owners));
    }
    if (!active) {
      for (const call of this.calls.values()) call.restoreDictationMute();
    }
  }
}

export const voiceCallController = new VoiceCallController();

export function useVoiceCallSnapshot(ownerKey: string): VoiceCallSnapshot {
  return useSyncExternalStore(voiceCallController.subscribe, () =>
    voiceCallController.getSnapshotForOwner(ownerKey),
  );
}
