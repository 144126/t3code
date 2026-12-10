import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  formatMediaTime,
  mediaHostElement,
  registerMediaHostElement,
  selectMediaMiniPlayerVisible,
  useMediaPlaybackStore,
  type MediaPlaybackKind,
} from "~/mediaPlaybackStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * The permanent home of media that outlives its conversation or file view.
 * Mounted above the thread routes, so navigating between threads never
 * unmounts the playing element.
 */
export function MediaPlaybackHost() {
  const gt = useGT();
  const navigate = useNavigate();
  const active = useMediaPlaybackStore((state) => state.active);
  const miniPlayerVisible = useMediaPlaybackStore(selectMediaMiniPlayerVisible);
  const [videoExpanded, setVideoExpanded] = useState(true);
  const showVideo =
    active?.kind === "video" && miniPlayerVisible && videoExpanded && active !== null;

  const audioRef = (element: HTMLAudioElement | null) => {
    if (!element) return;
    const unregister = registerMediaHostElement("audio", element);
    const unbind = bindMediaPlaybackEvents(element, "audio");
    return () => {
      unbind();
      unregister();
    };
  };

  const videoRef = (element: HTMLVideoElement | null) => {
    if (!element) return;
    const unregister = registerMediaHostElement("video", element);
    const unbind = bindMediaPlaybackEvents(element, "video");
    return () => {
      unbind();
      unregister();
    };
  };

  // One medium at a time: a new element starting anywhere replaces the host's.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps a document-level play listener in step with the media store while mounted.
  useEffect(() => {
    const onPlay = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLMediaElement)) return;
      const state = useMediaPlaybackStore.getState();
      const current = state.active;
      if (!current || target === mediaHostElement(current.kind)) return;
      state.stop(current.id);
    };
    document.addEventListener("play", onPlay, true);
    return () => document.removeEventListener("play", onPlay, true);
  }, []);

  const returnToOrigin = () => {
    if (!active?.origin.threadRef) return;
    if (active.origin.filePath) {
      useRightPanelStore.getState().openFile(active.origin.threadRef, active.origin.filePath);
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(active.origin.threadRef),
    });
  };

  const duration = active && Number.isFinite(active.duration) ? active.duration : 0;
  const currentTime = active ? Math.min(active.currentTime, duration || active.currentTime) : 0;

  return (
    <>
      <audio ref={audioRef} hidden aria-hidden />
      <div
        aria-hidden={!showVideo}
        className={cn(
          "pointer-events-auto fixed bottom-20 left-1/2 z-50 w-[min(92vw,22rem)] -translate-x-1/2 overflow-hidden rounded-xl border border-border/70 bg-black shadow-lg",
          showVideo ? "block" : "hidden",
        )}
      >
        <video ref={videoRef} playsInline className="aspect-video w-full bg-black object-contain" />
      </div>
      {miniPlayerVisible && active ? (
        <section
          aria-label={gt("Media player")}
          className="pointer-events-auto fixed bottom-4 left-1/2 z-50 flex w-[min(92vw,32rem)] -translate-x-1/2 flex-col gap-1 rounded-xl border border-border/70 bg-background/95 px-2 py-1.5 text-foreground shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/80"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={active.playing ? gt("Pause") : gt("Play")}
              onClick={() => useMediaPlaybackStore.getState().toggle()}
            >
              {active.playing ? <PauseIcon /> : <PlayIcon />}
            </Button>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={returnToOrigin}
                    disabled={!active.origin.threadRef}
                    className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
                  />
                }
              >
                {active.title}
                <span className="ml-1.5 inline-flex items-center align-[-1px] text-muted-foreground">
                  <ArrowUpRightIcon aria-hidden className="size-3" />
                </span>
              </TooltipTrigger>
              <TooltipPopup>{active.title}</TooltipPopup>
            </Tooltip>
            {active.kind === "video" ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={videoExpanded ? gt("Collapse video") : gt("Expand video")}
                onClick={() => setVideoExpanded((expanded) => !expanded)}
              >
                {videoExpanded ? <ChevronDownIcon /> : <ChevronUpIcon />}
              </Button>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Close media player")}
              onClick={() => useMediaPlaybackStore.getState().stop()}
            >
              <XIcon />
            </Button>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <input
              type="range"
              min={0}
              max={duration || 0}
              step={0.1}
              value={currentTime}
              disabled={duration <= 0}
              aria-label={gt("Seek")}
              onChange={(event) =>
                useMediaPlaybackStore.getState().seek(event.currentTarget.valueAsNumber)
              }
              className="h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-muted accent-foreground disabled:cursor-default [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-foreground"
            />
            <span dir="ltr" className="shrink-0 text-3xs tabular-nums text-muted-foreground">
              {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
            </span>
          </div>
        </section>
      ) : null}
    </>
  );
}

function bindMediaPlaybackEvents(element: HTMLMediaElement, kind: MediaPlaybackKind): () => void {
  const sync = () => {
    const state = useMediaPlaybackStore.getState();
    const active = state.active;
    if (!active || active.kind !== kind) return;
    state.update(active.id, {
      playing: !element.paused && !element.ended,
      currentTime: element.currentTime,
      duration: Number.isFinite(element.duration) ? element.duration : active.duration,
      muted: element.muted,
      volume: element.volume,
    });
  };
  const events = [
    "play",
    "pause",
    "timeupdate",
    "durationchange",
    "loadedmetadata",
    "volumechange",
    "ended",
  ] as const;
  for (const event of events) element.addEventListener(event, sync);
  return () => {
    for (const event of events) element.removeEventListener(event, sync);
  };
}
