// What the page of `bun run latency` (`packages/ui/tests/latency/page.ts`) offers to the process that
// drives it (`packages/desktop/tests/latency/main.ts`). Types alone, and here because neither package
// may read the other.

/** `at` in milliseconds, on the page's clock. */
export type TraceEvent =
  /** An input event reached the page. */
  | { at: number; kind: "input"; type: string }
  /** The canvas changed. */
  | { at: number; kind: "edit" }
  /** An animation frame: what changed before it is on screen by the next one. */
  | { at: number; kind: "frame" }
  | {
      at: number;
      kind: "link";
      what: "sent" | "arrived" | "lost";
      to: "host" | "view";
      type: string;
      bytes: number;
    };

export type LatencyPage = {
  ids: Record<"screen" | "title" | "card", string>;
  /** Starts a new trace, and returns the one before. */
  trace(): TraceEvent[];
  selection(): string[];
  /** The host's side: the document, as text, and what its history and its clock say. */
  host(): { text: string; selection: string[]; revision: number; reserved: boolean };
  /** The view's side. */
  view(): { text: string; pending: number; drafts: string[][]; editing: boolean };
  /** How many times the host's history can be undone. */
  entries(): number;
  agent(name: string, input: unknown): void;
  drop(): void;
  restore(): void;
};
