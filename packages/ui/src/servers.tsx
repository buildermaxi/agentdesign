/** @jsxImportSource preact */
import {
  type PlaceAway,
  type PlacesReport,
  type PlaceText,
  type Platform,
  type RemotePlace,
  SERVER_COMMANDS,
  type ServerEntry,
  type Timers,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  Check,
  CircleAlert,
  CirclePause,
  Copy,
  Ellipsis,
  File,
  Laptop,
  KeyRound,
  LayoutGrid,
  LogOut,
  type LucideIcon,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Dialog } from "./dialog.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { hostOf, namesOf, thisMachine, ThisMachine } from "./place-names.ts";
import type { Option } from "./popup.tsx";
import { timeAt } from "./time-ago.ts";

/** The last text of the section copied, or that could not be; `null` a moment after. */
export type CopiedPlace = { what: PlaceText; ok: boolean };

export type ServersProps = {
  places: ReadonlySignal<PlacesReport | null>;
  platform: Platform;
  /** The projects folder of this machine, where it is known. */
  folder: ReadonlySignal<{ label: string; path: string } | null>;
  copied: ReadonlySignal<CopiedPlace | null>;
  /** Lists the designs of a project in Home, or of this machine with `null`. */
  open(place: RemotePlace | null): void;
  copy(what: PlaceText): void;
  /** Asks it now, and by itself again if it was paused. */
  look(origin: string): void;
  /** Has it asked no more by itself. */
  pause(origin: string): void;
  askSignOut(origin: string): void;
  /** The one the person came to see. */
  asked: ReadonlySignal<string | null>;
  /** This machine has a network, as far as it knows. */
  online: ReadonlySignal<boolean>;
  now(): number;
  timers: Timers;
  /** Asks for the address of one more, and a code. */
  add(): void;
  /** Asks for a new code. */
  askCode(origin: string): void;
  askRemove(origin: string): void;
  readGuide(): void;
};

/** Home lists this machine, and not a server it could not name. */
export const isOnThisMachine = (places: PlacesReport | null) =>
  places === null || (places.here === null && places.away === null);

/**
 * The places a window opens designs from: this machine, and the projects the person was given on each server.
 * The main process looks at the servers while this shows, and does what is asked of them.
 */
export function Servers(props: ServersProps) {
  const { platform } = props;
  const places = props.places.value;
  const folder = props.folder.value;
  const copied = props.copied.value;
  if (places === null) return null;
  return (
    <>
      <PlaceCard icon={Laptop} title={ThisMachine(platform)}>
        <PlaceLine title={folder?.path}>
          {folder?.label ?? "The designs in your projects folder"}
        </PlaceLine>
        {isOnThisMachine(places) ? (
          <InHome />
        ) : (
          <Button aria-label={`Open ${thisMachine(platform)}`} onClick={() => props.open(null)}>
            Open
          </Button>
        )}
      </PlaceCard>
      {places.servers.map((server) => (
        <ServerCard key={server.origin} {...props} server={server} report={places} />
      ))}
      {places.servers.length === 0 ? <NoServer {...props} /> : null}
      <p class="od-icon-word" role="status">
        {copied === null ? "" : copied.ok ? "Copied" : "Could not copy"}
      </p>
    </>
  );
}

