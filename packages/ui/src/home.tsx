/** @jsxImportSource preact */
import {
  actionById,
  checkProjectName,
  type PlacesReport,
  type Platform,
  type ProjectEntry,
  type ProjectsReport,
  type Shortcut,
  shortcutLabel,
  type Timers,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  ArrowDownWideNarrow,
  Copy,
  Ellipsis,
  ExternalLink,
  File,
  Folder,
  FolderOpen,
  ListX,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AgentMark } from "./agent-mark.tsx";
import { Button, Select, TextInput } from "./controls.tsx";
import { FloatingBarLine } from "./floating-bar.tsx";
import { type HomePlaces, PlaceMenu, ServerAway } from "./home-place.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { folderLabel } from "./place-names.ts";
import type { Option } from "./popup.tsx";
import { type ClickPlace, SelectionBar } from "./selection-bar.tsx";
import { timeAgo } from "./time-ago.ts";

/**
 * The Home screen (#166): what the window shows with no document open, every
 * project as a card. The main process lists them (`projects`) and does what changes the disk; the
 * view sorts, filters, selects, and asks. Its one confirmation, moving to the Trash, is a step of
 * the view, never a native dialog.
 */

export type HomeSort = "opened" | "modified" | "name";

export const SORTS: readonly { id: HomeSort; label: string }[] = [
  { id: "opened", label: "Last opened" },
  { id: "modified", label: "Last changed" },
  { id: "name", label: "Name" },
];

export type HomeViewProps = {
  /** The main process's last report; `null` while it is read. */
  report: ReadonlySignal<ProjectsReport | null>;
  /** What the last action did, or why it was refused. */
  message: ReadonlySignal<string | null>;
  /** True from an action on disk until its outcome arrives: acting again sends nothing. */
  pending: ReadonlySignal<boolean>;
  isMac: boolean;
  /** Milliseconds: "Edited 4 hours ago" counts from it. */
  now(): number;
  timers: Timers;
  open(path: string): void;
  /** Who signed in, and to which project; `null` where nobody does. */
  account: ReadonlySignal<PageAccount | null>;
  /** Where the window is, in the app, and where it may go. */
  places?: { report: ReadonlySignal<PlacesReport | null>; go: HomePlaces; hasOpen(): boolean };
  /** What acts on the files; `null` where the page only shows them (a browser, #266). */
  files: HomeFiles | null;
  /** The address of a thumbnail, by its hash. */
  thumbnailUrl(hash: string): string;
  /** Copies the address agents connect to: shown with no design, where there is no Agents panel. */
  copyMcpUrl(): void;
};

export type PageAccount = {
  name: string;
  project: string;
  /** Goes to the other projects, where there is a page of them. */
  showProjects?(): void;
  /** Makes a design there, where the page may. */
  newFile?(): void;
  signOut(): void;
};

/** What Home does to the files of this machine. */
export type HomeFiles = {
  rename(path: string, name: string): void;
  duplicate(path: string): void;
  reveal(path: string): void;
  trash(paths: string[]): void;
  forget(paths: string[]): void;
  newFile(): void;
  openPicker(): void;
  chooseFolder(): void;
  /** Opens the Agents panel. */
  connectAgent(): void;
  /** The path of a dropped file, `""` when it has none. */
  pathForFile(file: File): string;
  /** Shows `text` as Home's message (a drop refused), until an action's answer replaces it. */
  say(text: string): void;
};

/** The one line on connecting an agent, before the button that opens the Agents panel (#172). */
export const CONNECT_AGENT =
  "An agent can design here too: connect Claude Code, Codex, Cursor or any MCP client.";

/** The same where files are not made by hand: in a browser, on the folder of a server. */
export const NO_DESIGNS_SERVED =
  "This page shows the .opendesign files of the server's folder, and follows the agents that work " +
  "on them. Connect an agent to the server's MCP URL: the designs it makes show here.";

