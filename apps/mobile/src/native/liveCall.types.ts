export interface LiveCallThread {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
}

export type LiveCallEvent =
  /** A call began, or moved to another thread. Without a thread, a new one is meant. */
  | { readonly type: "call"; readonly thread: string | null }
  | { readonly type: "said"; readonly text: string }
  | { readonly type: "end" }
  /** The thread picker opened and wants the latest threads. */
  | { readonly type: "threads" }
  /** Nothing is going on; the app may sleep in the background again. */
  | { readonly type: "rest" };

export interface LiveCallModule {
  readonly available: boolean;
  canFloat(): boolean;
  askToFloat(): void;
  show(labels: {
    readonly start: string;
    readonly end: string;
    readonly newThread: string;
    readonly notification: string;
  }): Promise<boolean>;
  hide(): Promise<void>;
  setOpenThread(key: string | null): Promise<void>;
  setThreads(threads: ReadonlyArray<LiveCallThread>): Promise<void>;
  setCallThread(key: string): Promise<void>;
  say(line: string, voice: string, speed: number): Promise<void>;
  working(value: boolean): Promise<void>;
  next(): Promise<LiveCallEvent>;
}
