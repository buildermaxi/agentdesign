import {
  type MainActionId,
  MAIN_ACTIONS,
  readMainAction,
  readRendererAction,
  type RendererActionId,
  RENDERER_ACTIONS,
} from "./actions.ts";
import {
  type Appearance,
  type AppSettings,
  readAppearance,
  readAppSettings,
} from "./app-settings.ts";
import { isAssetReference } from "./asset-reference.ts";
import { COPY_ID, COPY_OUTCOMES, type CopyOutcome, MAX_COPIED_LENGTH } from "./copied-layers.ts";
import {
  type ExportOutcome,
  type ExportRequest,
  readExportOutcome,
  readExportRequest,
} from "./export-files.ts";
import {
  type CachedFontFace,
  FONT_FACE_URL,
  type FontAdded,
  type FontFaceStyle,
  type FontFamilies,
  type FontFamilyFaces,
  type InstalledFontFace,
  type InstalledFonts,
  isGoogleFamilyName,
  MAX_FONT_WEIGHT,
  MIN_FONT_WEIGHT,
} from "./fonts.ts";
import { MAX_IMAGE_BYTES } from "./image-header.ts";
import {
  describe,
  exactKeys,
  type Fields,
  invalid,
  isFields,
  isId,
  isTextOrNull,
  isNonNegativeInteger,
  type ParseResult,
  readList,
  readMessage,
  valid,
} from "./message-fields.ts";
import {
  isLibraryHash,
  isLibraryPath,
  type LibraryReport,
  MAX_LIBRARY_FILES,
  MAX_LIBRARY_IMAGES,
  MAX_LIBRARY_PATH_LENGTH,
  readCheckedList,
  readLibraryReport,
} from "./library.ts";
import {
  isProjectPath,
  MAX_PROJECTS,
  type ProjectsReport,
  readProjectsReport,
} from "./projects.ts";
import { type PlaceList, readPlaceLists } from "./place-lists.ts";
import {
  isSetupText,
  type McpReport,
  type McpWatch,
  readMcpReport,
  readMcpWatch,
  type SetupText,
} from "./agents.ts";
import { type AgentClient, isAgentClient, isName as isAgentName } from "./agent-fields.ts";
import {
  type CodeAnswer,
  type GivenCode,
  isServerOrigin,
  type AccessLost,
  type EnvironmentMark,
  type PlaceConnection,
  type PlacesReport,
  readLabel,
  type PlaceText,
  readCodeAnswer,
  readGivenCode,
  readPlaceConnection,
  readPlacesReport,
  readPlaceText,
  readRemotePlace,
  type RemotePlace,
} from "./places.ts";
import { MAX_TABS, readAgentNames, readTabsReport, type TabsReport } from "./tabs.ts";

/**
 * The IPC contract between the app's main process and its pages: the messages each side sends, and
 * the validators each side runs on what it receives before using it. Pure types and functions:
 * channel names, registration and anything that touches Electron stay in `desktop`.
 *
 * A design is not in it (#268): it lives on a server, and the page of a tab follows it there as any
 * view does (`sync-protocol.ts`), over a socket the main process holds for it (`link-open`). Every
 * message is structured data, never code.
 */

/** What the app's menu asks the renderer to do: the actions it runs (`actions.ts`). */
export type MenuAction = RendererActionId;
/** An action a menu item or the palette runs: the main process's or the renderer's. */
export type RunnableActionId = MainActionId | RendererActionId;

/**
 * An image the human brought in (picked in a dialog, dropped or pasted on the canvas): added to the
 * library, as its asset reference and its size in pixels. `canceled`: the human closed the dialog;
 * `failed`: it could not be added (`message` says why).
 */
export type ChosenImage =
  | { ok: true; src: string; width: number; height: number }
  | { ok: false; reason: "canceled" | "failed"; message: string };

/** What became of one outside image of pasted HTML (#171): its asset reference, or why not. */
export type ResolvedImage = { ok: true; src: string } | { ok: false; message: string };
/** The most sources one `resolve-images` message carries: more than one paste may add. */
export const MAX_RESOLVED_IMAGES = 1000;

