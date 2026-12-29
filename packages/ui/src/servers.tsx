/** @jsxImportSource preact */
import {
  type PlacesReport,
  type PlaceText,
  type Platform,
  type RemotePlace,
  SERVER_COMMANDS,
  type ServerEntry,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  Check,
  CircleAlert,
  Copy,
  Ellipsis,
  File,
  Laptop,
  type LucideIcon,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Trash2,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button, TextInput } from "./controls.tsx";
import { Dialog, DialogField } from "./dialog.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { hostOf, namesOf, thisMachine, ThisMachine } from "./place-names.ts";

/** The last text of the section copied, or that could not be; `null` a moment after. */
export type CopiedPlace = { what: PlaceText; ok: boolean };

export type ServersProps = {
  places: ReadonlySignal<PlacesReport | null>;
  platform: Platform;
  /** The projects folder of this machine, where it is known. */
  folder: ReadonlySignal<{ label: string; path: string } | null>;
  copied: ReadonlySignal<CopiedPlace | null>;
  /** Goes to a project, or to this machine with `null`. */
  open(place: RemotePlace | null): void;
  copy(what: PlaceText): void;
  look(origin: string): void;
  /** Asks for the address of one more, and a code. */
  add(): void;
  /** Asks for a new code. */
  askCode(origin: string): void;
  /** Asks what to show the Cloudflare Access in front of it. */
  askAccess(origin: string): void;
  askRemove(origin: string): void;
  readGuide(): void;
};

/** The window is on this machine, and not on a server it could not name. */
export const isOnThisMachine = (places: PlacesReport | null) =>
  places === null || (places.here === null && places.away === null);

