import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
  RotateCcwIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { useClientSettings } from "../../hooks/useSettings";
import {
  useVoiceCallSnapshot,
  voiceCallController,
  type VoiceCallSnapshot,
  type VoiceCallStartTarget,
} from "../../speech/voiceCallSession";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";
import { VoiceLevelLine } from "./VoiceLevelLine";

export function formatCallElapsed(startedAt: number | null, now: number): string {
  if (startedAt === null) return "0:00";
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function useVoiceCallElapsed(startedAt: number | null, active: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1 Hz wall-clock tick while a live voice call is active
  useEffect(() => {
    if (!active || startedAt === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);
  return formatCallElapsed(startedAt, startedAt === null ? now : Math.max(now, startedAt));
}

export function resolveVoiceCallStatusLabel(
  snapshot: VoiceCallSnapshot,
  gt: ReturnType<typeof useGT>,
): string {
  if (snapshot.status === "error") return snapshot.error ?? gt`Voice call failed`;
  if (snapshot.status === "connecting") return gt`Connecting…`;
  if (snapshot.dictationHeld && snapshot.status !== "speaking") return gt`Paused`;
  if (snapshot.muted && snapshot.status !== "speaking") return gt`Muted`;
  switch (snapshot.status) {
    case "listening":
      return gt`Listening`;
    case "user-speaking":
      return gt`Hearing you`;
    case "transcribing":
      return gt`Transcribing…`;
    case "thinking":
      return gt`Thinking…`;
    case "speaking":
      return snapshot.muted ? gt`Speaking (muted)` : gt`Speaking`;
    default:
      return "";
  }
}

interface VoiceCallBarProps {
  readonly ownerKey: string;
  readonly retryTarget: VoiceCallStartTarget;
}

/**
 * Compact live call bar tucked directly above the composer when a voice call is active on this
 * thread. Keeps the composer usable for pasting code or attachments while talking.
 */
export function VoiceCallBar({ ownerKey, retryTarget }: VoiceCallBarProps) {
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const snapshot = useVoiceCallSnapshot(ownerKey);
  const readAloud = useClientSettings((value) => value.readAloud);
  const subscribeLevel = (listener: () => void) =>
    voiceCallController.subscribeLevel(ownerKey, listener);

  const belongsHere = snapshot.ownerKey === ownerKey && snapshot.status !== "idle";
  const live = belongsHere && snapshot.status !== "error";
  const elapsed = useVoiceCallElapsed(snapshot.startedAt, live);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks whether this call's thread is on screen so the global top pill hides while this bar is visible
  useEffect(() => {
    if (!belongsHere) return;
    return voiceCallController.presentOwner(ownerKey);
  }, [belongsHere, ownerKey]);

  if (!belongsHere) return null;

  if (snapshot.status === "error") {
    return (
      <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
        <ComposerBanner.Root role="alert" variant="error" aria-label={gt`Voice call error`}>
          <ComposerBanner.Row>
            <ComposerBanner.Content className="min-w-0 gap-2">
              <AlertCircleIcon className="size-4 shrink-0 text-destructive" aria-hidden />
              <span className="min-w-0 truncate text-sm font-medium">
                {snapshot.error ?? gt`Voice call failed`}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions className="flex-nowrap gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void voiceCallController.start(retryTarget)}
              >
                <RotateCcwIcon className="size-3.5" aria-hidden />
                {gt`Retry`}
              </Button>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Dismiss error`}
                    onClick={() => voiceCallController.dismissError(ownerKey)}
                  />
                }
                label={gt`Dismiss`}
              >
                <XIcon className="size-3.5" aria-hidden />
              </SharedTooltipTrigger>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      </ComposerBanner.Attachment>
    );
  }

  const label = resolveVoiceCallStatusLabel(snapshot, gt);
  const busy =
    snapshot.status === "connecting" ||
    snapshot.status === "transcribing" ||
    snapshot.status === "thinking";
  const speaking = snapshot.status === "speaking";
  const userTalking = snapshot.status === "user-speaking";

  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root role="toolbar" aria-label={gt`Voice call`}>
        <ComposerBanner.Row>
          <ComposerBanner.Content className="min-w-0 gap-2">
            <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
              {busy ? (
                <Spinner size="xs" />
              ) : (
                <span
                  className={cn(
                    "size-2 rounded-full transition-colors duration-150",
                    snapshot.muted && !speaking
                      ? "bg-muted-foreground/50"
                      : userTalking || speaking
                        ? "bg-foreground motion-safe:animate-pulse"
                        : "bg-foreground/80",
                  )}
                />
              )}
            </span>
            <span className="shrink-0 py-1 text-sm font-medium [text-box:trim-both_cap_alphabetic]">
              {label}
            </span>
            <span
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
              aria-label={gt`Call duration`}
            >
              {elapsed}
            </span>
            {snapshot.lastHeardText ? (
              <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline">
                “{snapshot.lastHeardText}”
              </span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap items-center gap-1">
            <div className="flex w-16 items-center">
              <VoiceLevelLine
                subscribe={subscribeLevel}
                history={voiceCallController.getLevelHistory(ownerKey)}
                fadeEdges="symmetric"
                className={cn(
                  "h-5 w-full text-foreground",
                  snapshot.muted && !speaking && "opacity-35",
                )}
              />
            </div>
            {speaking ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Stop speaking`}
                    onClick={() => voiceCallController.interruptSpeech(ownerKey)}
                  />
                }
                label={gt`Stop speaking (Space)`}
              >
                <SquareIcon className="size-3 fill-current" aria-hidden />
              </SharedTooltipTrigger>
            ) : null}
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant={snapshot.muted ? "secondary" : "ghost"}
                  aria-label={snapshot.muted ? gt`Unmute microphone` : gt`Mute microphone`}
                  aria-pressed={snapshot.muted}
                  onClick={() => voiceCallController.toggleMute(ownerKey)}
                />
              }
              label={snapshot.muted ? gt`Unmute (Alt+M)` : gt`Mute (Alt+M)`}
            >
              {snapshot.muted ? (
                <MicOffIcon className="size-3.5 text-destructive" aria-hidden />
              ) : (
                <MicIcon className="size-3.5" aria-hidden />
              )}
            </SharedTooltipTrigger>
            <div className="flex w-16 justify-end">
              <Select
                value={String(readAloud.speed)}
                onValueChange={(value) => {
                  const speed = Number(value);
                  if (Number.isFinite(speed)) voiceCallController.setSpeed(speed);
                }}
              >
                <SelectTrigger size="compact" variant="ghost" aria-label={gt`Voice speed`}>
                  <SelectValue>{speedFormat.format(readAloud.speed)}×</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {READ_ALOUD_SPEEDS.map((speed) => (
                    <SelectItem key={speed} value={String(speed)}>
                      {speedFormat.format(speed)}×
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => voiceCallController.stop(ownerKey)}
                  aria-label={gt`End voice call`}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-destructive/90 px-2.5 text-xs font-medium text-white shadow-xs shadow-destructive/24 transition-all duration-150 hover:bg-destructive active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={gt`End voice call (Alt+V)`}
            >
              <PhoneOffIcon className="size-3" aria-hidden />
              <span>{gt`End`}</span>
            </SharedTooltipTrigger>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
