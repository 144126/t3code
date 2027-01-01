import { useAtomValue } from "@effect/atom-react";
import { requestRecordingPermissionsAsync } from "expo-audio";
import { useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { liveCall } from "../../native/liveCall";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { liveCallEnabledAtom } from "../live-call/liveCall";
import { SettingsSection } from "./components/SettingsSection";

export function LiveCallSection() {
  const gt = useGT();
  const enabled = useAtomValue(liveCallEnabledAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const waiting = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android reports no result for its overlay permission page, so it is read when the app returns
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" || !waiting.current) return;
      waiting.current = false;
      if (liveCall?.canFloat()) void save({ liveCallEnabled: true });
    });
    return () => subscription.remove();
  }, [save]);

  const native = liveCall;
  if (!native) return null;

  const turnOn = async () => {
    if (!(await requestRecordingPermissionsAsync()).granted) {
      Dialog.alert(
        gt`Microphone is off`,
        gt`Allow the microphone for ${{ product: "T3 Code" }} in Android settings to use live calls.`,
      );
      return;
    }
    if (native.canFloat()) {
      void save({ liveCallEnabled: true });
      return;
    }
    waiting.current = true;
    native.askToFloat();
  };

  return (
    <SettingsSection
      title={gt`Live call`}
      footer={gt`A floating button over every app. Tap it to talk with the thread on screen, or start a new thread. Starting a call from another thread keeps the others on but muted; unmute several calls to send your voice to all of them. Hold it to see your calls, mute or end one, or pick a thread. Drag it where you like.`}
    >
      <ListToggleRow
        icon="mic"
        label={gt`Floating button`}
        value={enabled}
        onValueChange={(value) => {
          if (value) void turnOn();
          else void save({ liveCallEnabled: false });
        }}
      />
    </SettingsSection>
  );
}