function ServerCard(props: ServersProps & { server: ServerEntry; report: PlacesReport }) {
  const { server, report } = props;
  const { origin, projects, state, busy, link } = server;
  const host = hostOf(origin);
  const here = report.here?.origin === origin ? report.here.project : null;
  // With a problem, there is nothing to open: only what Home lists still says so.
  const hasProblem = link.problem !== null || link.paused !== null;
  const listed = !hasProblem && (state.is === "in" || state.is === "unknown") ? projects : [];
  const shown = listed.length > 0 ? listed : projects.filter(({ id }) => id === here);
  return (
    <PlaceCard
      icon={Server}
      // By its address, which is what Settings are about, with the name it has everywhere else.
      title={server.label === null ? host : `${server.label} · ${host}`}
      asked={props.asked.value === origin}
      problem={
        state.is === "signed-out" ||
        (link.paused === null && link.problem !== null && link.problem.outage !== true)
      }
      rows={shown.map(({ id, name, writes }) => (
        <li key={id} class="od-place-project">
          <span class="od-place-name" title={name}>
            {name}
          </span>
          <span class="od-place-rights">{writes ? "Can edit" : "View only"}</span>
          {id === here ? (
            <InHome />
          ) : (
            <Button
              aria-label={`Open ${name}, on ${host}`}
              onClick={() => props.open({ origin, project: id })}
            >
              Open
            </Button>
          )}
        </li>
      ))}
    >
      <ServerLine {...props} />
      {state.is === "signed-out" ? (
        <Button aria-label={`Sign in to ${host}`} onClick={() => props.askCode(origin)}>
          {state.ended === true ? "Sign in again" : "Sign in"}
        </Button>
      ) : link.paused !== null ? (
        <Button aria-label={`Resume reconnecting to ${host}`} onClick={() => props.look(origin)}>
          Resume
        </Button>
      ) : link.problem !== null ? (
        <Button aria-label={`Retry ${host} now`} disabled={busy} onClick={() => props.look(origin)}>
          {busy ? "Trying…" : "Retry now"}
        </Button>
      ) : null}
      <MenuButton
        label={`Actions on ${host}`}
        icon={Ellipsis}
        menu="od-end-menu"
        options={actionsOn(server)}
        onPick={(action) => {
          if (action === "copy") props.copy({ origin });
          else if (action === "pause") props.pause(origin);
          else if (action === "sign-out") props.askSignOut(origin);
          else if (action === "remove") props.askRemove(origin);
        }}
      />
    </PlaceCard>
  );
}

function actionsOn({ state, link }: ServerEntry): Option[] {
  const isOut = state.is === "signed-out";
  return [
    ...(isOut || link.problem === null || link.paused !== null
      ? []
      : [{ value: "pause", label: "Pause reconnecting", icon: CirclePause }]),
    { value: "copy", label: "Copy address", icon: Copy },
    ...(isOut ? [] : [{ value: "sign-out", label: "Sign out…", icon: LogOut, starts: true }]),
    { value: "remove", label: "Forget on this device…", icon: Trash2, starts: isOut, danger: true },
  ];
}

/** How the server is, in one line, and with a problem, since when and what the app does about it. */
function ServerLine(props: ServersProps & { server: ServerEntry }) {
  const { state, projects, link } = props.server;
  if (state.is !== "signed-out" && link.paused !== null) {
    return (
      <>
        <PlaceLine icon={CirclePause}>
          Reconnecting is paused, until you resume it or agentdesign starts again. What is open
          stays open, and what you change is sent once it is back.
        </PlaceLine>
        <LinkFacts {...props} />
      </>
    );
  }
  if (state.is !== "signed-out" && link.problem !== null) {
    const isOutage = link.problem.outage === true;
    return (
      <>
        <PlaceLine
          icon={isOutage ? RefreshCw : CircleAlert}
          problem={!isOutage}
          title={isOutage ? link.problem.message : undefined}
        >
          {explained(link.problem, props.online.value, props.platform)}
        </PlaceLine>
        <LinkFacts {...props} />
      </>
    );
  }
  switch (state.is) {
    case "unknown":
      return <PlaceLine>Not asked yet</PlaceLine>;
    case "in":
      return (
        <PlaceLine dot>
          {[
            "Connected",
            `Signed in as ${state.name}`,
            projects.length === 0
              ? "No project yet: the owner of the server gives the access"
              : `Access until ${dayOf(state.until)}`,
          ].join(" · ")}
        </PlaceLine>
      );
    case "signed-out":
      return (
        <PlaceLine icon={KeyRound} problem>
          {state.ended === true
            ? "Your access ended. Ask the owner of the server for a new code, then sign in again."
            : "You are not signed in here. The owner of the server gives a code for it."}
        </PlaceLine>
      );
    // Each has its problem, but while it is asked again.
    case "away":
    case "refused":
      return <PlaceLine icon={RefreshCw}>Trying now…</PlaceLine>;
  }
}

