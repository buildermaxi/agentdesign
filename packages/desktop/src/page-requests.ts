import {
  type AgentsActivity,
  type AgentReads,
  type CachedFontFace,
  type ChosenImage,
  type FontAdded,
  type HostList,
  type LibraryReport,
  MAX_IMAGE_BYTES,
  type MainMessage,
  type ProjectsReport,
  readAgentsActivity,
  readAgentReads,
  readLibraryReport,
  readProjectsReport,
  type RendererMessage,
  type ResolvedImage,
} from "@opendesign/core";
import {
  type ActionFailure,
  type ActionInput,
  type ActionOutput,
  type HostAction,
  type HostImage,
  isBundlePath,
} from "@opendesign/server";
import * as fs from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { RunAction } from "./file-actions.ts";
import type { ServerLink } from "./server-link.ts";
import type { Left } from "./tabs.ts";

/**
 * What the pages of one place ask of its server that no view does (#268): Home's list and its files, the
 * Library screen, images and fonts. The dialogs are the window's; the rest is the server's to do, or to
 * refuse: one that was joined has only its folder. A page is always answered: it waits for it. There is no
 * way from here to the server of another place (#108).
 */
export type PageRequests = {
  act: RunAction;
  /**
   * Leaves a document, its changes on the disk but for those of `discard`. A server that was joined
   * keeps it whoever leaves: it is not asked, and a tab closes on one that went. The window's own is
   * waited for as long as it takes: given up, it could still close the document under its tab.
   */
  leave(document: string, discard: number | null): Promise<Left>;
  /**
   * One of the server's lists, or `null` when it has none, or none that makes sense, or once the
   * window left it for good.
   */
  agents(): Promise<AgentsActivity | null>;
  reads(): Promise<AgentReads | null>;
  fonts(): Promise<CachedFontFace[] | null>;
  /** What Home lists of it. */
  files(): Promise<ProjectsReport | null>;
  /** Handles a message of a page, `answer` reaching that page. False when it is not one of these. */
  receive(message: RendererMessage, answer: Answer): boolean;
  /** Sends Home its list, after what it asked before. */
  listHome(): void;
};
type Answer = (message: MainMessage) => void;
type Link = Pick<ServerLink, "reach" | "now" | "joined" | "remote">;

export type PageRequestsOptions = {
  link: Link;
  /** The project it is on a server elsewhere: only its designs are asked of it. `null`: this machine. */
  project: string | null;
  /** The window left the place for good: nothing of it is told any more. */
  isLeft(): boolean;
  /** Picks an image file. `null`: nothing was picked. */
  pickImageFile(): Promise<string | null>;
  /** Picks another folder for new files. `null`: none. */
  chooseFolder(current: string): Promise<string | null>;
  /** Shows a file in the system's file manager. */
  reveal(path: string): void;
  /** Opens a design or a bundle in a tab. */
  openPath(path: string): void;
  /** Reaches Home, while it lists the designs of this place. */
  home: Answer;
  /** Its server said what it has. */
  onListed(report: ProjectsReport): void;
  /** Shows a failure on what the window shows. */
  report(message: string): void;
};

/** Of what was asked of a place the window left since. */
const LEFT = "Its place was left.";
/** Said until the server is back. */
export const NO_ANSWER = "agentdesign's server does not answer.";
/** The same of a server the person has asked no more. */
export const PAUSED = "Reconnecting to its server is paused: resume it in Settings.";
/** `what` it is about, as in "This server does not …". */
const absent = (what: string, remote: boolean) =>
  remote
    ? `The server of these designs does not ${what} for this app.`
    : `The server this window joined does not ${what}: do it in a window with a server of its own.`;
const NOT_THERE = "These designs are on a server of another machine: it opens no file but its own.";
const NOT_HERE = "This design is on a server: open it from Home, once its project shows there.";

