import { useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import type { PointerEvent } from "react";

import { voiceCallController, type VoiceCallStartTarget } from "../../speech/voiceCallSession";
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
 * thread. Matches the size and shape of the composer's dictation and Send buttons.
 */
export function VoiceCallButton(props: VoiceCallButtonProps) {
  const gt = useGT();
  const snapshot = useSyncExternalStore(
    voiceCallController.subscribe,
    voiceCallController.getSnapshot,
  );
  const activeHere =
    snapshot.status !== "idle" &&
    snapshot.status !== "error" &&
    snapshot.ownerKey === props.target.ownerKey;
  const connectingHere = activeHere && snapshot.status === "connecting";
  const activeElsewhere =
    snapshot.status !== "idle" &&
    snapshot.status !== "error" &&
    snapshot.ownerKey !== props.target.ownerKey;

  const label = activeHere
    ? gt`End voice call`
    : activeElsewhere
      ? gt`Move voice call here`
      : gt`Start voice call`;

  const onClick = () => {
    if (activeHere) {
      voiceCallController.stop();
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