function byName(a: ProjectEntry, b: ProjectEntry): number {
  return (
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}

/** Newest first, `null` last. */
function newest(a: string | null, b: string | null): number {
  return a === b ? 0 : a === null ? 1 : b === null ? -1 : Date.parse(b) - Date.parse(a);
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** The shortcut that goes to the search field, as its hint shows it and for `aria-keyshortcuts`. */
const searchShortcut = (platform: Platform) => {
  const [shortcut] = actionById("search-files").shortcuts[platform] as [Shortcut];
  const modifier = platform === "mac" ? "Meta" : "Control";
  return { label: shortcutLabel(shortcut, platform), keys: `${modifier}+${shortcut.key}` };
};
const SEARCH_SHORTCUT: Readonly<Record<Platform, { label: string; keys: string }>> = {
  mac: searchShortcut("mac"),
  other: searchShortcut("other"),
};

/** What the "…" of a card does: what the selection bar does to that file alone. */
type CardAction = "open" | "rename" | "duplicate" | "reveal" | "trash" | "forget";
type CardOption = Option & { value: CardAction };

function cardOptions(
  project: ProjectEntry,
  files: boolean,
  reveal: string,
  pending: boolean,
): CardOption[] {
  const open: CardOption = { value: "open", label: "Open", icon: ExternalLink };
  if (!files) return project.missing ? [] : [open];
  if (project.missing)
    return [{ value: "forget", label: "Remove from list", icon: ListX, disabled: pending }];
  return [
    open,
    { value: "rename", label: "Rename", icon: Pencil, disabled: pending },
    { value: "duplicate", label: "Duplicate", icon: Copy, disabled: pending },
    { value: "reveal", label: reveal, icon: Folder },
    { value: "trash", label: "Move to Trash…", icon: Trash2, disabled: pending, starts: true },
  ];
}

/** `projects` in the order `sort` says, those whose name holds `query` (case ignored). */
export function shownProjects(
  projects: readonly ProjectEntry[],
  sort: HomeSort,
  query: string,
): ProjectEntry[] {
  const needle = query.trim().toLowerCase();
  const kept =
    needle === "" ? [...projects] : projects.filter((p) => p.name.toLowerCase().includes(needle));
  return kept.toSorted((a, b) => {
    if (sort === "name") return byName(a, b);
    if (sort === "opened")
      return newest(a.opened, b.opened) || newest(a.modified, b.modified) || byName(a, b);
    return newest(a.modified, b.modified) || byName(a, b);
  });
}

const DESIGN_DROP = /\.opendesign(\.zip)?$/;

export function HomeView(props: HomeViewProps) {
  const { files } = props;
  const account = props.account.value;
  const report = props.report.value;
  const pending = props.pending.value;
  const [sort, setSort] = useState<HomeSort>(files === null ? "modified" : "opened");
  // No one opened these files in the app of the server.
  const sorts = files === null ? SORTS.filter(({ id }) => id !== "opened") : SORTS;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<readonly string[] | null>(null);
  const [dropping, setDropping] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  /** Where the last click on a card was; `null` when a key selected it. */
  const clicked = useRef<ClickPlace | null>(null);

  const projects = report?.projects ?? [];
  const shown = shownProjects(projects, sort, query);
  const byPath = new Map(projects.map((project) => [project.path, project]));
  // A file gone from the list since is no longer selected.
  const chosen = selected.filter((path) => byPath.has(path));
  const chosenEntries = chosen.map((path) => byPath.get(path) as ProjectEntry);
  const present = chosenEntries.filter((project) => !project.missing);
  const missing = chosenEntries.filter((project) => project.missing);
  const single = chosenEntries.length === 1 ? chosenEntries[0] : undefined;
  const singlePresent = single !== undefined && !single.missing ? single : undefined;
  const platform = props.isMac ? "mac" : "other";
  const places = props.places?.report.value ?? null;
  const away = (places?.away ?? null) !== null;
  const reveal = props.isMac ? "Reveal in Finder" : "Show in Folder";

  // The bar or the confirmation left with the button that had the keys: they are Home's again.
  const floating = { bar: chosen.length > 0, confirm: confirming !== null };
  const floated = useRef(floating);
  useEffect(() => {
    const before = floated.current;
    floated.current = floating;
    if ((!before.bar || floating.bar) && (!before.confirm || floating.confirm)) return;
    const focused = root.current?.ownerDocument.activeElement ?? null;
    if (focused === null || focused.localName === "body") root.current?.focus();
  }, [floating.bar, floating.confirm]);

  // The first file takes away how to start, which may have the keys: an agent creates one while Home
  // shows (#94). They go to the button of the header that does the same, or else to Home. Read before
  // the section goes.
  const isFirst = projects.length === 0;
  const focusedNow = root.current?.ownerDocument.activeElement ?? null;
  const starting =
    (focusedNow?.closest(".od-home-first") ?? null) === null ? null : focusedNow?.textContent;
  useLayoutEffect(() => {
    if (isFirst || starting === null) return;
    const buttons = root.current?.querySelectorAll<HTMLElement>(".od-home-header button") ?? [];
    const same = [...buttons].find((button) => button.textContent === starting);
    (same ?? root.current)?.focus();
  }, [isFirst]);

  function clearSelection(): void {
    setConfirming(null);
    setSelected([]);
  }

  function select(path: string, event: MouseEvent): void {
    const toggle = props.isMac ? event.metaKey : event.ctrlKey;
    // `detail` counts the clicks: none for the one Space makes.
    clicked.current = event.detail === 0 ? null : { x: event.clientX, y: event.clientY };
    if (event.shiftKey && anchor !== null) {
      const order = shown.map((project) => project.path);
      const from = order.indexOf(anchor);
      const to = order.indexOf(path);
      if (from !== -1 && to !== -1) {
        setSelected(order.slice(Math.min(from, to), Math.max(from, to) + 1));
        return;
      }
    }
    setAnchor(path);
    if (toggle) {
      setSelected(chosen.includes(path) ? chosen.filter((p) => p !== path) : [...chosen, path]);
    } else {
      setSelected([path]);
    }
  }

  function act(entry: ProjectEntry, action: CardAction): void {
    const { path } = entry;
    if (action === "open") props.open(path);
    if (files === null) return;
    if (action === "rename") setRenaming(path);
    else if (action === "duplicate") files.duplicate(path);
    else if (action === "reveal") files.reveal(path);
    else if (action === "forget") files.forget([path]);
    else if (action === "trash") {
      // The card it is about shows as selected, behind the question.
      clicked.current = null;
      setSelected([path]);
      setConfirming([path]);
    }
  }

  function askTrash(): void {
    if (files !== null && present.length > 0) setConfirming(present.map((project) => project.path));
  }

  function onKeyDown(event: KeyboardEvent): void {
    // The search field and the rename field keep their keys; a button or a link keeps its own
    // (Enter presses it), but Escape still cancels from one.
    const target = event.target as HTMLElement | null;
    if ((target?.closest("input, select, textarea") ?? null) !== null) return;
    if ((target?.closest("button, a") ?? null) !== null && event.key !== "Escape") return;
    if (event.key === "Enter" && singlePresent !== undefined) {
      event.preventDefault();
      props.open(singlePresent.path);
    } else if (event.key === "Escape") clearSelection();
    else if (files === null) return;
    else if ((event.key === "Delete" || event.key === "Backspace") && chosen.length > 0) {
      event.preventDefault();
      if (present.length > 0) askTrash();
      else if (!pending) files.forget(missing.map((project) => project.path));
    } else if (event.key === "F2" && singlePresent !== undefined) {
      event.preventDefault();
      setRenaming(singlePresent.path);
    }
  }

  function onDragOver(event: DragEvent): void {
    if (files === null || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropping(true);
  }

  function onDrop(event: DragEvent): void {
    if (files === null) return;
    event.preventDefault();
    setDropping(false);
    const dropped = [...(event.dataTransfer?.files ?? [])];
    const path = dropped.map((file) => files.pathForFile(file)).find((p) => DESIGN_DROP.test(p));
    if (path === undefined) {
      files.say("Drop an .opendesign file, or an .opendesign.zip bundle, to open it.");
      return;
    }
    props.open(path);
  }

  function onDragLeave(event: DragEvent): void {
    // Still over Home: only a card or a button under the pointer changed.
    const into = event.relatedTarget as Node | null;
    if (into !== null && root.current?.contains(into) === true) return;
    setDropping(false);
  }

  const message = props.message.value;
  return (
    <div
      class="od-home"
      ref={root}
      tabIndex={-1}
      aria-label="Home"
      data-dropping={dropping ? "" : undefined}
      onKeyDown={onKeyDown}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header class="od-home-header">
        <span class="od-home-logo">
          <AgentMark size={32} />
        </span>
        <div class="od-home-heading">
          <h1 class="od-home-title">{account?.project ?? places?.here?.name ?? "Projects"}</h1>
          {places !== null && props.places !== undefined ? (
            <div class="od-home-where">
              <PlaceMenu
                places={places}
                report={report}
                platform={platform}
                go={props.places.go}
                chooseFolder={() => files?.chooseFolder()}
              />
              {account === null ? null : (
                <span class="od-home-account">Signed in as {account.name}</span>
              )}
            </div>
          ) : account !== null ? (
            <p class="od-home-place">
              <span class="od-home-account">Signed in as {account.name}</span>
            </p>
          ) : report === null ? null : (
            <FolderPlace folder={report.folder} home={report.home} />
          )}
        </div>
        {account === null ? null : (
          <div class="od-home-buttons">
            {account.showProjects === undefined ? null : (
              <Button onClick={account.showProjects}>All projects</Button>
            )}
            <Button onClick={account.signOut}>Sign out</Button>
            {account.newFile === undefined || away ? null : (
              <Button variant="primary" icon={Plus} onClick={account.newFile}>
                New file
              </Button>
            )}
          </div>
        )}
        {files === null ? null : (
          <div class="od-home-buttons">
            <Button icon={FolderOpen} onClick={files.openPicker}>
              Open file
            </Button>
            <Button variant="primary" icon={Plus} onClick={files.newFile}>
              New file
            </Button>
          </div>
        )}
      </header>
      {projects.length === 0 || away ? null : (
        <div class="od-home-tools">
          <TextInput
            type="search"
            class="od-home-search"
            icon={Search}
            hint={SEARCH_SHORTCUT[platform].label}
            placeholder="Search files"
            aria-label="Search files"
            aria-keyshortcuts={SEARCH_SHORTCUT[platform].keys}
            value={query}
            onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
          />
          <span class="od-home-files">{plural(projects.length, "file")}</span>
          <Select
            quiet
            icon={ArrowDownWideNarrow}
            aria-label="Sort by"
            value={sort}
            onChange={(event) =>
              setSort((event.currentTarget as HTMLSelectElement).value as HomeSort)
            }
          >
            {sorts.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
      )}
      {message === null ? null : (
        <p class="od-home-message" role="status">
          {message}
        </p>
      )}
      {away && places !== null && props.places !== undefined ? (
        <ServerAway
          places={places}
          open={props.places.hasOpen()}
          platform={platform}
          go={props.places.go}
        />
      ) : report === null ? (
        <p class="od-home-note">Reading your projects…</p>
      ) : projects.length === 0 && files === null ? (
        <section class="od-home-first" aria-label="No designs yet">
          <h2>No designs yet</h2>
          <p>{NO_DESIGNS_SERVED}</p>
          <div class="od-home-buttons">
            <Button onClick={props.copyMcpUrl}>Copy MCP URL</Button>
          </div>
        </section>
      ) : projects.length === 0 && files !== null ? (
        <section class="od-home-first" aria-label="No designs yet">
          <h2>No designs yet</h2>
          <p>
            Make a new file, open one from your disk, or drop an .opendesign file here. Files in the
            projects folder show here.
          </p>
          <div class="od-home-buttons">
            <Button variant="primary" onClick={files.newFile}>
              New file
            </Button>
            <Button onClick={files.openPicker}>Open file</Button>
          </div>
          <p class="od-home-note">{CONNECT_AGENT}</p>
          <div class="od-home-buttons">
            <Button onClick={files.connectAgent}>Connect an agent…</Button>
          </div>
        </section>
      ) : (
        <>
          {/* Both float over the cards. Before them here, so Shift+Tab goes there from the first
              ones, the last opened: after them, Tab would go through every card. */}
          {chosen.length === 0 ? null : (
            <SelectionBar
              count={chosen.length}
              label="Selected files"
              clear={clearSelection}
              clicked={clicked.current}
            >
              <Button
                quiet
                icon={ExternalLink}
                title="Open"
                disabled={singlePresent === undefined}
                onClick={() => singlePresent !== undefined && props.open(singlePresent.path)}
              >
                Open
              </Button>
              {files === null ? null : (
                <>
                  <Button
                    quiet
                    icon={Pencil}
                    title="Rename"
                    disabled={singlePresent === undefined || pending}
                    onClick={() => singlePresent !== undefined && setRenaming(singlePresent.path)}
                  >
                    Rename
                  </Button>
                  <Button
                    quiet
                    icon={Copy}
                    title="Duplicate"
                    disabled={singlePresent === undefined || pending}
                    onClick={() =>
                      singlePresent !== undefined && files.duplicate(singlePresent.path)
                    }
                  >
                    Duplicate
                  </Button>
                  <Button
                    quiet
                    icon={Folder}
                    title={reveal}
                    disabled={singlePresent === undefined}
                    onClick={() => singlePresent !== undefined && files.reveal(singlePresent.path)}
                  >
                    {reveal}
                  </Button>
                  <FloatingBarLine />
                  <Button
                    quiet
                    variant="danger"
                    icon={Trash2}
                    title="Move to Trash…"
                    disabled={present.length === 0 || pending}
                    onClick={askTrash}
                  >
                    Move to Trash…
                  </Button>
                  {missing.length === 0 ? null : (
                    <Button
                      quiet
                      icon={ListX}
                      title="Remove from list"
                      disabled={pending}
                      onClick={() => files.forget(missing.map((project) => project.path))}
                    >
                      Remove from list
                    </Button>
                  )}
                </>
              )}
            </SelectionBar>
          )}
          {confirming === null || files === null ? null : (
            <ConfirmTrash
              paths={confirming}
              byPath={byPath}
              pending={pending}
              confirm={() => {
                files.trash([...confirming]);
                clearSelection();
              }}
              cancel={() => setConfirming(null)}
            />
          )}
          {shown.length === 0 ? (
            <p class="od-home-note">No file name holds “{query.trim()}”.</p>
          ) : (
            <ul class="od-home-grid" aria-label="Projects">
              {shown.map((project) => (
                <Card
                  key={project.path}
                  project={project}
                  now={props.now()}
                  selected={chosen.includes(project.path)}
                  renaming={renaming === project.path}
                  select={(event) => select(project.path, event)}
                  open={() => !project.missing && props.open(project.path)}
                  options={cardOptions(project, files !== null, reveal, pending)}
                  act={(action) => act(project, action)}
                  thumbnailUrl={props.thumbnailUrl}
                  timers={props.timers}
                  rename={(name) => {
                    setRenaming(null);
                    if (name !== project.name && !pending) files?.rename(project.path, name);
                    root.current?.focus();
                  }}
                  cancelRename={() => {
                    setRenaming(null);
                    root.current?.focus();
                  }}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** The folder of the designs, under Home's title: a server's, in a browser. */
function FolderPlace({ folder, home }: { folder: string; home: string }) {
  return (
    <p class="od-home-place" title={folder}>
      <Icon of={Folder} size={16} />
      <span class="od-home-path">{folderLabel(folder, home)}</span>
    </p>
  );
}

function ConfirmTrash(props: {
  paths: readonly string[];
  byPath: ReadonlyMap<string, ProjectEntry>;
  pending: boolean;
  confirm(): void;
  cancel(): void;
}) {
  const { paths } = props;
  const count = paths.length;
  return (
    <section class="od-home-confirm" aria-label="Move to the Trash">
      <p>
        {count === 1
          ? "This file goes to the Trash, where it can be put back from:"
          : `These ${count} files go to the Trash, where they can be put back from:`}
      </p>
      <ul class="od-home-confirm-list">
        {paths.map((path) => (
          <li key={path} title={path}>
            {props.byPath.get(path)?.name ?? path}
          </li>
        ))}
      </ul>
      <div class="od-home-buttons">
        <Button variant="danger" disabled={props.pending} onClick={props.confirm}>
          Move {count === 1 ? "1 file" : `${count} files`} to the Trash
        </Button>
        <Button onClick={props.cancel}>Cancel</Button>
      </div>
    </section>
  );
}

/** How long after a thumbnail failed it is asked again; twice as long after each time more. */
export const THUMBNAIL_AGAIN_MS = 10_000;

/** Whether a thumbnail this much wider than high is near enough the card's shape to fill it: one of a
 * phone's screen is shown whole. */
const FILLS = (ratio: number) => ratio > 1.4 && ratio < 2.6;

function Card(props: {
  project: ProjectEntry;
  now: number;
  selected: boolean;
  renaming: boolean;
  select(event: MouseEvent): void;
  open(): void;
  options: readonly Option[];
  act(action: CardAction): void;
  rename(name: string): void;
  cancelRename(): void;
  thumbnailUrl(hash: string): string;
  timers: Timers;
}) {
  const { project, timers } = props;
  /** The thumbnail that could not be had, as it is only rendered once asked, and how many times. */
  const [failed, setFailed] = useState({ hash: "", times: 0, waits: false });
  const thumbnail = failed.waits && project.thumbnail === failed.hash ? null : project.thumbnail;
  const [fills, setFills] = useState(false);
  useEffect(() => {
    if (!failed.waits) return undefined;
    const timer = timers.setTimeout(
      () => setFailed({ ...failed, waits: false }),
      THUMBNAIL_AGAIN_MS * 2 ** (failed.times - 1),
    );
    return () => timers.clearTimeout(timer);
  }, [failed]);
  const details: string[] = [];
  if (project.pages !== null) details.push(plural(project.pages, "page"));
  else if (!project.missing) details.push("Not readable");
  if (project.missing) details.push("Missing: no longer on disk");
  else if (project.modified !== null)
    details.push(`Edited ${timeAgo(project.modified, props.now)}`);
  return (
    <li
      class="od-home-card"
      data-selected={props.selected ? "" : undefined}
      data-missing={project.missing ? "" : undefined}
      tabIndex={0}
      title={project.path}
      aria-selected={props.selected}
      onClick={props.select}
      onDblClick={props.open}
      onKeyDown={(event) => {
        // The focused card: Enter opens it, Space selects it.
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          props.open();
        } else if (event.key === " ") {
          event.preventDefault();
          props.select(new MouseEvent("click"));
        }
      }}
    >
      <div class="od-home-thumb">
        {thumbnail === null ? (
          <span class="od-home-placeholder">
            <Icon of={File} size={24} />
            {project.missing ? "Missing" : project.empty ? "Empty page" : "No preview"}
          </span>
        ) : (
          <img
            src={props.thumbnailUrl(thumbnail)}
            onError={() =>
              setFailed({
                hash: thumbnail,
                times: failed.hash === thumbnail ? failed.times + 1 : 1,
                waits: true,
              })
            }
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              setFills(FILLS(naturalWidth / naturalHeight));
            }}
            data-fills={fills ? "" : undefined}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        )}
      </div>
      <div class="od-home-card-head">
        {props.renaming ? (
          <RenameField name={project.name} done={props.rename} cancel={props.cancelRename} />
        ) : (
          <span class="od-home-name">{project.name}</span>
        )}
        <span class="od-home-meta">{details.join(" · ")}</span>
      </div>
      {props.options.length === 0 ? null : (
        // Its presses are its own: they neither select the card nor open it.
        <div
          class="od-home-card-menu"
          onClick={(event) => event.stopPropagation()}
          onDblClick={(event) => event.stopPropagation()}
        >
          <MenuButton
            label={`Actions for ${project.name}`}
            icon={Ellipsis}
            options={props.options}
            onPick={(value) => props.act(value as CardAction)}
          />
        </div>
      )}
    </li>
  );
}

function RenameField(props: { name: string; done(name: string): void; cancel(): void }) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const ended = useRef(false);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const commit = () => {
    if (ended.current) return;
    const name = input.current?.value ?? props.name;
    const refused = checkProjectName(name);
    if (refused !== undefined) {
      setProblem(refused);
      return;
    }
    ended.current = true;
    props.done(name);
  };
  return (
    <span class="od-home-rename">
      <TextInput
        ref={input}
        aria-label="New name"
        defaultValue={props.name}
        onClick={(event) => event.stopPropagation()}
        onDblClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            ended.current = true;
            props.cancel();
          }
        }}
        onInput={() => setProblem(null)}
        onBlur={() => {
          // Leaving the field with a name it refuses keeps the old one.
          if (ended.current) return;
          const name = input.current?.value ?? props.name;
          if (checkProjectName(name) === undefined) commit();
          else {
            ended.current = true;
            props.cancel();
          }
        }}
      />
      {problem === null ? null : (
        <span class="od-home-problem" role="alert">
          {problem}
        </span>
      )}
    </span>
  );
}