/** Main process → renderer. */
export type MainMessage =
  /** An error to show in the window's status area. */
  | { type: "status"; message: string }
  /** Takes that message away, unless the window shows another one since (#168); `null`: any. */
  | { type: "status-gone"; message: string | null }
  /**
   * A lasting message about the app rather than the open document (the MCP server could not
   * start, say), or `null` to remove it. Opening or closing a document leaves it in place.
   */
  | { type: "notice"; message: string | null }
  /** A menu item the user chose (or its shortcut). */
  | { type: "menu"; action: MenuAction }
  /**
   * The main process's actions it cannot run now (Copy MCP URL while the server is off), sent when
   * the renderer is ready and when it changes: the palette shows them dimmed.
   */
  | { type: "unavailable"; actions: MainActionId[] }
  /**
   * The design this page is about: the file at `path`, on the server the app reaches. Sent once to
   * the page of a tab, when it is ready.
   */
  | { type: "document"; path: string }
  /** What the socket `link` tells, as `SyncSocketEvents`: nothing of it comes after `link-closed`. */
  | { type: "link-opened"; link: number }
  | { type: "link-text"; link: number; text: string }
  | { type: "link-closed"; link: number }
  /**
   * The document is about to be closed, or saved for good: what the human is doing in it ends, what
   * is typed in the panels' fields included (#236), and they change nothing more until `release`.
   * Answered by one `settled`, once the server has all of it.
   */
  | { type: "settle"; id: number }
  /** The document stays open: the human may change it again. */
  | { type: "release" }
  /** Undo or Redo of the menu: in a text field of the page, the field's. */
  | { type: "history"; kind: "undo" | "redo" }
  /**
   * Another tab is shown now (#167): the human's gesture ends and the text being edited is
   * committed, so an agent's write to this document waits for nobody.
   */
  | { type: "background" }
  /**
   * Whether the window shows this page, or another in its place (#149). Chromium says the same of a page
   * behind and of one whose window is minimized or covered, which the person still has in front.
   */
  | { type: "in-front"; is: boolean }
  /** What the tab bar shows (#167), sent to the window's own page when it changes. */
  | { type: "tabs"; report: TabsReport }
  /**
   * The window's own page has the keys: tab `id`'s name becomes a field (#168). Answered by one
   * `tab-rename`.
   */
  | { type: "tab-name"; id: number }
  /** The answer to the renderer's `choose-image` or `add-image` of the same `id`. */
  | { type: "image-chosen"; id: number; result: ChosenImage }
  /** The answer to the renderer's `resolve-images` of the same `id`: one result per source, in order. */
  | { type: "images-resolved"; id: number; results: ResolvedImage[] }
  /** The human chose File › Export…: the page asks what to export, and how. */
  | { type: "export-ask" }
  /** The answer to the renderer's `export-nodes` of the same `id`, once the files are written. */
  | { type: "exported"; id: number; outcome: ExportOutcome }
  /**
   * Every face of the Google Fonts cache, sent when the renderer is ready and again when the cache
   * changes: the canvas registers those of the families the document uses.
   */
  | { type: "fonts"; faces: CachedFontFace[] }
  /** The answer to the renderer's `font-families-read`: what its font picker lists (#169). */
  | { type: "font-families"; families: FontFamilies }
  /** The answer to the renderer's `font-add` of the same `id`, once the download ended. */
  | { type: "font-added"; id: number; result: FontAdded }
  /**
   * What the Library screen shows (#71), sent for a `library-read` and after each cleanup, with
   * what the cleanup did (`message`), or why it was refused.
   */
  | { type: "library"; report: LibraryReport; message: string | null }
  /**
   * What the Home screen lists (#166), sent for a `projects-read`, after each of its actions, when a
   * thumbnail is rendered and when Home is shown again. `message` answers an action: what
   * it did or why it was refused, `""` when there is nothing to say; `null` when the list is no
   * answer to an action (Home keeps the message it shows, and waits on for the action it sent).
   */
  | { type: "projects"; report: ProjectsReport; message: string | null }
  /** Of the server the page watches (`mcp-watch`): sent again when a call begins or ends there. */
  | { type: "mcp"; report: McpReport }
  /** The page shows the design an agent being connected is to read: the dialog goes on over it. */
  | { type: "connect-agent" }
  /** The answer to the renderer's `layers-wait` of the same `id`: `null` when it never will be whole. */
  | { type: "layers-whole"; id: number; html: string | null }
  /** The answer to the renderer's `layers-copied` of the same copy. */
  | { type: "layers-written"; copy: string; outcome: CopyOutcome }
  /** The answer to a `copy-snippet`: whether the snippet is in the clipboard. */
  | { type: "snippet-copied"; client: AgentClient; form: SetupText; ok: boolean }
  /**
   * What shows is on a server where one signs in (#270), and the person has to: at `place`, `message`
   * saying why. `ask`: `null` once they did, or while something else shows. Answered by `sign-in`s.
   */
  | { type: "sign-in"; ask: SignInAsked | null }
  /**
   * The Settings screen shows, in the place of the rest, or no longer does (`null`). `server`: the person
   * asked for what is known of the connection to this one.
   */
  | { type: "settings"; settings: AppSettings | null; server?: string }
  /** How the server of the page's design is (#109): sent to the page of each when it changes. */
  | { type: "connection"; connection: PlaceConnection }
  /**
   * Who signed in, to the project Home lists, and whether they may change it. `null`: Home lists the
   * designs of this machine, where nobody does.
   */
  | { type: "account"; account: SignedInAs | null }
  /** What Home lists, and the servers it may list the designs of: sent when any of it changes. */
  | { type: "places"; report: PlacesReport }
  /** Of the other places, while Home searches, and of the one it lists while its server is away (#108). */
  | { type: "place-lists"; lists: PlaceList[] }
  /** Answers the `server-code` of the same `ask`. */
  | { type: "server-code"; ask: number; answer: CodeAnswer }
  /** Answers a `place-copy`: whether the text is in the clipboard. */
  | { type: "place-copied"; what: PlaceText; ok: boolean };

export type SignedInAs = { name: string; project: string; writes: boolean };

export type SignInAsked = {
  /** Names the place that asks: what is typed for one goes to no other. */
  id: number;
  /** Its server: `https://design.example.com`. */
  origin: string;
  /** The same, as a person knows it. */
  place: string;
  message: string | null;
  /** The token given last is being looked at. */
  busy: boolean;
  /** What became of the access they had, and the name of the project they had it to, once known. */
  why?: AccessLost;
  project?: string;
};

