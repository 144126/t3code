import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

export type MediaPlaybackKind = "audio" | "video";

/**
 * Where a playing medium came from, so the mini-player can take the user back.
 * `filePath` is the workspace-relative path when the media lived in the file
 * viewer rather than inline in the conversation.
 */
export interface MediaPlaybackOrigin {
  readonly threadRef: ScopedThreadRef | null;
  readonly filePath: string | null;
}

export const EMPTY_MEDIA_ORIGIN: MediaPlaybackOrigin = {
  threadRef: null,
  filePath: null,
};

/** Everything needed to move an already-playing element into the global host. */
export interface MediaPlaybackSource {
  readonly kind: MediaPlaybackKind;
  readonly src: string;
  readonly title: string;
  readonly origin: MediaPlaybackOrigin;
  readonly currentTime?: number;
  readonly volume?: number;
  readonly muted?: boolean;
  readonly playbackRate?: number;
}

export interface ActiveMediaPlayback {
  readonly id: number;
  readonly key: string;
  readonly kind: MediaPlaybackKind;
  readonly src: string;
  readonly title: string;
  readonly origin: MediaPlaybackOrigin;
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly muted: boolean;
  readonly volume: number;
}

/** What a re-mounted view needs to resume where the global player left off. */
export interface MediaTakeover {
  readonly currentTime: number;
  readonly playing: boolean;
}

interface MediaPlaybackStoreState {
  readonly active: ActiveMediaPlayback | null;
  /** Mounted media views per key; the mini-player only shows while none is mounted. */
  readonly attachedViews: Readonly<Record<string, number>>;
  readonly play: (source: MediaPlaybackSource) => void;
  readonly toggle: () => void;
  readonly seek: (time: number) => void;
  readonly setVolume: (volume: number) => void;
  readonly setMuted: (muted: boolean) => void;
  readonly stop: (id?: number) => void;
  readonly update: (id: number, patch: Partial<Omit<ActiveMediaPlayback, "id" | "key">>) => void;
  readonly attachView: (key: string) => () => void;
  readonly takeOver: (key: string) => MediaTakeover | null;
}

const hostElements: Record<MediaPlaybackKind, HTMLMediaElement | null> = {
  audio: null,
  video: null,
};

const HAVE_METADATA = 1;
let nextPlaybackId = 1;

/** The permanent elements live in `MediaPlaybackHost`; the host registers them here. */
export function registerMediaHostElement(
  kind: MediaPlaybackKind,
  element: HTMLMediaElement,
): () => void {
  hostElements[kind] = element;
  return () => {
    if (hostElements[kind] === element) hostElements[kind] = null;
  };
}

export function mediaHostElement(kind: MediaPlaybackKind): HTMLMediaElement | null {
  return hostElements[kind];
}

