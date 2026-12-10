import { createContext, useCallback, useContext, useEffect, useRef } from "react";

import {
  EMPTY_MEDIA_ORIGIN,
  mediaPlaybackKey,
  useMediaPlaybackStore,
  type MediaPlaybackKind,
  type MediaPlaybackOrigin,
} from "~/mediaPlaybackStore";

/**
 * Where media rendered below this provider came from. `ChatView` supplies the
 * open thread, and the file viewer narrows it to the file it shows.
 */
export const MediaOriginContext = createContext<MediaPlaybackOrigin>(EMPTY_MEDIA_ORIGIN);

/**
 * Whether the view around a medium is on screen. A hidden file viewer keeps its
 * content mounted, so media there hands off to the mini-player instead of
 * playing invisibly.
 */
export const MediaViewVisibilityContext = createContext(true);

export interface MediaHandoffDescriptor {
  readonly kind: MediaPlaybackKind;
  readonly title: string;
  readonly src: string | null;
  /** Overrides the surrounding origin, for media whose path is not in context. */
  readonly origin?: MediaPlaybackOrigin | null;
}

/**
 * Ref callback for a media element that keeps playback alive when its view
 * unmounts or is hidden. While the element is shown it owns playback; when it
 * goes away it hands the current source, position and volume to the global
 * host, and a view that comes back takes playback over instead of starting a
 * second copy.
 */
export function useMediaHandoff(
  descriptor: MediaHandoffDescriptor,
): (element: HTMLMediaElement | null) => (() => void) | undefined {
  const contextOrigin = useContext(MediaOriginContext);
  const visible = useContext(MediaViewVisibilityContext);
  const origin = descriptor.origin ?? contextOrigin;
  const latest = useRef({ descriptor, origin });
  latest.current = { descriptor, origin };
  const key = mediaPlaybackKey({
    kind: descriptor.kind,
    title: descriptor.title,
    src: descriptor.src ?? "",
    origin,
  });
  const elementRef = useRef<HTMLMediaElement | null>(null);
  const detachRef = useRef<(() => void) | null>(null);

  const handOff = useCallback((element: HTMLMediaElement) => {
    if (element.paused || element.ended) return;
    const src = element.currentSrc || element.src;
    if (!src) return;
    const { descriptor: current, origin: currentOrigin } = latest.current;
    useMediaPlaybackStore.getState().play({
      kind: current.kind,
      title: current.title,
      src,
      origin: currentOrigin,
      currentTime: element.currentTime,
      volume: element.volume,
      muted: element.muted,
      playbackRate: element.playbackRate,
    });
    element.pause();
  }, []);

  const takeOver = useCallback(
    (element: HTMLMediaElement) => {
      const takeover = useMediaPlaybackStore.getState().takeOver(key);
      if (!takeover) return;
      const resume = () => {
        try {
          element.currentTime = takeover.currentTime;
        } catch {
          // A seek before metadata is refused; the element still starts over.
        }
        if (!takeover.playing) return;
        void element.play().catch(() => {
          // Autoplay refused: keep the medium alive in the host rather than stopping it.
          const { descriptor: current, origin: currentOrigin } = latest.current;
          const src = element.currentSrc || element.src;
          if (!src) return;
          useMediaPlaybackStore.getState().play({
            kind: current.kind,
            title: current.title,
            src,
            origin: currentOrigin,
            currentTime: takeover.currentTime,
            volume: element.volume,
            muted: element.muted,
            playbackRate: element.playbackRate,
          });
        });
      };
      if (element.readyState >= 1) resume();
      else element.addEventListener("loadedmetadata", resume, { once: true });
    },
    [key],
  );

  const attachView = useCallback(
    (element: HTMLMediaElement) => {
      if (detachRef.current) return;
      detachRef.current = useMediaPlaybackStore.getState().attachView(key);
      takeOver(element);
    },
    [key, takeOver],
  );

  const detachView = useCallback(() => {
    detachRef.current?.();
    detachRef.current = null;
  }, []);

  const mediaRef = useCallback(
    (element: HTMLMediaElement | null) => {
      if (!element) return;
      elementRef.current = element;
      if (visible) attachView(element);
      return () => {
        elementRef.current = null;
        detachView();
        handOff(element);
      };
    },
    [attachView, detachView, handOff, visible],
  );

  // The ref callback also changes with visibility, but this keeps a hidden view
  // handing off even if React reuses the same callback instance.
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    if (visible) attachView(element);
    else {
      detachView();
      handOff(element);
    }
  }, [attachView, detachView, handOff, visible]);

  return mediaRef;
}