/** Renderer → main process. */
export type RendererMessage =
  /** The renderer is up and listening (on first load and after a reload). */
  | { type: "ready" }
  /**
   * The human asks for an image from their files (the properties panel's Replace, Place Image…): the main
   * process shows the dialog, adds the file to the library and answers with `image-chosen`.
   */
  | { type: "choose-image"; id: number }
  /**
   * The human dropped or pasted an image on the canvas (#171): its bytes, at most `MAX_IMAGE_BYTES`, for
   * the main process to check and add to the library, answered with `image-chosen`. Never a path:
   * the page asks for no file to be read.
   */
  | { type: "add-image"; id: number; bytes: Uint8Array }
  /**
   * The outside images (`http(s)`, `data:`) of HTML the human pasted (#171): added to the library
   * as those of an agent's HTML, within the same limits, answered with `images-resolved`.
   */
  | { type: "resolve-images"; id: number; sources: string[] }
  /**
   * The page put layers on the clipboard (#118). `reads`: it reads their images, and the copy `copy` is
   * whole once `layers-copied` says so, wherever the person is by then.
   */
  | { type: "layers-copying"; copy: string; reads: boolean }
  /**
   * The whole copy, for the main process to put on the clipboard: its HTML and its text. Answered by
   * `layers-written`.
   */
  | { type: "layers-copied"; copy: string; html: string; text: string }
  /** The human pasted a copy that was not whole yet: it is waited for. Answered by `layers-whole`. */
  | { type: "layers-wait"; id: number; copy: string }
  /**
   * The human exports nodes of the design to files (#5): the main process asks where with the
   * system's dialog, has them written and answers with `exported`.
   */
  | { type: "export-nodes"; id: number; request: ExportRequest }
  /** The installed fonts, as Local Font Access lists them, sent once the renderer has them. */
  | { type: "installed-fonts"; result: InstalledFonts }
  /**
   * The families the open document means (the first named family of each `font-family`, in a
   * style, a part of a text or a token, every mode) that may be Google Fonts families (letters,
   * digits and spaces: `isGoogleFamilyName`), each once: all of them when a document loads, then
   * those a change brings. The main process downloads in the background those it lacks
   * (#70, #136).
   */
  | { type: "fonts-used"; families: string[] }
  /** The font picker needs its list (#169): answered by one `font-families`. */
  | { type: "font-families-read" }
  /**
   * The human picked Google Fonts family `family`, which the cache lacks: downloaded now, whatever
   * became of its last background download, and answered by `font-added`.
   */
  | { type: "font-add"; id: number; family: string }
  /** Opens a socket to the server the app reaches, at `SYNC_SOCKET_PATH`. `link` names it. */
  | { type: "link-open"; link: number }
  | { type: "link-text"; link: number; text: string }
  | { type: "link-close"; link: number }
  /**
   * Answers `settle`. `lost`: why something is only in this page, and would go with it (a text a
   * field refused, a change the server did not take or did not answer), or `null`. `last` names the
   * last change that only the page has: another name once the person made one more.
   */
  | { type: "settled"; id: number; lost: string | null; last: string | null }
  /** What its tab shows: where its file is now, changes not on the disk, and who works in it. */
  | { type: "document-state"; path: string; unsaved: boolean; agents: string[] }
  /** The human ran a main process action from the command palette. */
  | { type: "run-action"; action: MainActionId }
  /**
   * The human pressed the top bar's command palette: it opens in the page below the bar, a
   * document's, which only the main process reaches.
   */
  | { type: "open-palette" }
  /** The human leaves the Settings screen for what the window showed before. */
  | { type: "settings-close" }
  /** The human swiped on Home or Settings (#111): the main process knows whether the system wants it. */
  | { type: "swipe"; to: "back" | "forward" }
  /** The human picked how the app looks. */
  | { type: "appearance"; appearance: Appearance }
  /**
   * The actions that may run now, as the renderer sees them (a document open, a selection, no text
   * edited), sent when that changes: the menu enables its items from it.
   */
  | { type: "availability"; available: RunnableActionId[] }
  /** The Library screen is shown: the main process answers with a `library` report. */
  | { type: "library-read" }
  /**
   * The human confirmed "Delete unused" for these images, and to forget these vanished files. The
   * main process deletes only those still unused then, and forgets only those still vanished:
   * what was confirmed never grows.
   */
  | { type: "library-delete"; hashes: string[]; forget: string[] }
  /** The human confirmed "Empty all" for these images: those still in the library are deleted. */
  | { type: "library-empty"; hashes: string[] }
  /** The Home screen is shown: the main process answers with a `projects` report (#166). */
  | { type: "projects-read" }
  /** Open this design (or bundle) from Home: a card, or a file dropped on it. */
  | { type: "projects-open"; path: string }
  /** Rename the file at `path` to `name` (its extension left out), refused when taken. */
  | { type: "projects-rename"; path: string; name: string }
  /** Copy the file at `path` next to it, under a name not taken. */
  | { type: "projects-duplicate"; path: string }
  /** Show the file at `path` in the system's file manager. */
  | { type: "projects-reveal"; path: string }
  /** The human confirmed moving these files to the Trash. */
  | { type: "projects-trash"; paths: string[] }
  /** Remove these missing files from the list: nothing is touched on disk. */
  | { type: "projects-forget"; paths: string[] }
  /** Pick another projects folder, with the system's folder dialog. */
  | { type: "projects-folder" }
  /** The human picked a tab: show it, or Home with `null` (#167). */
  | { type: "tab-activate"; id: number | null }
  /** The human closed a tab: its document is flushed first. */
  | { type: "tab-close"; id: number }
  /** The human dragged a tab: it goes to `index` among the documents' tabs. */
  | { type: "tab-move"; id: number; index: number }
  /**
   * The human double-clicked a tab's name: the main process gives the bar the keys, then answers
   * `tab-name` (#168).
   */
  | { type: "tab-edit"; id: number }
  /** The field over a tab's name closed: rename its file to `name`, or not with `null`. */
  | { type: "tab-rename"; id: number; name: string | null }
  /**
   * Copy the snippet that connects `client` (#172): the main process writes it from the server's
   * address, so no text of the page's reaches the clipboard. Answered by one `snippet-copied`.
   */
  | { type: "copy-snippet"; client: AgentClient; form: SetupText }
  /**
   * Ends the connection of a client that is followed (#32): the read of call `read` is that of the
   * agent it is about, as the person says, or with `null`, it is followed no more.
   */
  | { type: "agent-setup"; agent: string | null }
  /** The human picked the client whose snippets show: the next report has it. */
  | { type: "agents-client"; client: AgentClient }
  /** What the page shows of an MCP server, `null` once it shows none: answered by `mcp`, then kept told. */
  | { type: "mcp-watch"; of: McpWatch | null }
  /** The human goes to Home for the design that the agent being connected is to read. */
  | { type: "choose-design" }
  /**
   * What the person typed to sign in, for the `SignInAsked` of this `id`: a one-time code, the link it is
   * in, or a token. It goes no further than the main process and the server.
   */
  | { type: "sign-in"; id: number; token: string }
  /** Close all that is open of this server, and forget the token. */
  | { type: "sign-out"; origin: string }
  /** Home lists a project of a server elsewhere, or this machine with `null`: no tab closes. */
  | { type: "place-open"; place: RemotePlace | null }
  /** Home searches in every place, or no longer: the main process asks them, and says what they have. */
  | { type: "places-search"; on: boolean }
  /** Opens a design of a place Home does not list, which it still does not. */
  | { type: "place-design"; place: RemotePlace | null; path: string }
  /** What the person calls an environment, and whether it is pinned; `null`: this machine. */
  | ({ type: "environment-mark"; origin: string | null } & EnvironmentMark)
  /** Copy a text of Settings: the main process writes it. Answered by `place-copied`. */
  | { type: "place-copy"; what: PlaceText }
  /** Open the guide to a server of one's own in the system's browser. */
  | { type: "server-guide" }
  /** Look at the server now: the person does not wait for the next look. Ends a `server-pause`. */
  | { type: "server-look"; origin: string }
  /** Ask the server nothing more by itself, until the person says so: what is open of it stays. */
  | { type: "server-pause"; origin: string }
  /** The same as `server-look`, for the server of the page's own design. */
  | { type: "reconnect" }
  /** Show in Settings what is known of the connection to the server of the page's design. */
  | { type: "connection-details" }
  /** The machine has a network again, or another one. */
  | { type: "online" }
  /** Forget the server, and all that is kept for it. */
  | { type: "server-remove"; origin: string }
  /**
   * What a one-time code is for, or with `use`, sign in with it and keep the server. It goes no
   * further than the main process and that server, and never comes back: `ask` says which one a
   * `server-code` answers.
   */
  | ({ type: "server-code"; ask: number; use: boolean } & GivenCode);

const isCopyId = (value: unknown): value is string =>
  typeof value === "string" && COPY_ID.test(value);
/** What it holds is checked by who pastes it, as all that comes from a clipboard. */
const isCopy = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 2 * MAX_COPIED_LENGTH;

/** The longest token taken: longer than any there is. */
export const MAX_TOKEN_LENGTH = 1024;

