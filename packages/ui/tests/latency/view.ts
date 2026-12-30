import {
  createSyncClient,
  type Document,
  type SharedDocument,
  type SyncDraft,
  type SyncOutcomeReason,
  type Timers,
} from "@opendesign/core";
import type { Renderer, RendererOptions } from "../../src/app.ts";
import { startBrowserView } from "../../src/browser.ts";
import { draftTexts } from "../../src/overlap-words.ts";
import type { Link } from "./link.ts";

export const PATH = "/designs/latency.opendesign";

/** The page of a browser as a person has it, on the document at the other end of `link`. */
export type View = {
  readonly renderer: Renderer;
  readonly shared: SharedDocument;
  /** The document shown. */
  readonly document: Document;
  /** How many operations the host has not answered. */
  readonly pending: number;
  readonly drafts: { reason: SyncOutcomeReason; texts: string[] }[];
  selection(): readonly string[];
};

/** The page's address must name `PATH`: `#` and the path, encoded. */
export function createView(options: {
  container: HTMLElement;
  link: Link;
  timers: Timers;
  now: () => number;
  /** Tells the IDs made here from the host's. */
  suffix: string;
  editor?: RendererOptions["editor"];
}): View {
  const { container, link, timers, now, suffix } = options;
  const browser = startBrowserView({
    base: "http://127.0.0.1:7431",
    container,
    connect: (of) => createSyncClient({ ...of, transport: link.transport, timers }),
    // No font downloaded, no image missing.
    get: async () => ({ status: 200, text: "[]" }),
    timers,
    now,
    newSuffix: () => suffix,
    ...(options.editor === undefined ? {} : { editor: options.editor }),
  });
  const shared = () => {
    if (browser.shown === null) throw new Error("The page has no document yet.");
    return browser.shown;
  };
  return {
    renderer: browser.renderer,
    get shared() {
      return shared();
    },
    get document() {
      return shared().document as Document;
    },
    get pending() {
      return shared().client.pending;
    },
    get drafts() {
      return shared().client.drafts.map((draft: SyncDraft) => ({
        reason: draft.refusal.reason,
        texts: draftTexts(draft),
      }));
    },
    selection: () => browser.renderer.viewState()?.selection ?? [],
  };
}
