import { useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { MicIcon, MicOffIcon, PhoneOffIcon, SquareIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { voiceCallController, type VoiceCallSnapshot } from "../../speech/voiceCallSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { resolveVoiceCallStatusLabel, useVoiceCallElapsed } from "./VoiceCallBar";
import { VOICE_LEVEL_PILL_METER, VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";

function VoiceCallPill({
  snapshot,
  forceShow,
}: {
  readonly snapshot: VoiceCallSnapshot;
  readonly forceShow: boolean;
}) {
  const gt = useGT();
  const ownerKey = snapshot.ownerKey ?? "";
  const presented = useSyncExternalStore(voiceCallController.subscribePresentation, () =>
    voiceCallController.isOwnerPresented(snapshot.ownerKey),
  );
  const visible = forceShow || !presented;
  const elapsed = useVoiceCallElapsed(snapshot.startedAt, visible);
  const subscribeLevel = (listener: () => void) =>
    voiceCallController.subscribeLevel(ownerKey, listener);

  if (!visible) return null;

  const threadLabel = snapshot.threadTitle ?? gt`Voice call`;
  const statusLabel = resolveVoiceCallStatusLabel(snapshot, gt);
  const busy =
    snapshot.status === "connecting" ||
    snapshot.status === "transcribing" ||
    snapshot.status === "thinking";
  const speaking = snapshot.status === "speaking";

  return (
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
            onClick={() => voiceCallController.openCallThread(ownerKey)}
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
        subscribe={subscribeLevel}
        history={voiceCallController.getLevelHistory(ownerKey)}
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
              onClick={() => voiceCallController.interruptSpeech(ownerKey)}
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
            onClick={() => voiceCallController.toggleMute(ownerKey)}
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
            onClick={() => voiceCallController.stop(ownerKey)}
            aria-label={gt`End voice call`}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white transition-all duration-150 hover:bg-destructive active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={gt`End voice call`}
      >
        <PhoneOffIcon className="size-3.5" aria-hidden />
      </SharedTooltipTrigger>
    </div>
  );
}

/**
 * Floating top capsules for voice calls whose threads are currently off-screen (e.g. while
 * browsing another thread or Settings), so each one can still be seen, muted, resumed or ended.
 */
export function GlobalVoiceCallIndicator({
  hidden = false,
  forceShow = false,
}: {
  hidden?: boolean;
  forceShow?: boolean;
}) {
  const snapshots = useSyncExternalStore(
    voiceCallController.subscribe,
    voiceCallController.getSnapshots,
  );

  if (hidden) return null;

  return (
    <>
      {snapshots.map((snapshot) =>
        snapshot.ownerKey === null ? null : (
          <VoiceCallPill key={snapshot.ownerKey} snapshot={snapshot} forceShow={forceShow} />
        ),
      )}
    </>
  );
}