/** What keeps the server away, in words that ask for no knowledge of networks. */
function explained(problem: PlaceAway, online: boolean, platform: Platform): string {
  const { step, outage, message } = problem;
  const machine = ThisMachine(platform);
  if (step === "edge") {
    return (
      "Another sign-in page is in front of this server, and this app cannot pass it. Ask the owner of the " +
      "server to remove it."
    );
  }
  if (outage !== true) return message;
  if (!online)
    return `${machine} has no network. The server is asked again as soon as there is one.`;
  return step === "network"
    ? `The server does not answer. It may be off, or on a network ${thisMachine(platform)} is not on.`
    : "The server is there, but it cannot answer now. It may be starting again.";
}

const SECOND_MS = 1_000;

/** When it was last there, and when it is asked next. */
function LinkFacts(props: ServersProps & { server: ServerEntry }) {
  const { timers } = props;
  const { lastSeen, nextTry, paused } = props.server.link;
  const [now, setNow] = useState(() => props.now());
  useEffect(() => {
    if (nextTry === null) return undefined;
    let timer: unknown;
    const tick = () => {
      setNow(props.now());
      timer = timers.setTimeout(tick, SECOND_MS);
    };
    tick();
    return () => timers.clearTimeout(timer);
  }, [nextTry]);
  const left = nextTry === null ? 0 : Math.ceil((Date.parse(nextTry) - now) / SECOND_MS);
  const facts = [
    lastSeen === null ? "Never connected yet" : `Last connected ${timeAt(Date.parse(lastSeen))}`,
    ...(paused !== null ? [] : [left > 0 ? `Next try in ${left} s` : "Trying now…"]),
  ];
  return <PlaceLine>{facts.join(" · ")}</PlaceLine>;
}

