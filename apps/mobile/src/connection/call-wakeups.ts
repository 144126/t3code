import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const listeners = new Set<() => void>();

/** Makes every connection prove that it is alive, as when the app comes back on screen. */
export function wakeConnections() {
  for (const listener of listeners) listener();
}

export const callWakeups = Stream.callback<"application-active-probe">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = () => void Queue.offerUnsafe(queue, "application-active-probe");
      listeners.add(listener);
      return listener;
    }),
    (listener) => Effect.sync(() => listeners.delete(listener)),
  ).pipe(Effect.asVoid),
);