/** Signed URLs rotate, so identity ignores the query string. */
function mediaSourcePath(src: string): string {
  const withoutQuery = src.split(/[?#]/, 1)[0] ?? src;
  return withoutQuery;
}

export function mediaPlaybackKey(
  source: Pick<MediaPlaybackSource, "kind" | "title" | "origin" | "src">,
): string {
  const threadKey = source.origin.threadRef
    ? scopedThreadKey(source.origin.threadRef)
    : "no-thread";
  return [
    threadKey,
    source.origin.filePath ?? "",
    source.kind,
    source.title,
    mediaSourcePath(source.src),
  ].join("|");
}

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`
    : `${minutes}:${String(rest).padStart(2, "0")}`;
}

export const useMediaPlaybackStore = create<MediaPlaybackStoreState>()((set, get) => ({
  active: null,
  attachedViews: {},
  play: (source) => {
    const element = hostElements[source.kind];
    if (!element) return;
    const previous = get().active;
    if (previous) hostElements[previous.kind]?.pause();
    element.pause();
    if (element.src !== source.src) {
      element.src = source.src;
      element.load();
    }
    element.volume = source.volume ?? 1;
    element.muted = source.muted ?? false;
    element.playbackRate = source.playbackRate ?? 1;
    const id = nextPlaybackId;
    nextPlaybackId += 1;
    const key = mediaPlaybackKey(source);
    const startedAt = source.currentTime ?? 0;
    set({
      active: {
        id,
        key,
        kind: source.kind,
        src: source.src,
        title: source.title,
        origin: source.origin,
        playing: false,
        currentTime: startedAt,
        duration: Number.isFinite(element.duration) ? element.duration : 0,
        muted: element.muted,
        volume: element.volume,
      },
    });
    const seekAndPlay = () => {
      if (get().active?.id !== id) return;
      try {
        element.currentTime = startedAt;
      } catch {
        // Some platforms refuse a seek before the media has metadata; playback still starts at 0.
      }
      void element.play().catch(() => {
        // Autoplay can be refused after a route change; leave it paused for the user to start.
        set((state) =>
          state.active?.id === id ? { active: { ...state.active, playing: false } } : state,
        );
      });
    };
    if (element.readyState >= HAVE_METADATA) seekAndPlay();
    else element.addEventListener("loadedmetadata", seekAndPlay, { once: true });
  },
  toggle: () => {
    const active = get().active;
    if (!active) return;
    const element = hostElements[active.kind];
    if (!element) return;
    if (element.paused || element.ended) void element.play().catch(() => undefined);
    else element.pause();
  },
  seek: (time) => {
    const active = get().active;
    if (!active) return;
    const element = hostElements[active.kind];
    if (!element) return;
    const duration = Number.isFinite(element.duration) ? element.duration : time;
    const next = Math.max(0, Math.min(time, duration));
    try {
      element.currentTime = next;
    } catch {
      return;
    }
    set({ active: { ...active, currentTime: next } });
  },
  setVolume: (volume) => {
    const active = get().active;
    if (!active) return;
    const element = hostElements[active.kind];
    if (!element) return;
    element.volume = Math.max(0, Math.min(1, volume));
    set({ active: { ...active, volume: element.volume, muted: element.muted } });
  },
  setMuted: (muted) => {
    const active = get().active;
    if (!active) return;
    const element = hostElements[active.kind];
    if (!element) return;
    element.muted = muted;
    set({ active: { ...active, muted } });
  },
  stop: (id) => {
    const active = get().active;
    if (!active || (id !== undefined && active.id !== id)) return;
    set({ active: null });
    const element = hostElements[active.kind];
    if (!element) return;
    element.pause();
    element.removeAttribute("src");
    element.load();
  },
  update: (id, patch) =>
    set((state) => (state.active?.id === id ? { active: { ...state.active, ...patch } } : state)),
  attachView: (key) => {
    set((state) => ({
      attachedViews: {
        ...state.attachedViews,
        [key]: (state.attachedViews[key] ?? 0) + 1,
      },
    }));
    return () =>
      set((state) => {
        const count = state.attachedViews[key] ?? 0;
        if (count <= 1) {
          const { [key]: _removed, ...rest } = state.attachedViews;
          return { attachedViews: rest };
        }
        return { attachedViews: { ...state.attachedViews, [key]: count - 1 } };
      });
  },
  takeOver: (key) => {
    const active = get().active;
    if (!active || active.key !== key) return null;
    const takeover: MediaTakeover = {
      currentTime: active.currentTime,
      playing: active.playing,
    };
    set({ active: null });
    const element = hostElements[active.kind];
    if (element) {
      element.pause();
      element.removeAttribute("src");
      element.load();
    }
    return takeover;
  },
}));

export function selectMediaMiniPlayerVisible(state: {
  active: ActiveMediaPlayback | null;
  attachedViews: Readonly<Record<string, number>>;
}): boolean {
  return state.active !== null && (state.attachedViews[state.active.key] ?? 0) === 0;
}
