import {
  type AgentsActivity,
  type AgentWork,
  type CachedFontFace,
  type ChosenImage,
  type FontAdded,
  type HostList,
  type LibraryReport,
  MAX_IMAGE_BYTES,
  type MainMessage,
  type ProjectsReport,
  readAgentsActivity,
  readAgentWork,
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
 * What the pages ask of the server that no view does (#268): Home's list and its files, the Library
 * screen, images and fonts. The dialogs are the window's; the rest is the server's to do, or to
 * refuse: one that was joined has only its folder. A page is always answered: it waits for it.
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
   * window left it: an answer that comes late is not about the next server.
   */
  agents(): Promise<AgentsActivity | null>;
  work(): Promise<AgentWork | null>;
  fonts(): Promise<CachedFontFace[] | null>;
  /** Handles a message of a page, `answer` reaching that page. False when it is not one of these. */
  receive(message: RendererMessage, answer: Answer): boolean;
  /** Sends Home its list, after what it asked before. */
  listHome(): void;
  /** The window goes to another server: nothing of the former one reaches Home any more. */
  forget(): void;
};
type Answer = (message: MainMessage) => void;
type Link = Pick<ServerLink, "reach" | "now" | "joined" | "remote">;

export type PageRequestsOptions = {
  /** That of the place the window is in: another one, once it went elsewhere. */
  link(): Link;
  /** Picks an image file. `null`: nothing was picked. */
  pickImageFile(): Promise<string | null>;
  /** Picks another folder for new files. `null`: none. */
  chooseFolder(current: string): Promise<string | null>;
  /** Shows a file in the system's file manager. */
  reveal(path: string): void;
  /** Opens a design or a bundle in a tab. */
  openPath(path: string): void;
  /** Reaches Home. */
  home: Answer;
  /** Shows a failure on what the window shows. */
  report(message: string): void;
};

/** Of what was asked of a server the window left since. */
const LEFT = "The window went to another place.";
/** Said until the server is back. */
export const NO_ANSWER = "agentdesign's server does not answer.";
/** `what` it is about, as in "This server does not …". */
const absent = (what: string, remote: boolean) =>
  remote
    ? `The server of these designs does not ${what} for this app.`
    : `The server this window joined does not ${what}: do it in a window with a server of its own.`;
const NOT_THERE = "These designs are on a server of another machine: it opens no file of this one.";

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
  const { home, report } = options;
  let homeQueue: Promise<unknown> = Promise.resolve();
  let libraryQueue: Promise<unknown> = Promise.resolve();
  /** The last list Home was given: only its files are shown in the file manager. */
  let listed: ProjectsReport | null = null;
  /** The window is no longer on the server of `link`: what is asked of that one goes to no other. */
  const isLeft = (link: Link) => options.link() !== link;

  /** `link`: the server it is asked of, wherever the window goes meanwhile. */
  async function act<A extends HostAction>(
    action: A,
    input: ActionInput<A>,
    link: Link = options.link(),
  ): Promise<ActionOutput<A> | ActionFailure> {
    const reached = await link.reach();
    if (reached === null) return failure(NO_ANSWER);
    if (link.remote) {
      // Not even its name goes there.
      const names = action === "open" ? (input as ActionInput<"open">).path : null;
      if (action === "extract" || (names !== null && !isReference(names))) {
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
    if (options.link().joined) return { ok: true };
    const left = await act("leave", { document, discard });
    if (left.ok) return left;
    const change = "change" in left && left.change !== undefined ? left.change : null;
    return { ok: false, message: left.message, change };
  }

  async function list<T>(
    name: HostList,
    read: (value: unknown) => T | undefined,
    link: Link = options.link(),
  ) {
    const reached = await link.reach();
    const value = await reached?.client.list(name).catch(() => null);
    return isLeft(link) ? null : (read(value) ?? null);
  }

  /**
   * Does `work` after what is in `queue`, unless the window left the server it was for. One that
   * fails keeps none of the next from running.
   */
  function after(queue: Promise<unknown>, work: (link: Link) => Promise<void>): Promise<unknown> {
    const link = options.link();
    return queue
      .then(() => (isLeft(link) ? undefined : work(link)))
      .catch((error: unknown) => {
        if (!isLeft(link)) report(detail(error));
      });
  }

  // --- Home ---------------------------------------------------------------------------------------

  async function sendProjects(link: Link, message: string | null): Promise<void> {
    const projects = await list("files", readProjectsReport, link);
    if (isLeft(link)) return;
    if (projects !== null) listed = projects;
    if (listed === null) return report(NO_ANSWER);
    home({ type: "projects", report: listed, message });
  }

  async function answerProjects(link: Link, message: Projects): Promise<void> {
    switch (message.type) {
      case "projects-read":
        // Always answered: a document opening may fail, and Home must not wait for a list.
        return sendProjects(link, null);
      case "projects-open":
        if (!isOpenablePath(message.path)) {
          return sendProjects(
            link,
            `${basename(message.path)} is not an agentdesign file or bundle.`,
          );
        }
        // Not waited for: a bundle may ask where to extract, and the queue would wait for it.
        return options.openPath(message.path);
      case "projects-reveal":
        if (listed?.projects.some(({ path }) => path === message.path) === true) {
          options.reveal(message.path);
        }
        return;
      case "projects-folder": {
        const picked = await options.chooseFolder(listed?.folder ?? "");
        if (picked === null || isLeft(link)) return;
        const changed = await act("folder", { path: picked }, link);
        if (!changed.ok && !isLeft(link)) report(changed.message);
        return sendProjects(link, null);
      }
      case "projects-duplicate":
        return sendProjects(link, (await act("duplicate", { path: message.path }, link)).message);
      case "projects-forget":
        return sendProjects(link, (await act("forget", { paths: message.paths }, link)).message);
      case "projects-rename": {
        const { path, name } = message;
        return sendProjects(link, (await act("rename-file", { path, name }, link)).message);
      }
      case "projects-trash":
        return sendProjects(link, (await act("trash", { paths: message.paths }, link)).message);
    }
  }

  // --- The Library screen -------------------------------------------------------------------------

  async function answerLibrary(link: Link, message: Library, answer: Answer): Promise<void> {
    const show = (library: LibraryReport, said: string | null) => {
      if (!isLeft(link)) answer({ type: "library", report: library, message: said });
    };
    if (message.type !== "library-read") {
      const done =
        message.type === "library-delete"
          ? await act("delete-images", { hashes: message.hashes, forget: message.forget }, link)
          : await act("empty-library", { hashes: message.hashes }, link);
      if ("report" in done) return show(done.report, done.message);
      if (isLeft(link)) return;
      // An outcome all the same: the window's confirmation waits for one.
      const why = `The image library failed: ${done.message}`;
      report(why);
      const now = await list("library", readLibraryReport, link);
      if (now !== null) show(now, why);
      return;
    }
    const now = await list("library", readLibraryReport, link);
    if (isLeft(link)) return;
    if (now === null) report("The image library could not be read.");
    else show(now, null);
  }

  // --- Images and fonts ---------------------------------------------------------------------------

  async function chooseImage(): Promise<ChosenImage> {
    const link = options.link();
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
      return addImage(new Uint8Array(await fs.readFile(path)), link);
    }
    return chosen(await act("add-image", { path }, link));
  }

  async function addImage(bytes: Uint8Array, link = options.link()): Promise<ChosenImage> {
    const reached = await link.reach();
    if (isLeft(link)) return chosen(failure(LEFT));
    const added = await reached?.client.addImage(bytes).catch(() => null);
    return chosen(added ?? { ok: false, message: NO_ANSWER });
  }

  /** An image in the text of its address goes to a server elsewhere as any other. */
  async function sendImage(source: string, link: Link): Promise<ResolvedImage> {
    if (!/^data:image\//i.test(source)) {
      return { ok: false, message: absent("download images", true) };
    }
    const bytes = await fetch(source)
      .then((read) => read.arrayBuffer())
      .catch(() => null);
    if (bytes === null) return { ok: false, message: "It is no image." };
    const added = await addImage(new Uint8Array(bytes), link);
    return added.ok ? { ok: true, src: added.src } : { ok: false, message: added.message };
  }

  async function resolveImages(sources: string[]): Promise<ResolvedImage[]> {
    const link = options.link();
    if (link.remote) {
      const added: ResolvedImage[] = [];
      // The server takes few at a time.
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      for (const source of sources) added.push(await sendImage(source, link));
      return added;
    }
    const added = await act("add-images", { sources }, link);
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
    work: () => list("work", readAgentWork),
    // Checked by the page, face by face.
    fonts: () => list("fonts", (value) => (Array.isArray(value) ? value : undefined)),
    listHome() {
      homeQueue = after(homeQueue, (link) => sendProjects(link, null));
    },
    forget() {
      listed = null;
      // The next server waits for nothing of this one.
      [homeQueue, libraryQueue] = [Promise.resolve(), Promise.resolve()];
    },
    receive(message, answer) {
      switch (message.type) {
        case "projects-read":
        case "projects-open":
        case "projects-rename":
        case "projects-duplicate":
        case "projects-reveal":
        case "projects-trash":
        case "projects-forget":
        case "projects-folder":
          // One at a time: each outcome reaches Home in order.
          homeQueue = after(homeQueue, (link) => answerProjects(link, message));
          return true;
        case "library-read":
        case "library-delete":
        case "library-empty":
          libraryQueue = after(libraryQueue, (link) => answerLibrary(link, message, answer));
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
const isReference = (path: string) => path.startsWith("opendesign://");

/** A design or a bundle, by its name: what Home opens from a card or a drop. */
function isOpenablePath(path: string): boolean {
  if (isReference(path)) return true;
  return isAbsolute(path) && (path.endsWith(".opendesign") || isBundlePath(path));
}