/** All that a server of another machine is asked to do. */
const REMOTE: ReadonlySet<HostAction> = new Set(["open", "new"]);

/** What an action does, for a server that has not got it. */
const ABSENT: Partial<Record<HostAction, string>> = {
  duplicate: "copy files",
  "rename-file": "rename files that are not open",
  trash: "move files to the Trash",
  forget: "forget files",
  folder: "change its folder",
  "delete-images": "delete images",
  "empty-library": "delete images",
  "add-font": "download fonts",
  "export-nodes": "export images and PDFs",
  "add-images": "download images",
  "font-families": "download fonts",
};

type Projects = Extract<RendererMessage, { type: `projects-${string}` }>;
type Library = Extract<RendererMessage, { type: `library-${string}` }>;

const failure = (message: string): ActionFailure => ({ ok: false, reason: "failed", message });
const chosen = (added: HostImage | ActionFailure): ChosenImage =>
  added.ok
    ? { ok: true, src: added.src, width: added.width, height: added.height }
    : { ok: false, reason: "failed", message: added.message };

export function createPageRequests(options: PageRequestsOptions): PageRequests {
  const { link, isLeft, home, report } = options;
  let homeQueue: Promise<unknown> = Promise.resolve();
  let libraryQueue: Promise<unknown> = Promise.resolve();
  /** The last list Home was given: only its files are shown in the file manager. */
  let listed: ProjectsReport | null = null;
  /**
   * Where each file asked to be renamed is once that is done: Home shows the former name until its next
   * list, and what the person opens there is that file.
   */
  const renaming = new Map<string, Promise<string>>();

  async function act<A extends HostAction>(
    action: A,
    input: ActionInput<A>,
  ): Promise<ActionOutput<A> | ActionFailure> {
    if (action === "open") {
      const { path } = input as ActionInput<"open">;
      const renamed = renaming.get(path);
      if (renamed !== undefined) input = { path: await renamed } as ActionInput<A>;
    }
    const reached = await link.reach();
    if (reached === null) return failure(NO_ANSWER);
    const names = action === "open" ? (input as ActionInput<"open">).path : null;
    if (!link.remote && names !== null && isReference(names)) return failure(NOT_HERE);
    if (link.remote) {
      // Not even its name goes there.
      const own = `${REFERENCE}${options.project}/`;
      if (action === "extract" || (names !== null && !names.startsWith(own))) {
        return failure(NOT_THERE);
      }
      // The input of the others may name a file of this machine.
      if (!REMOTE.has(action)) return failure(absent(ABSENT[action] ?? "do this", true));
    }
    try {
      const done = await reached.client.act(action, input);
      return done ?? failure(absent(ABSENT[action] ?? "do this", link.remote));
    } catch (error) {
      // Its own words, when it had some.
      const said = error instanceof Error && error.message !== "" ? error.message : NO_ANSWER;
      return failure(link.now === reached ? said : NO_ANSWER);
    }
  }

  async function leave(document: string, discard: number | null): Promise<Left> {
    if (link.joined) return { ok: true };
    const left = await act("leave", { document, discard });
    if (left.ok) return left;
    const change = "change" in left && left.change !== undefined ? left.change : null;
    return { ok: false, message: left.message, change };
  }

  async function list<T>(name: HostList, read: (value: unknown) => T | undefined) {
    const reached = await link.reach();
    const value = await reached?.client.list(name).catch(() => null);
    return isLeft() ? null : (read(value) ?? null);
  }

  /**
   * Does `work` after what is in `queue`, unless the window left the place. One that fails keeps none of
   * the next from running.
   */
  function after(queue: Promise<unknown>, work: () => Promise<void>): Promise<unknown> {
    return queue
      .then(() => (isLeft() ? undefined : work()))
      .catch((error: unknown) => {
        if (!isLeft()) report(detail(error));
      });
  }

  // --- Home ---------------------------------------------------------------------------------------

  async function sendProjects(message: string | null): Promise<void> {
    const projects = await list("files", readProjectsReport);
    if (isLeft()) return;
    if (projects !== null) {
      listed = projects;
      options.onListed(projects);
    }
    if (listed === null) return report(NO_ANSWER);
    home({ type: "projects", report: listed, message });
  }

  async function answerProjects(
    message: Exclude<Projects, { type: "projects-rename" }>,
  ): Promise<void> {
    switch (message.type) {
      case "projects-read":
        // Always answered: a document opening may fail, and Home must not wait for a list.
        return sendProjects(null);
      case "projects-open":
        return sendProjects(`${basename(message.path)} is not an agentdesign file or bundle.`);
      case "projects-reveal":
        if (listed?.projects.some(({ path }) => path === message.path) === true) {
          options.reveal(message.path);
        }
        return;
      case "projects-folder": {
        const picked = await options.chooseFolder(listed?.folder ?? "");
        if (picked === null || isLeft()) return;
        const changed = await act("folder", { path: picked });
        if (!changed.ok && !isLeft()) report(changed.message);
        return sendProjects(null);
      }
      case "projects-duplicate":
        return sendProjects((await act("duplicate", { path: message.path })).message);
      case "projects-forget":
        return sendProjects((await act("forget", { paths: message.paths })).message);
      case "projects-trash":
        return sendProjects((await act("trash", { paths: message.paths })).message);
    }
  }

  function rename({ path, name }: Extract<Projects, { type: "projects-rename" }>): void {
    const done = Promise.withResolvers<string>();
    renaming.set(path, done.promise);
    homeQueue = after(homeQueue, async () => {
      const renamed = await act("rename-file", { path, name });
      done.resolve(("path" in renamed ? renamed.path : undefined) ?? path);
      await sendProjects(renamed.message);
    }).finally(() => {
      // It may never have been asked.
      done.resolve(path);
      if (renaming.get(path) === done.promise) renaming.delete(path);
    });
  }

  // --- The Library screen -------------------------------------------------------------------------

  async function answerLibrary(message: Library, answer: Answer): Promise<void> {
    const show = (library: LibraryReport, said: string | null) => {
      if (!isLeft()) answer({ type: "library", report: library, message: said });
    };
    if (message.type !== "library-read") {
      const done =
        message.type === "library-delete"
          ? await act("delete-images", { hashes: message.hashes, forget: message.forget })
          : await act("empty-library", { hashes: message.hashes });
      if ("report" in done) return show(done.report, done.message);
      if (isLeft()) return;
      // An outcome all the same: the window's confirmation waits for one.
      const why = `The image library failed: ${done.message}`;
      report(why);
      const now = await list("library", readLibraryReport);
      if (now !== null) show(now, why);
      return;
    }
    const now = await list("library", readLibraryReport);
    if (isLeft()) return;
    if (now === null) report("The image library could not be read.");
    else show(now, null);
  }

  // --- Images and fonts ---------------------------------------------------------------------------

  async function chooseImage(): Promise<ChosenImage> {
    let path: string | null;
    try {
      path = await options.pickImageFile();
    } catch (error) {
      return { ok: false, reason: "failed", message: `The file dialog failed: ${detail(error)}` };
    }
    if (path === null) return { ok: false, reason: "canceled", message: "No image was picked." };
    if (link.remote) {
      const { size } = await fs.stat(path);
      if (size > MAX_IMAGE_BYTES) return chosen(failure("The image is too large."));
      return addImage(new Uint8Array(await fs.readFile(path)));
    }
    return chosen(await act("add-image", { path }));
  }

  async function addImage(bytes: Uint8Array): Promise<ChosenImage> {
    const reached = await link.reach();
    if (isLeft()) return chosen(failure(LEFT));
    const added = await reached?.client.addImage(bytes).catch(() => null);
    return chosen(added ?? { ok: false, message: NO_ANSWER });
  }

  /** An image in the text of its address goes to a server elsewhere as any other. */
  async function sendImage(source: string): Promise<ResolvedImage> {
    if (!/^data:image\//i.test(source)) {
      return { ok: false, message: absent("download images", true) };
    }
    const bytes = await fetch(source)
      .then((read) => read.arrayBuffer())
      .catch(() => null);
    if (bytes === null) return { ok: false, message: "It is no image." };
    const added = await addImage(new Uint8Array(bytes));
    return added.ok ? { ok: true, src: added.src } : { ok: false, message: added.message };
  }

  async function resolveImages(sources: string[]): Promise<ResolvedImage[]> {
    if (link.remote) {
      const added: ResolvedImage[] = [];
      // The server takes few at a time.
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      for (const source of sources) added.push(await sendImage(source));
      return added;
    }
    const added = await act("add-images", { sources });
    return "images" in added
      ? added.images
      : sources.map(() => ({ ok: false, message: added.message }));
  }

  async function addFont(family: string): Promise<FontAdded> {
    const added = await act("add-font", { family });
    return added.ok ? { ok: true } : { ok: false, message: added.message };
  }

  return {
    act,
    leave,
    agents: () => list("agents", readAgentsActivity),
    // The list has the name it had when it told more of what agents did.
    reads: () => list("work", readAgentReads),
    files: () => list("files", readProjectsReport),
    // Checked by the page, face by face.
    fonts: () => list("fonts", (value) => (Array.isArray(value) ? value : undefined)),
    listHome() {
      homeQueue = after(homeQueue, () => sendProjects(null));
    },
    receive(message, answer) {
      switch (message.type) {
        case "projects-open":
          // Now, not after what the queue waits for: what the person looks at next comes after it.
          if (isOpenablePath(message.path)) options.openPath(message.path);
          else homeQueue = after(homeQueue, () => answerProjects(message));
          return true;
        case "projects-rename":
          rename(message);
          return true;
        case "projects-read":
        case "projects-duplicate":
        case "projects-reveal":
        case "projects-trash":
        case "projects-forget":
        case "projects-folder":
          // One at a time: each outcome reaches Home in order.
          homeQueue = after(homeQueue, () => answerProjects(message));
          return true;
        case "library-read":
        case "library-delete":
        case "library-empty":
          libraryQueue = after(libraryQueue, () => answerLibrary(message, answer));
          return true;
        case "choose-image":
        case "add-image": {
          const { id } = message;
          const asked = message.type === "choose-image" ? chooseImage() : addImage(message.bytes);
          void asked
            .catch((error: unknown) => chosen(failure(detail(error))))
            .then((result) => answer({ type: "image-chosen", id, result }));
          return true;
        }
        case "resolve-images": {
          const { id } = message;
          void resolveImages(message.sources).then((results) =>
            answer({ type: "images-resolved", id, results }),
          );
          return true;
        }
        case "fonts-used":
          // A server that downloads none has nothing to answer.
          void act("want-fonts", { families: message.families });
          return true;
        case "font-families-read":
          void act("font-families", {}).then((families) =>
            answer({
              type: "font-families",
              families:
                "google" in families
                  ? families
                  : { installed: [], installedError: families.message, google: [] },
            }),
          );
          return true;
        case "font-add": {
          const { id } = message;
          void addFont(message.family).then((result) => answer({ type: "font-added", id, result }));
          return true;
        }
        default:
          return false;
      }
    },
  };
}

const detail = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A design of a server elsewhere: `opendesign://<project>/<document>/<file name>`. */
const REFERENCE = "opendesign://";
const isReference = (path: string) => path.startsWith(REFERENCE);

/** A design or a bundle, by its name: what Home opens from a card or a drop. */
function isOpenablePath(path: string): boolean {
  if (isReference(path)) return true;
  return isAbsolute(path) && (path.endsWith(".opendesign") || isBundlePath(path));
}
