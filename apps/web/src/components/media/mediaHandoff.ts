import { createContext, useContext, useEffect, useRef } from "react";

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
  readonly origin?: MediaPlaybackOrigin | null | undefined;
}

/**
 * Ref callback for a media element: hands playback to the global host when the
 * view unmounts or hides, and takes it back when the view returns.
 */
export function useMediaHandoff(
  descriptor: MediaHandoffDescriptor,
): (element: HTMLMediaElement | null) => (() => void) | undefined {
  const contextOrigin = useContext(MediaOriginContext);
  const visible = useContext(MediaViewVisibilityContext);
  const origin = descriptor.origin ?? contextOrigin;
  const latest = useRef({ descriptor, origin });
  // Ref writes belong after render; the callbacks below only read them later.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors media metadata for event handlers that outlive the render that created them.
  useEffect(() => {
    latest.current = { descriptor, origin };
  });
  const key = mediaPlaybackKey({
    kind: descriptor.kind,
    title: descriptor.title,
    src: descriptor.src ?? "",
    origin,
  });
  const elementRef = useRef<HTMLMediaElement | null>(null);
  const detachRef = useRef<(() => void) | null>(null);

  const handOff = (element: HTMLMediaElement) => {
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
  };

  const takeOver = (element: HTMLMediaElement) => {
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
  };

  const attachView = (element: HTMLMediaElement) => {
    if (detachRef.current) return;
    detachRef.current = useMediaPlaybackStore.getState().attachView(key);
    takeOver(element);
  };

  const detachView = () => {
    detachRef.current?.();
    detachRef.current = null;
  };

  const mediaRef = (element: HTMLMediaElement | null) => {
    if (!element) return;
    elementRef.current = element;
    if (visible) attachView(element);
    return () => {
      elementRef.current = null;
      detachView();
      handOff(element);
    };
  };

  // The ref callback also changes with visibility, but this keeps a hidden view
  // handing off even if React reuses the same callback instance.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the mounted media element in step with view visibility.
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