/**
 * The places a window works in: this machine, and the projects the person was given on each server.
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
          <InThisWindow />
        ) : (
          <Button
            aria-label={`Open ${thisMachine(platform)}`}
            disabled={places.leaving}
            onClick={() => props.open(null)}
          >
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
  const { origin, projects, state, busy } = server;
  const host = hostOf(origin);
  const here = report.here?.origin === origin ? report.here.project : null;
  // With a problem, there is nothing to open: only where the window is still says so.
  const listed = state.is === "in" || state.is === "unknown" ? projects : [];
  const shown = listed.length > 0 ? listed : projects.filter(({ id }) => id === here);
  return (
    <PlaceCard
      icon={Server}
      title={host}
      problem={state.is === "signed-out" || state.is === "stopped" || state.is === "refused"}
      rows={shown.map(({ id, name, writes }) => (
        <li key={id} class="od-place-project">
          <span class="od-place-name" title={name}>
            {name}
          </span>
          <span class="od-place-rights">{writes ? "Can edit" : "View only"}</span>
          {id === here ? (
            <InThisWindow />
          ) : (
            <Button
              aria-label={`Open ${name}, on ${host}`}
              disabled={report.leaving}
              onClick={() => props.open({ origin, project: id })}
            >
              Open
            </Button>
          )}
        </li>
      ))}
    >
      <ServerLine server={server} />
      {state.is === "away" || state.is === "refused" ? (
        <Button aria-label={`Try ${host} now`} disabled={busy} onClick={() => props.look(origin)}>
          {busy ? "Trying…" : "Try now"}
        </Button>
      ) : state.is === "stopped" ? (
        <Button
          aria-label={`Edit the access to ${host}`}
          disabled={busy}
          onClick={() => props.askAccess(origin)}
        >
          Edit access
        </Button>
      ) : state.is === "signed-out" ? (
        <Button aria-label={`Sign in to ${host}`} onClick={() => props.askCode(origin)}>
          Sign in
        </Button>
      ) : null}
      <MenuButton
        label={`Actions on ${host}`}
        icon={Ellipsis}
        menu="od-end-menu"
        options={SERVER_ACTIONS}
        onPick={(action) => {
          if (action === "access") props.askAccess(origin);
          else if (action === "copy") props.copy({ origin });
          else if (action === "remove") props.askRemove(origin);
        }}
      />
    </PlaceCard>
  );
}

const SERVER_ACTIONS = [
  { value: "access", label: "Cloudflare Access…", icon: Shield },
  { value: "copy", label: "Copy address", icon: Copy },
  { value: "remove", label: "Remove server…", icon: Trash2, starts: true, danger: true },
];

/** How the server is, in one line. */
function ServerLine({ server: { state, projects } }: { server: ServerEntry }) {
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
        <PlaceLine icon={CircleAlert} problem>
          Your access ended. Sign in with a new code to go on.
        </PlaceLine>
      );
    case "away":
      return (
        <PlaceLine icon={RefreshCw}>Does not answer. It is tried again automatically.</PlaceLine>
      );
    case "stopped":
      return (
        <PlaceLine icon={CircleAlert} problem>
          Cloudflare Access did not let this app in.
        </PlaceLine>
      );
    case "refused":
      return (
        <PlaceLine icon={CircleAlert} problem>
          {state.message}
        </PlaceLine>
      );
  }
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
  rows?: readonly ComponentChildren[];
  children: [ComponentChildren, ...ComponentChildren[]];
}) {
  const [line, ...controls] = props.children;
  const { rows = [] } = props;
  return (
    <section class="od-settings-card od-place" aria-label={props.title}>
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

function InThisWindow() {
  return (
    <span class="od-place-here">
      <Icon of={Check} size={16} />
      In this window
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
      <PlaceLine>From source, for now: the guide has each step.</PlaceLine>
      <PlaceLine>Once a version is published, these two commands do it:</PlaceLine>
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

/** What ends on this machine when its window goes to `project`. */
export function OpenPlaceDialog(props: {
  project: string;
  /** The names of the designs open. */
  open: readonly string[];
  /** The agents of this machine lose their server with the window. */
  ends: boolean;
  platform: Platform;
  confirm(): void;
  close(): void;
}) {
  const { project, open, platform } = props;
  const machine = thisMachine(platform);
  return (
    <Dialog
      title={`Open ${project} here?`}
      icon={Server}
      width={460}
      buttons={
        <>
          <Button onClick={props.close}>Cancel</Button>
          <Button variant="primary" onClick={props.confirm}>
            Open {project}
          </Button>
        </>
      }
      close={props.close}
    >
      <ul class="od-dialog-points">
        {open.length === 0 ? null : (
          <Point icon={File}>
            {open.length === 1
              ? `${open[0]} closes in this window. It is saved on ${machine}.`
              : `${namesOf(open)} close in this window. They are saved on ${machine}.`}
          </Point>
        )}
        {props.ends ? (
          <Point icon={Laptop}>
            {`Agents connected to ${machine} stop until you open it again.`}
          </Point>
        ) : null}
      </ul>
    </Dialog>
  );
}

export function RemoveServerDialog(props: {
  origin: string;
  /** The window is on it. */
  here: boolean;
  platform: Platform;
  confirm(): void;
  close(): void;
}) {
  const machine = thisMachine(props.platform);
  return (
    <Dialog
      title={`Remove ${hostOf(props.origin)}?`}
      icon={Trash2}
      danger
      width={460}
      buttons={
        <>
          <Button onClick={props.close}>Cancel</Button>
          <Button variant="danger-fill" onClick={props.confirm}>
            Remove server
          </Button>
        </>
      }
      close={props.close}
    >
      <ul class="od-dialog-points">
        <Point icon={Laptop}>
          {`${ThisMachine(props.platform)} forgets its address and your access.`}
        </Point>
        {props.here ? (
          <Point icon={File}>{`This window goes back to the designs of ${machine}.`}</Point>
        ) : null}
        <Point icon={Server}>The designs stay on the server, for you and everyone else.</Point>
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

/** What became of the access given last: it is tried first. */
export type AccessTried = { busy: boolean; refused: string | null };

/**
 * The service token for the Cloudflare Access in front of a server. It is only sent: what is kept
 * never comes back here.
 */
export function AccessDialog(props: {
  server: ServerEntry;
  tried: ReadonlySignal<AccessTried>;
  /** It is there at the next start. */
  keeps: boolean;
  platform: Platform;
  save(clientId: string, clientSecret: string): void;
  close(): void;
}) {
  const { server, platform } = props;
  const { busy, refused } = props.tried.value;
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const ready = id.trim() !== "" && secret.trim() !== "" && !busy;
  const save = () => {
    if (ready) props.save(id.trim(), secret.trim());
  };
  // The field to correct has the keys once it is refused.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (refused !== null) root?.querySelector("input")?.focus();
  }, [refused]);
  return (
    <Dialog
      title="Cloudflare Access"
      icon={Shield}
      width={520}
      foot={
        props.keeps
          ? `It is kept encrypted on ${thisMachine(platform)}.`
          : `It is asked again at the next start: ${thisMachine(platform)} has no safe place for it.`
      }
      buttons={
        <>
          {server.access ? (
            <Button variant="danger" disabled={busy} onClick={() => props.save("", "")}>
              Forget it
            </Button>
          ) : null}
          <Button onClick={props.close}>Cancel</Button>
          <Button variant="primary" disabled={!ready} onClick={save}>
            {busy ? "Trying…" : "Save"}
          </Button>
        </>
      }
      close={props.close}
      submit={save}
    >
      <div class="od-dialog-fields" ref={setRoot}>
        <p>
          {`The app cannot open the sign-in page in front of ${hostOf(server.origin)}, so it sends a service token instead.`}
          {server.access ? " One is given already: another replaces it." : ""}
        </p>
        <DialogField label="Client ID">
          <TextInput
            autocomplete="off"
            spellcheck={false}
            disabled={busy}
            value={id}
            onInput={(event) => setId((event.currentTarget as HTMLInputElement).value)}
          />
        </DialogField>
        <DialogField label="Client secret">
          <TextInput
            type="password"
            autocomplete="off"
            spellcheck={false}
            disabled={busy}
            value={secret}
            onInput={(event) => setSecret((event.currentTarget as HTMLInputElement).value)}
          />
        </DialogField>
        <p class="od-dialog-problem" role="alert">
          {refused}
        </p>
      </div>
    </Dialog>
  );
}