function readSignInAsked(value: unknown): SignInAsked | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  const { why, project, ...rest } = fields;
  if (exactKeys(rest, ["id", "origin", "place", "message", "busy"]) !== undefined) {
    return undefined;
  }
  const { id, origin, place, message, busy } = rest;
  if (why !== undefined && why !== "ended" && why !== "removed") return undefined;
  if (project !== undefined && typeof project !== "string") return undefined;
  if (!isId(id) || !isServerOrigin(origin)) return undefined;
  if (typeof place !== "string" || !isTextOrNull(message) || typeof busy !== "boolean") {
    return undefined;
  }
  return {
    id,
    origin,
    place,
    message,
    busy,
    ...(why === undefined ? {} : { why }),
    ...(project === undefined ? {} : { project }),
  };
}

function readSignedInAs(value: unknown): SignedInAs | undefined {
  if (!isFields(value) || exactKeys(value, ["name", "project", "writes"]) !== undefined) {
    return undefined;
  }
  const { name, project, writes } = value;
  return typeof name === "string" && typeof project === "string" && typeof writes === "boolean"
    ? { name, project, writes }
    : undefined;
}

/** The narrow object the preload exposes to the renderer as `window.opendesign`. */
export type BridgeApi = {
  send(message: RendererMessage): void;
  /** `listener` receives every message from the main process, unvalidated. */
  onMessage(listener: (message: unknown) => void): void;
  /**
   * The path on disk of a `File` dropped on the window (Electron's `webUtils.getPathForFile`), or
   * `""` when it has none. A file dropped on Home is opened by its path (#166).
   */
  pathForFile?(file: unknown): string;
};