/** `28 Mar 2027`, where the person is. */
const dayOf = (time: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(
    new Date(time),
  );

/** One place: its picture, its name, `children` (its line, then what is done with it), its rows. */
function PlaceCard(props: {
  icon: LucideIcon;
  title: string;
  problem?: boolean;
  /** The person came to see it. */
  asked?: boolean;
  rows?: readonly ComponentChildren[];
  children: [ComponentChildren, ...ComponentChildren[]];
}) {
  const [line, ...controls] = props.children;
  const { rows = [] } = props;
  return (
    <section
      class="od-settings-card od-place"
      aria-label={props.title}
      tabIndex={-1}
      data-asked={props.asked === true ? "" : undefined}
    >
      <div class="od-place-head">
        <span class="od-place-icon" data-problem={props.problem === true ? "" : undefined}>
          <Icon of={props.icon} size={20} />
        </span>
        <div class="od-place-text">
          <h3>{props.title}</h3>
          {line}
        </div>
        <div class="od-place-controls">{controls}</div>
      </div>
      {rows.length === 0 ? null : <ul class="od-place-projects">{rows}</ul>}
    </section>
  );
}

function PlaceLine(props: {
  icon?: LucideIcon;
  dot?: boolean;
  problem?: boolean;
  title?: string | undefined;
  children: string;
}) {
  return (
    <p
      class="od-place-line"
      data-problem={props.problem === true ? "" : undefined}
      title={props.title}
    >
      {props.icon === undefined ? null : <Icon of={props.icon} size={14} />}
      {props.dot === true ? <span class="od-place-dot" aria-hidden="true" /> : null}
      <span>{props.children}</span>
    </p>
  );
}

function InHome() {
  return (
    <span class="od-place-here">
      <Icon of={Check} size={16} />
      In Home
    </span>
  );
}

/** What a server is for, and how to have one. */
function NoServer(props: ServersProps) {
  return (
    <section class="od-settings-card od-no-server" aria-label="No server yet">
      <div class="od-place-head">
        <span class="od-place-icon" data-accent="">
          <Icon of={Server} size={20} />
        </span>
        <div class="od-place-text">
          <h3>No server yet</h3>
          <PlaceLine>
            Keep designs on a machine that is always on, for this app, a browser and agents.
          </PlaceLine>
        </div>
        <div class="od-place-controls">
          <AddServer add={props.add} />
        </div>
      </div>
      <h4>Set one up on a Linux machine</h4>
      <Command {...props} what="install" label="Copy the command that installs it" />
      <Command {...props} what="up" label="Copy the command that starts it" />
      <div class="od-no-server-foot">
        <p>It prints a link with a code: add it here.</p>
        <Button quiet onClick={props.readGuide}>
          Read the guide
        </Button>
      </div>
    </section>
  );
}

export const AddServer = ({ add }: { add(): void }) => (
  <Button variant="primary" icon={Plus} onClick={add}>
    Add server
  </Button>
);

function Command(props: ServersProps & { what: "install" | "up"; label: string }) {
  const { what, label } = props;
  const copied = props.copied.value;
  return (
    <div class="od-command">
      <code>{SERVER_COMMANDS[what]}</code>
      <Button
        quiet
        icon={copied?.what === what && copied.ok ? Check : Copy}
        aria-label={label}
        title={label}
        onClick={() => props.copy(what)}
      />
    </div>
  );
}

// --- What is asked first ----------------------------------------------------------------------------

export function LeaveServerDialog(props: {
  /** Only signs out of it, or forgets it. */
  act: "sign-out" | "remove";
  origin: string;
  /** Home lists one of its projects. */
  here: boolean;
  /** The names of its designs that are open. */
  open: readonly string[];
  /** Those of them with changes that are not known to be saved there. */
  unsaved: readonly string[];
  platform: Platform;
  confirm(): void;
  close(): void;
}) {
  const machine = thisMachine(props.platform);
  const forgets = props.act === "remove";
  const host = hostOf(props.origin);
  return (
    <Dialog
      title={forgets ? `Forget ${host} on ${machine}?` : `Sign out of ${host}?`}
      icon={forgets ? Trash2 : LogOut}
      danger
      width={460}
      buttons={
        <>
          <Button onClick={props.close}>Cancel</Button>
          <Button variant="danger-fill" onClick={props.confirm}>
            {forgets ? "Forget server" : "Sign out"}
          </Button>
        </>
      }
      close={props.close}
    >
      <ul class="od-dialog-points">
        <Point icon={Laptop}>
          {forgets
            ? `${ThisMachine(props.platform)} forgets its address and your access.`
            : `${ThisMachine(props.platform)} forgets your access, and keeps the address. Signing in again takes a new code.`}
        </Point>
        {props.open.length === 0 ? null : (
          <Point icon={File}>
            {props.open.length === 1
              ? `${props.open[0]} closes in this window.`
              : `${namesOf(props.open)} close in this window.`}
          </Point>
        )}
        {props.unsaved.length === 0 ? null : (
          <Point icon={CircleAlert}>
            {`${namesOf(props.unsaved)} ${props.unsaved.length === 1 ? "has" : "have"} changes the server may not have. You are told what would be lost before anything is.`}
          </Point>
        )}
        {props.here ? (
          <Point icon={LayoutGrid}>{`Home goes back to the designs of ${machine}.`}</Point>
        ) : null}
        <Point icon={Server}>
          The designs stay on the server, for you and everyone else, and its agents go on.
        </Point>
      </ul>
    </Dialog>
  );
}

function Point(props: { icon: LucideIcon; children: string }) {
  return (
    <li>
      <Icon of={props.icon} size={16} />
      <span>{props.children}</span>
    </li>
  );
}
