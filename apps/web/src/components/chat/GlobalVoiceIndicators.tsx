import { GlobalVoiceCallIndicator } from "./GlobalVoiceCallIndicator";
import { GlobalVoiceInputIndicator } from "./GlobalVoiceInputIndicator";

/**
 * One top-center stack so dictation and several off-screen calls never overlap.
 */
export function GlobalVoiceIndicators({
  hidden = false,
  forceShow = false,
}: {
  hidden?: boolean;
  forceShow?: boolean;
}) {
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex flex-col items-center gap-1.5 px-4">
      <GlobalVoiceInputIndicator hidden={hidden} />
      <GlobalVoiceCallIndicator hidden={hidden} forceShow={forceShow} />
    </div>
  );
}
