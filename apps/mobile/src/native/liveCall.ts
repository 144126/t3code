import type { LiveCallModule } from "./liveCall.types";

/** Live calls run on Android only: iOS lets no app float over another. */
export const liveCall = null as LiveCallModule | null;
