import { useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { MicIcon, MicOffIcon, PhoneOffIcon, SquareIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { voiceCallController } from "../../speech/voiceCallSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { resolveVoiceCallStatusLabel, useVoiceCallElapsed } from "./VoiceCallBar";
import { VOICE_LEVEL_PILL_METER, VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";

/**
 * Floating top capsule shown when a voice call is active on a thread that is currently off-screen
 * (e.g. while browsing another thread or Settings), so you can see status, mute, jump back, or hang up.
 */
export function GlobalVoiceCallIndicator({
  hidden = false,
  forceShow = false,
}: {
  hidden?: boolean;
  forceShow?: boolean;
}) {
  const gt = useGT();
  const snapshot = useSyncExternalStore(
    voiceCallController.subscribe,
    voiceCallController.getSnapshot,
  );
  const presented = useSyncExternalStore(voiceCallController.subscribePresentation, () =>
    voiceCallController.isOwnerPresented(snapshot.ownerKey),
  );

  const live = snapshot.status !== "idle" && snapshot.status !== "error";
  const elapsed = useVoiceCallElapsed(snapshot.startedAt, live);

  if (hidden || !live || (presented && !forceShow)) return null;

  const threadLabel = snapshot.threadTitle ?? gt`Voice call`;
  const statusLabel = resolveVoiceCallStatusLabel(snapshot, gt);
  const busy =
    snapshot.status === "connecting" ||
    snapshot.status === "transcribing" ||
    snapshot.status === "thinking";
  const speaking = snapshot.status === "speaking";

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div
        role="toolbar"
        aria-label={gt`Active voice call`}
        className={cn(
          VOICE_LEVEL_PILL_SURFACE,
          "pointer-events-auto flex max-w-full items-center gap-1.5 rounded-full py-1 ps-2.5 pe-1 [-webkit-app-region:no-drag]",
          "origin-top transition-[opacity,translate,scale] duration-260 ease-out starting:-translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
        )}
      >
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={() => voiceCallController.openCallThread()}
              className="flex min-w-0 cursor-pointer items-center gap-2 rounded-full pe-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={gt`Return to ${{ thread: threadLabel }}`}
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
            {busy ? (
              <Spinner size="xs" />
            ) : (
              <span
                className={cn(
                  "size-2 rounded-full",
                  snapshot.muted && !speaking
                    ? "bg-muted-foreground/50"
                    : "bg-foreground motion-safe:animate-pulse",
                )}
              />
            )}
          </span>
          <span className="max-w-36 truncate text-xs font-medium" dir={textDirection(threadLabel)}>
            {threadLabel}
          </span>
          <span className="text-xs text-muted-foreground">{statusLabel}</span>
          <span className="text-xs text-muted-foreground tabular-nums">{elapsed}</span>
        </SharedTooltipTrigger>

        <VoiceLevelLine
          subscribe={voiceCallController.subscribeLevel}
          history={voiceCallController.getLevelHistory()}
          fadeEdges="symmetric"
          className={cn(VOICE_LEVEL_PILL_METER, "w-20 text-foreground")}
        />

        {speaking ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Stop speaking`}
                onClick={() => voiceCallController.interruptSpeech()}
              />
            }
            label={gt`Stop speaking`}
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
              onClick={() => voiceCallController.toggleMute()}
            />
          }
          label={snapshot.muted ? gt`Unmute` : gt`Mute`}
        >
          {snapshot.muted ? (
            <MicOffIcon className="size-3.5 text-destructive" aria-hidden />
          ) : (
            <MicIcon className="size-3.5" aria-hidden />
          )}
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={() => voiceCallController.stop()}
              aria-label={gt`End voice call`}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white transition-all duration-150 hover:bg-destructive active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={gt`End voice call`}
        >
          <PhoneOffIcon className="size-3.5" aria-hidden />
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}