/** Validates a message from the main process. Never throws. */
export function parseMainMessage(value: unknown): ParseResult<MainMessage> {
  const message = readMessage(value);
  if (!message.ok) return message;
  const fields = message.value;
  switch (fields.type) {
    case "mcp": {
      const shape = exactKeys(fields, ["type", "report"]);
      if (shape !== undefined) return shape;
      const report = readMcpReport(fields.report);
      if (report === undefined) return invalid("mcp: `report` is not a report.");
      return valid({ type: "mcp", report });
    }
    case "connect-agent": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "connect-agent" });
    }
    case "snippet-copied": {
      const shape = exactKeys(fields, ["type", "client", "form", "ok"]);
      if (shape !== undefined) return shape;
      const { client, form, ok } = fields;
      if (!isAgentClient(client) || !isSetupText(form) || typeof ok !== "boolean") {
        return invalid("snippet-copied: not a client, a form and a boolean.");
      }
      return valid({ type: "snippet-copied", client, form, ok });
    }
    case "sign-in": {
      const shape = exactKeys(fields, ["type", "ask"]);
      if (shape !== undefined) return shape;
      const ask = fields.ask === null ? null : readSignInAsked(fields.ask);
      if (ask === undefined) return invalid("sign-in: `ask` is not what is asked, nor null.");
      return valid({ type: "sign-in", ask });
    }
    case "settings": {
      const { server, ...rest } = fields;
      const shape = exactKeys(rest, ["type", "settings"]);
      if (shape !== undefined) return shape;
      const settings = fields.settings === null ? null : readAppSettings(fields.settings);
      if (settings === undefined) return invalid("settings: `settings` is not settings, nor null.");
      if (server === undefined) return valid({ type: "settings", settings });
      if (!isServerOrigin(server)) return invalid("settings: `server` is not a server.");
      return valid({ type: "settings", settings, server });
    }
    case "connection": {
      const shape = exactKeys(fields, ["type", "connection"]);
      if (shape !== undefined) return shape;
      const connection = readPlaceConnection(fields.connection);
      if (connection === undefined) return invalid("connection: not how a server is.");
      return valid({ type: "connection", connection });
    }
    case "account": {
      const shape = exactKeys(fields, ["type", "account"]);
      if (shape !== undefined) return shape;
      const account = fields.account === null ? null : readSignedInAs(fields.account);
      if (account === undefined) {
        return invalid("account: not a name, a project and whether it may be changed, nor null.");
      }
      return valid({ type: "account", account });
    }
    case "places": {
      const shape = exactKeys(fields, ["type", "report"]);
      if (shape !== undefined) return shape;
      const report = readPlacesReport(fields.report);
      if (report === undefined) return invalid("places: `report` is not a report of places.");
      return valid({ type: "places", report });
    }
    case "place-lists": {
      const shape = exactKeys(fields, ["type", "lists"]);
      if (shape !== undefined) return shape;
      const lists = readPlaceLists(fields.lists);
      if (lists === undefined) return invalid("place-lists: `lists` are not lists of places.");
      return valid({ type: "place-lists", lists });
    }
    case "server-code": {
      const shape = exactKeys(fields, ["type", "ask", "answer"]);
      if (shape !== undefined) return shape;
      const { ask } = fields;
      const answer = readCodeAnswer(fields.answer);
      if (!isId(ask) || answer === undefined) {
        return invalid("server-code: not what came of a code.");
      }
      return valid({ type: "server-code", ask, answer });
    }
    case "place-copied": {
      const shape = exactKeys(fields, ["type", "what", "ok"]);
      if (shape !== undefined) return shape;
      const what = readPlaceText(fields.what);
      if (what === undefined || typeof fields.ok !== "boolean") {
        return invalid("place-copied: not a text to copy and a boolean.");
      }
      return valid({ type: "place-copied", what, ok: fields.ok });
    }
    case "tabs": {
      const shape = exactKeys(fields, ["type", "report"]);
      if (shape !== undefined) return shape;
      const report = readTabsReport(fields.report);
      if (report === undefined) return invalid("tabs: `report` is not a tabs report.");
      return valid({ type: "tabs", report });
    }
    case "tab-name": {
      const shape = exactKeys(fields, ["type", "id"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("tab-name: `id` must be a positive integer.");
      return valid({ type: "tab-name", id: fields.id });
    }
    case "document": {
      const shape = exactKeys(fields, ["type", "path"]);
      if (shape !== undefined) return shape;
      if (typeof fields.path !== "string" || fields.path === "") {
        return invalid("document: `path` must be a path.");
      }
      return valid({ type: "document", path: fields.path });
    }
    case "link-opened":
    case "link-closed":
    case "link-text":
      return readLink(fields, fields.type);
    case "settle": {
      const shape = exactKeys(fields, ["type", "id"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("settle: `id` must be a positive integer.");
      return valid({ type: "settle", id: fields.id });
    }
    case "history": {
      const shape = exactKeys(fields, ["type", "kind"]);
      if (shape !== undefined) return shape;
      const { kind } = fields;
      if (kind !== "undo" && kind !== "redo") return invalid("history: neither undo nor redo.");
      return valid({ type: "history", kind });
    }
    case "in-front": {
      const shape = exactKeys(fields, ["type", "is"]);
      if (shape !== undefined) return shape;
      if (typeof fields.is !== "boolean") return invalid("in-front: neither true nor false.");
      return valid({ type: "in-front", is: fields.is });
    }
    case "background":
    case "release": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: fields.type });
    }
    case "status-gone": {
      const shape = exactKeys(fields, ["type", "message"]);
      if (shape !== undefined) return shape;
      if (fields.message !== null && typeof fields.message !== "string")
        return invalid("status-gone: `message` must be a string or null.");
      return valid({ type: "status-gone", message: fields.message });
    }
    case "status": {
      const shape = exactKeys(fields, ["type", "message"]);
      if (shape !== undefined) return shape;
      if (typeof fields.message !== "string") return invalid("status: `message` must be a string.");
      return valid({ type: "status", message: fields.message });
    }
    case "notice": {
      const shape = exactKeys(fields, ["type", "message"]);
      if (shape !== undefined) return shape;
      if (typeof fields.message !== "string" && fields.message !== null) {
        return invalid("notice: `message` must be a string or null.");
      }
      return valid({ type: "notice", message: fields.message });
    }
    case "menu": {
      const shape = exactKeys(fields, ["type", "action"]);
      if (shape !== undefined) return shape;
      const action = readRendererAction(fields.action);
      if (action === undefined) return invalid(`menu: unknown action ${describe(fields.action)}.`);
      return valid({ type: "menu", action });
    }
    case "unavailable": {
      const shape = exactKeys(fields, ["type", "actions"]);
      if (shape !== undefined) return shape;
      const actions = readList(fields.actions, MAIN_ACTIONS.length, readMainAction);
      if (actions === undefined) return invalid("unavailable: `actions` is not a list of actions.");
      return valid({ type: "unavailable", actions });
    }
    case "layers-whole": {
      const shape = exactKeys(fields, ["type", "id", "html"]);
      if (shape !== undefined) return shape;
      const { id, html } = fields;
      if (!isId(id) || (html !== null && !isCopy(html))) {
        return invalid("layers-whole: not an ID and the HTML of a copy.");
      }
      return valid({ type: "layers-whole", id, html });
    }
    case "layers-written": {
      const shape = exactKeys(fields, ["type", "copy", "outcome"]);
      if (shape !== undefined) return shape;
      const { copy } = fields;
      const outcome = COPY_OUTCOMES.find((one) => one === fields.outcome);
      if (!isCopyId(copy) || outcome === undefined) {
        return invalid("layers-written: not a copy's ID and what became of it.");
      }
      return valid({ type: "layers-written", copy, outcome });
    }
    case "image-chosen": {
      const shape = exactKeys(fields, ["type", "id", "result"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("image-chosen: `id` must be a positive integer.");
      const result = readChosenImage(fields.result);
      if (result === undefined) return invalid("image-chosen: `result` is not a chosen image.");
      return valid({ type: "image-chosen", id: fields.id, result });
    }
    case "images-resolved": {
      const shape = exactKeys(fields, ["type", "id", "results"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("images-resolved: `id` must be a positive integer.");
      const results = readList(fields.results, MAX_RESOLVED_IMAGES, readResolvedImage);
      if (results === undefined) {
        return invalid("images-resolved: `results` is not a list of resolved images.");
      }
      return valid({ type: "images-resolved", id: fields.id, results });
    }
    case "export-ask": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "export-ask" });
    }
    case "exported": {
      const shape = exactKeys(fields, ["type", "id", "outcome"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("exported: `id` must be a positive integer.");
      const outcome = readExportOutcome(fields.outcome);
      if (outcome === undefined) return invalid("exported: `outcome` is not an outcome.");
      return valid({ type: "exported", id: fields.id, outcome });
    }
    case "fonts": {
      const shape = exactKeys(fields, ["type", "faces"]);
      if (shape !== undefined) return shape;
      const faces = readList(fields.faces, MAX_CACHED_FACES, readCachedFace);
      if (faces === undefined) return invalid("fonts: `faces` is not a list of cached faces.");
      return valid({ type: "fonts", faces });
    }
    case "font-families": {
      const shape = exactKeys(fields, ["type", "families"]);
      if (shape !== undefined) return shape;
      const families = readFontFamilies(fields.families);
      if (families === undefined) return invalid("font-families: `families` is not a font list.");
      return valid({ type: "font-families", families });
    }
    case "font-added": {
      const shape = exactKeys(fields, ["type", "id", "result"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("font-added: `id` must be a positive integer.");
      const result = readFontAdded(fields.result);
      if (result === undefined) return invalid("font-added: `result` is not an outcome.");
      return valid({ type: "font-added", id: fields.id, result });
    }
    case "library": {
      const shape = exactKeys(fields, ["type", "report", "message"]);
      if (shape !== undefined) return shape;
      const report = readLibraryReport(fields.report);
      if (report === undefined) return invalid("library: `report` is not a library report.");
      if (typeof fields.message !== "string" && fields.message !== null) {
        return invalid("library: `message` must be a string or null.");
      }
      return valid({ type: "library", report, message: fields.message });
    }
    case "projects": {
      const shape = exactKeys(fields, ["type", "report", "message"]);
      if (shape !== undefined) return shape;
      const report = readProjectsReport(fields.report);
      if (report === undefined) return invalid("projects: `report` is not a projects report.");
      if (typeof fields.message !== "string" && fields.message !== null) {
        return invalid("projects: `message` must be a string or null.");
      }
      return valid({ type: "projects", report, message: fields.message });
    }
    default:
      return invalid(`Unknown message type ${describe(fields.type)}.`);
  }
}

/** Validates a message from the renderer. Never throws. `reply` results are checked per request. */
export function parseRendererMessage(value: unknown): ParseResult<RendererMessage> {
  const message = readMessage(value);
  if (!message.ok) return message;
  const fields = message.value;
  switch (fields.type) {
    case "ready":
    case "reconnect":
    case "connection-details":
    case "online":
    case "choose-design":
    case "settings-close": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: fields.type });
    }
    case "swipe": {
      const shape = exactKeys(fields, ["type", "to"]);
      if (shape !== undefined) return shape;
      const { to } = fields;
      if (to !== "back" && to !== "forward") return invalid("swipe: `to` must be back or forward.");
      return valid({ type: "swipe", to });
    }
    case "choose-image": {
      const shape = exactKeys(fields, ["type", "id"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("choose-image: `id` must be a positive integer.");
      return valid({ type: "choose-image", id: fields.id });
    }
    case "add-image": {
      const shape = exactKeys(fields, ["type", "id", "bytes"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("add-image: `id` must be a positive integer.");
      const { bytes } = fields;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_IMAGE_BYTES) {
        return invalid("add-image: `bytes` is not the bytes of an image, or too many.");
      }
      return valid({ type: "add-image", id: fields.id, bytes });
    }
    case "resolve-images": {
      const shape = exactKeys(fields, ["type", "id", "sources"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("resolve-images: `id` must be a positive integer.");
      const sources = readList(fields.sources, MAX_RESOLVED_IMAGES, (source) =>
        typeof source === "string" ? source : undefined,
      );
      if (sources === undefined) {
        return invalid("resolve-images: `sources` is not a list of sources.");
      }
      return valid({ type: "resolve-images", id: fields.id, sources });
    }
    case "layers-copying": {
      const shape = exactKeys(fields, ["type", "copy", "reads"]);
      if (shape !== undefined) return shape;
      const { copy, reads } = fields;
      if (!isCopyId(copy) || typeof reads !== "boolean") {
        return invalid("layers-copying: not a copy's ID and whether its images are read.");
      }
      return valid({ type: "layers-copying", copy, reads });
    }
    case "layers-copied": {
      const shape = exactKeys(fields, ["type", "copy", "html", "text"]);
      if (shape !== undefined) return shape;
      const { copy, html, text } = fields;
      if (!isCopyId(copy) || !isCopy(html) || !isCopy(text)) {
        return invalid("layers-copied: not a copy's ID, its HTML and its text.");
      }
      return valid({ type: "layers-copied", copy, html, text });
    }
    case "layers-wait": {
      const shape = exactKeys(fields, ["type", "id", "copy"]);
      if (shape !== undefined) return shape;
      const { id, copy } = fields;
      if (!isId(id) || !isCopyId(copy)) return invalid("layers-wait: not an ID and a copy's ID.");
      return valid({ type: "layers-wait", id, copy });
    }
    case "export-nodes": {
      const shape = exactKeys(fields, ["type", "id", "request"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("export-nodes: `id` must be a positive integer.");
      const request = readExportRequest(fields.request);
      if (request === undefined) return invalid("export-nodes: `request` is not an export.");
      return valid({ type: "export-nodes", id: fields.id, request });
    }
    case "installed-fonts": {
      const shape = exactKeys(fields, ["type", "result"]);
      if (shape !== undefined) return shape;
      const result = readInstalledFonts(fields.result);
      if (result === undefined) return invalid("installed-fonts: `result` is not a font list.");
      return valid({ type: "installed-fonts", result });
    }
    case "fonts-used": {
      const shape = exactKeys(fields, ["type", "families"]);
      if (shape !== undefined) return shape;
      const families = readList(fields.families, MAX_USED_FAMILIES, (family) =>
        isGoogleFamilyName(family) ? family : undefined,
      );
      if (families === undefined) {
        return invalid("fonts-used: `families` is not a list of Google Fonts family names.");
      }
      return valid({ type: "fonts-used", families });
    }
    case "font-families-read": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "font-families-read" });
    }
    case "font-add": {
      const shape = exactKeys(fields, ["type", "id", "family"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("font-add: `id` must be a positive integer.");
      if (!isGoogleFamilyName(fields.family)) {
        return invalid("font-add: `family` is not a Google Fonts family name.");
      }
      return valid({ type: "font-add", id: fields.id, family: fields.family });
    }
    case "link-open":
    case "link-close":
    case "link-text":
      return readLink(fields, fields.type);
    case "settled": {
      const shape = exactKeys(fields, ["type", "id", "lost", "last"]);
      if (shape !== undefined) return shape;
      const { id, lost, last } = fields;
      if (!isId(id) || !isTextOrNull(lost) || !isTextOrNull(last)) {
        return invalid("settled: not a positive integer, what is lost and its last change.");
      }
      return valid({ type: "settled", id, lost, last });
    }
    case "document-state": {
      const shape = exactKeys(fields, ["type", "path", "unsaved", "agents"]);
      if (shape !== undefined) return shape;
      const { path, unsaved } = fields;
      const agents = readAgentNames(fields.agents);
      if (typeof path !== "string" || path === "") {
        return invalid("document-state: `path` is not a path.");
      }
      if (typeof unsaved !== "boolean" || agents === undefined) {
        return invalid("document-state: not a boolean and a list of agents.");
      }
      return valid({ type: "document-state", path, unsaved, agents });
    }
    case "run-action": {
      const shape = exactKeys(fields, ["type", "action"]);
      if (shape !== undefined) return shape;
      const action = readMainAction(fields.action);
      if (action === undefined) {
        return invalid(`run-action: unknown action ${describe(fields.action)}.`);
      }
      return valid({ type: "run-action", action });
    }
    case "open-palette": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "open-palette" });
    }
    case "appearance": {
      const shape = exactKeys(fields, ["type", "appearance"]);
      if (shape !== undefined) return shape;
      const appearance = readAppearance(fields.appearance);
      if (appearance === undefined) return invalid("appearance: not system, light or dark.");
      return valid({ type: "appearance", appearance });
    }
    case "availability": {
      const shape = exactKeys(fields, ["type", "available"]);
      if (shape !== undefined) return shape;
      const available = readList(
        fields.available,
        MAIN_ACTIONS.length + RENDERER_ACTIONS.length,
        (id): RunnableActionId | undefined => readMainAction(id) ?? readRendererAction(id),
      );
      if (available === undefined) {
        return invalid("availability: `available` is not a list of actions.");
      }
      return valid({ type: "availability", available });
    }
    case "library-read": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "library-read" });
    }
    case "library-delete": {
      const shape = exactKeys(fields, ["type", "hashes", "forget"]);
      if (shape !== undefined) return shape;
      const hashes = readCheckedList(fields.hashes, MAX_LIBRARY_IMAGES, isLibraryHash);
      if (hashes === undefined) return invalid("library-delete: `hashes` is not a list of hashes.");
      const forget = readCheckedList(fields.forget, MAX_LIBRARY_FILES, isLibraryPath);
      if (forget === undefined) return invalid("library-delete: `forget` is not a list of paths.");
      return valid({ type: "library-delete", hashes, forget });
    }
    case "library-empty": {
      const shape = exactKeys(fields, ["type", "hashes"]);
      if (shape !== undefined) return shape;
      const hashes = readCheckedList(fields.hashes, MAX_LIBRARY_IMAGES, isLibraryHash);
      if (hashes === undefined) return invalid("library-empty: `hashes` is not a list of hashes.");
      return valid({ type: "library-empty", hashes });
    }
    case "projects-read":
    case "projects-folder": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: fields.type });
    }
    case "projects-open":
    case "projects-duplicate":
    case "projects-reveal": {
      const shape = exactKeys(fields, ["type", "path"]);
      if (shape !== undefined) return shape;
      if (!isProjectPath(fields.path)) return invalid(`${fields.type}: \`path\` is not a path.`);
      return valid({ type: fields.type, path: fields.path });
    }
    case "projects-rename": {
      const shape = exactKeys(fields, ["type", "path", "name"]);
      if (shape !== undefined) return shape;
      if (!isProjectPath(fields.path)) return invalid("projects-rename: `path` is not a path.");
      if (typeof fields.name !== "string" || fields.name.length > MAX_LIBRARY_PATH_LENGTH) {
        return invalid("projects-rename: `name` must be a string.");
      }
      return valid({ type: "projects-rename", path: fields.path, name: fields.name });
    }
    case "projects-trash":
    case "projects-forget": {
      const shape = exactKeys(fields, ["type", "paths"]);
      if (shape !== undefined) return shape;
      const paths = readCheckedList(fields.paths, MAX_PROJECTS, isProjectPath);
      if (paths === undefined) return invalid(`${fields.type}: \`paths\` is not a list of paths.`);
      return valid({ type: fields.type, paths });
    }
    case "tab-activate": {
      const shape = exactKeys(fields, ["type", "id"]);
      if (shape !== undefined) return shape;
      if (fields.id !== null && !isId(fields.id)) {
        return invalid("tab-activate: `id` must be a positive integer or null.");
      }
      return valid({ type: "tab-activate", id: fields.id });
    }
    case "tab-edit":
    case "tab-close": {
      const shape = exactKeys(fields, ["type", "id"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid(`${fields.type}: \`id\` must be a positive integer.`);
      return valid({ type: fields.type, id: fields.id });
    }
    case "tab-rename": {
      const shape = exactKeys(fields, ["type", "id", "name"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("tab-rename: `id` must be a positive integer.");
      const { name } = fields;
      if (name !== null && (typeof name !== "string" || name.length > MAX_LIBRARY_PATH_LENGTH)) {
        return invalid("tab-rename: `name` must be a string or null.");
      }
      return valid({ type: "tab-rename", id: fields.id, name });
    }
    case "tab-move": {
      const shape = exactKeys(fields, ["type", "id", "index"]);
      if (shape !== undefined) return shape;
      if (!isId(fields.id)) return invalid("tab-move: `id` must be a positive integer.");
      if (!isNonNegativeInteger(fields.index) || fields.index >= MAX_TABS) {
        return invalid(`tab-move: \`index\` must be an integer from 0 to ${MAX_TABS - 1}.`);
      }
      return valid({ type: "tab-move", id: fields.id, index: fields.index });
    }
    case "agent-setup": {
      const shape = exactKeys(fields, ["type", "agent"]);
      if (shape !== undefined) return shape;
      const { agent } = fields;
      if (agent !== null && !isAgentName(agent)) return invalid("agent-setup: not an agent.");
      return valid({ type: "agent-setup", agent });
    }
    case "mcp-watch": {
      const shape = exactKeys(fields, ["type", "of"]);
      if (shape !== undefined) return shape;
      const of = fields.of === null ? null : readMcpWatch(fields.of);
      if (of === undefined) return invalid("mcp-watch: `of` is not a server, nor null.");
      return valid({ type: "mcp-watch", of });
    }
    case "agents-client": {
      const shape = exactKeys(fields, ["type", "client"]);
      if (shape !== undefined) return shape;
      const { client } = fields;
      if (!isAgentClient(client)) return invalid("agents-client: not a client.");
      return valid({ type: "agents-client", client });
    }
    case "sign-in": {
      const shape = exactKeys(fields, ["type", "id", "token"]);
      if (shape !== undefined) return shape;
      const { id, token } = fields;
      if (!isId(id)) return invalid("sign-in: `id` must be a positive integer.");
      if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
        return invalid("sign-in: `token` is not a token.");
      }
      return valid({ type: "sign-in", id, token });
    }
    case "place-open": {
      const shape = exactKeys(fields, ["type", "place"]);
      if (shape !== undefined) return shape;
      const place = fields.place === null ? null : readRemotePlace(fields.place);
      if (place === undefined) return invalid("place-open: `place` is not a place, nor null.");
      return valid({ type: "place-open", place });
    }
    case "places-search": {
      const shape = exactKeys(fields, ["type", "on"]);
      if (shape !== undefined) return shape;
      if (typeof fields.on !== "boolean") return invalid("places-search: `on` must be a boolean.");
      return valid({ type: "places-search", on: fields.on });
    }
    case "place-design": {
      const shape = exactKeys(fields, ["type", "place", "path"]);
      if (shape !== undefined) return shape;
      const place = fields.place === null ? null : readRemotePlace(fields.place);
      if (place === undefined) return invalid("place-design: `place` is not a place, nor null.");
      if (!isProjectPath(fields.path)) return invalid("place-design: `path` is not a path.");
      return valid({ type: "place-design", place, path: fields.path });
    }
    case "environment-mark": {
      const shape = exactKeys(fields, ["type", "origin", "label", "pinned"]);
      if (shape !== undefined) return shape;
      const { origin, pinned } = fields;
      const label = readLabel(fields.label);
      if (origin !== null && !isServerOrigin(origin)) {
        return invalid("environment-mark: `origin` is not a server, nor null.");
      }
      if (label === undefined) return invalid("environment-mark: `label` cannot be a name.");
      if (typeof pinned !== "boolean") {
        return invalid("environment-mark: `pinned` must be a boolean.");
      }
      return valid({ type: "environment-mark", origin, label, pinned });
    }
    case "place-copy": {
      const shape = exactKeys(fields, ["type", "what"]);
      if (shape !== undefined) return shape;
      const what = readPlaceText(fields.what);
      if (what === undefined) return invalid("place-copy: `what` is not a text to copy.");
      return valid({ type: "place-copy", what });
    }
    case "server-guide": {
      const shape = exactKeys(fields, ["type"]);
      return shape ?? valid({ type: "server-guide" });
    }
    case "sign-out":
    case "server-look":
    case "server-pause":
    case "server-remove": {
      const shape = exactKeys(fields, ["type", "origin"]);
      if (shape !== undefined) return shape;
      if (!isServerOrigin(fields.origin)) return invalid(`${fields.type}: not a server.`);
      return valid({ type: fields.type, origin: fields.origin });
    }
    case "server-code": {
      const shape = exactKeys(fields, ["type", "ask", "use", "origin", "code"]);
      if (shape !== undefined) return shape;
      const { ask, use } = fields;
      const given = readGivenCode(fields);
      if (!isId(ask) || typeof use !== "boolean" || given === undefined) {
        return invalid("server-code: not a code for a server.");
      }
      return valid({ type: "server-code", ask, use, ...given });
    }
    case "copy-snippet": {
      const shape = exactKeys(fields, ["type", "client", "form"]);
      if (shape !== undefined) return shape;
      const { client, form } = fields;
      if (!isAgentClient(client) || !isSetupText(form)) {
        return invalid("copy-snippet: not a client and a form.");
      }
      return valid({ type: "copy-snippet", client, form });
    }
    default:
      return invalid(`Unknown message type ${describe(fields.type)}.`);
  }
}

/** The most faces one `fonts` message carries: far more than a cache of families asked by name. */
export const MAX_CACHED_FACES = 20_000;
/** The most installed faces one `installed-fonts` message carries. */
export const MAX_INSTALLED_FACES = 50_000;
/** The most families one `fonts-used` message carries: past it, the rest are not downloaded. */
export const MAX_USED_FAMILIES = 1000;
/** The most families one list of a `font-families` message carries: as many as installed faces. */
export const MAX_LISTED_FAMILIES = MAX_INSTALLED_FACES;
/** The most faces of one family there: a weight and a style each, so at most two per weight. */
export const MAX_FAMILY_FACES = 2 * MAX_FONT_WEIGHT;
/** The longest family or style name of an installed face. */
export const MAX_FONT_NAME_LENGTH = 256;

function readCachedFace(value: unknown): CachedFontFace | undefined {
  if (!isFields(value) || exactKeys(value, ["family", "weight", "style", "src"]) !== undefined) {
    return undefined;
  }
  const { family, weight, style, src } = value;
  if (!isGoogleFamilyName(family) || typeof src !== "string" || !FONT_FACE_URL.test(src)) {
    return undefined;
  }
  const face = readFaceStyle({ weight, style });
  return face === undefined ? undefined : { family, ...face, src };
}

function readFaceStyle(value: unknown): FontFaceStyle | undefined {
  if (!isFields(value) || exactKeys(value, ["weight", "style"]) !== undefined) return undefined;
  const { weight, style } = value;
  if (!Number.isSafeInteger(weight) || (weight as number) < MIN_FONT_WEIGHT) return undefined;
  if ((weight as number) > MAX_FONT_WEIGHT) return undefined;
  if (style !== "normal" && style !== "italic") return undefined;
  return { weight: weight as number, style };
}

/** A family of the font picker's list, its name checked by `isName`. */
function readFamilyFaces(
  value: unknown,
  isName: (name: unknown) => name is string,
): FontFamilyFaces | undefined {
  if (!isFields(value) || exactKeys(value, ["family", "faces"]) !== undefined) return undefined;
  const faces = readList(value.faces, MAX_FAMILY_FACES, readFaceStyle);
  return isName(value.family) && faces !== undefined ? { family: value.family, faces } : undefined;
}

function readFontFamilies(value: unknown): FontFamilies | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["installed", "installedError", "google"]) !== undefined) return undefined;
  const { installedError } = value;
  const installed = readList(value.installed, MAX_LISTED_FAMILIES, (one) =>
    readFamilyFaces(one, isFontName),
  );
  const google = readList(value.google, MAX_LISTED_FAMILIES, (one) =>
    readFamilyFaces(one, isGoogleFamilyName),
  );
  if (installed === undefined || google === undefined) return undefined;
  if (installedError !== null && typeof installedError !== "string") return undefined;
  return { installed, installedError, google };
}

