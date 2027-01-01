import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import type { PointerEvent } from "react";

import {
  useVoiceCallSnapshot,
  voiceCallController,
  type VoiceCallStartTarget,
} from "../../speech/voiceCallSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

const keepFocus = (event: PointerEvent) => event.preventDefault();

interface VoiceCallButtonProps {
  readonly target: VoiceCallStartTarget;
  readonly disabled?: boolean | undefined;
}

/**
 * One-click toggle beside the dictation mic to start or end a full-duplex voice call on this
 * thread. Starting a call here leaves other calls running but muted.
 */
export function VoiceCallButton(props: VoiceCallButtonProps) {
  const gt = useGT();
  const snapshot = useVoiceCallSnapshot(props.target.ownerKey);
  const activeHere =
    snapshot.status !== "idle" &&
    snapshot.status !== "error" &&
    snapshot.ownerKey === props.target.ownerKey;
  const connectingHere = activeHere && snapshot.status === "connecting";

  const label = activeHere ? gt`End voice call` : gt`Start voice call`;

  const onClick = () => {
    if (activeHere) {
      voiceCallController.stop(props.target.ownerKey);
      return;
    }
    if (!props.disabled) {
      void voiceCallController.start(props.target);
    }
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-pill"
          variant={activeHere ? "secondary" : "ghost"}
          aria-label={label}
          aria-pressed={activeHere}
          disabled={!activeHere && props.disabled}
          onPointerDown={keepFocus}
          onClick={onClick}
          className="shrink-0"
        />
      }
      label={
        <>
          <div>{label} (Alt+V)</div>
          {activeHere ? <div>{gt`Hands-free call is live`}</div> : null}
        </>
      }
    >
      {connectingHere ? (
        <Spinner aria-hidden size="sm" />
      ) : (
        <AudioLinesIcon className="size-4" aria-hidden />
      )}
    </SharedTooltipTrigger>
  );
}
