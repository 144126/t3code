export interface LiveCallThread {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
}

export type LiveCallEvent =
  /** A call began. Without a thread, a new one is meant. */
  | { readonly type: "call"; readonly id: number; readonly thread: string | null }
  | { readonly type: "said"; readonly id: number; readonly text: string }
  | { readonly type: "end"; readonly id: number }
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
    readonly calls: string;
    readonly mute: string;
    readonly unmute: string;
    readonly endCall: string;
  }): Promise<boolean>;
  hide(): Promise<void>;
  setOpenThread(key: string | null): Promise<void>;
  setThreads(threads: ReadonlyArray<LiveCallThread>): Promise<void>;
  setCallThread(id: number, key: string): Promise<void>;
  setDictation(active: boolean): Promise<void>;
  setHeld(id: number, held: boolean): Promise<void>;
  say(id: number, line: string, voice: string, speed: number): Promise<void>;
  working(id: number, value: boolean): Promise<void>;
  next(): Promise<LiveCallEvent>;
}
