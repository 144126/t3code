import { requireOptionalNativeModule } from "expo";
import type { LiveCallModule } from "./liveCall.types";

const native = requireOptionalNativeModule<LiveCallModule>("T3LiveCall");

export const liveCall = native?.available ? native : null;