function readFontAdded(value: unknown): FontAdded | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) return exactKeys(value, ["ok"]) === undefined ? { ok: true } : undefined;
  if (value.ok !== false || exactKeys(value, ["ok", "message"]) !== undefined) return undefined;
  return typeof value.message === "string" ? { ok: false, message: value.message } : undefined;
}

function isFontName(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_FONT_NAME_LENGTH;
}

function readInstalledFace(value: unknown): InstalledFontFace | undefined {
  if (!isFields(value) || exactKeys(value, ["family", "style"]) !== undefined) return undefined;
  const { family, style } = value;
  return isFontName(family) && isFontName(style) ? { family, style } : undefined;
}

function readInstalledFonts(value: unknown): InstalledFonts | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) {
    if (exactKeys(value, ["ok", "faces"]) !== undefined) return undefined;
    const faces = readList(value.faces, MAX_INSTALLED_FACES, readInstalledFace);
    return faces === undefined ? undefined : { ok: true, faces };
  }
  if (value.ok !== false || exactKeys(value, ["ok", "message"]) !== undefined) return undefined;
  return typeof value.message === "string" ? { ok: false, message: value.message } : undefined;
}

function readChosenImage(value: unknown): ChosenImage | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) {
    const { src, width, height } = value;
    if (exactKeys(value, ["ok", "src", "width", "height"]) !== undefined) return undefined;
    if (!isAssetReference(src) || !isId(width) || !isId(height)) return undefined;
    return { ok: true, src, width, height };
  }
  if (
    value.ok !== false ||
    exactKeys(value, ["ok", "reason", "message"]) !== undefined ||
    (value.reason !== "canceled" && value.reason !== "failed") ||
    typeof value.message !== "string"
  ) {
    return undefined;
  }
  return { ok: false, reason: value.reason, message: value.message };
}

function readResolvedImage(value: unknown): ResolvedImage | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) {
    if (exactKeys(value, ["ok", "src"]) !== undefined || !isAssetReference(value.src)) {
      return undefined;
    }
    return { ok: true, src: value.src };
  }
  if (value.ok !== false || exactKeys(value, ["ok", "message"]) !== undefined) return undefined;
  return typeof value.message === "string" ? { ok: false, message: value.message } : undefined;
}

/** A message about a socket: `link-text` alone has a text. */
function readLink<T extends string>(
  fields: Fields,
  type: T,
): ParseResult<
  T extends "link-text" ? { type: T; link: number; text: string } : { type: T; link: number }
> {
  const texts = type === "link-text";
  const shape = exactKeys(fields, texts ? ["type", "link", "text"] : ["type", "link"]);
  if (shape !== undefined) return shape;
  const { link, text } = fields;
  if (!isId(link)) return invalid(`${type}: \`link\` must be a positive integer.`);
  if (texts && typeof text !== "string") return invalid(`${type}: \`text\` must be a string.`);
  // As the type says: a text for the one that has one.
  return valid((texts ? { type, link, text } : { type, link }) as never);
}
