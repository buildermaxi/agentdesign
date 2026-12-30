/** @jsxImportSource preact */
import {
  type EnvironmentMark,
  MAX_LABEL_LENGTH,
  type PlacesReport,
  type Platform,
  readLabel,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  ChevronDown,
  CirclePlay,
  Ellipsis,
  Folder,
  FolderOpen,
  Laptop,
  LogIn,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Server,
  Settings,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import {
  type Environment,
  environmentsOf,
  hasEnvironments,
  isPlace,
  isSignedOut,
  placeTitle,
} from "./environments.ts";
import type { HomePlaces } from "./home-place.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { hostOf } from "./place-names.ts";
import type { Option } from "./popup.tsx";
import { RenameField } from "./rename-field.tsx";
import { isOnThisMachine } from "./servers.tsx";

export type HomeNavProps = {
  places: ReadonlySignal<PlacesReport | null>;
  platform: Platform;
  go: HomePlaces;
  /** Of this machine, while Home lists it. */
  chooseFolder(): void;
};

/**
 * Home, with the environments of the person beside what it lists once there is a server (#108): they stay as
 * Home goes from one to another.
 */
export function HomeFrame(props: { nav: HomeNavProps | null; children: ComponentChildren }) {
  const { nav } = props;
  const places = nav?.places.value ?? null;
  return (
    <>
      {nav !== null && places !== null && hasEnvironments(places) ? (
        <EnvironmentNav {...nav} report={places} />
      ) : null}
      <div class="od-home-area">{props.children}</div>
    </>
  );
}

function EnvironmentNav(props: HomeNavProps & { report: PlacesReport }) {
  const { report, platform, go } = props;
  /** In a narrow window, where the list is behind a button. */
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const environments = environmentsOf(report, platform);
  const { here } = report;
  const isLocal = isOnThisMachine(report);
  const shown = environments.find(({ origin }) => origin === (here?.origin ?? null));
  const project = shown?.projects.find(({ id }) => id === here?.project)?.name ?? here?.name;
  const pick = (place: Parameters<HomePlaces["open"]>[0]) => {
    if (open) {
      setOpen(false);
      toggle.current?.focus();
    }
    if (place === null ? !isLocal : !isPlace(place, here)) go.open(place);
  };
  return (
    <nav
      class="od-env-nav"
      aria-label="Environments"
      data-open={open ? "" : undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open || event.defaultPrevented) return;
        event.preventDefault();
        setOpen(false);
        toggle.current?.focus();
      }}
    >
      <button
        ref={toggle}
        type="button"
        class="od-env-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon of={here === null ? Laptop : Server} size={16} />
        <span class="od-env-label">
          {!isLocal && here === null
            ? "No server"
            : placeTitle(shown?.name ?? "", here === null ? null : (project ?? "A project"))}
        </span>
        <Icon of={ChevronDown} size={14} />
      </button>
      <ul class="od-env-list">
        {environments.map((environment) => (
          <EnvironmentItem
            key={environment.origin ?? ""}
            environment={environment}
            go={go}
            chooseFolder={isLocal ? props.chooseFolder : null}
          >
            {environment.origin === null ? (
              <ProjectRow name="Projects folder" writes current={isLocal} open={() => pick(null)} />
            ) : (
              environment.projects.map(({ id, name, writes }) => {
                const place = { origin: environment.origin!, project: id };
                return (
                  <ProjectRow
                    key={id}
                    name={name}
                    writes={writes}
                    current={isPlace(place, here)}
                    open={() => pick(place)}
                  />
                );
              })
            )}
          </EnvironmentItem>
        ))}
      </ul>
    </nav>
  );
}

function ProjectRow(props: { name: string; writes: boolean; current: boolean; open(): void }) {
  return (
    <li>
      <button
        type="button"
        class="od-env-project"
        aria-current={props.current ? "page" : undefined}
        title={props.name}
        onClick={props.open}
      >
        <Icon of={Folder} size={16} />
        <span class="od-env-label">{props.name}</span>
        {props.writes ? null : <span class="od-env-hint">View only</span>}
      </button>
    </li>
  );
}

type EnvironmentAction = "rename" | "pin" | "folder" | "look" | "sign-in" | "settings";

function EnvironmentItem(props: {
  environment: Environment;
  go: HomePlaces;
  chooseFolder: (() => void) | null;
  children: ComponentChildren;
}) {
  const { environment, go } = props;
  const { origin, name, label, pinned, availability, projects } = environment;
  const [renaming, setRenaming] = useState(false);
  const root = useRef<HTMLLIElement>(null);
  /** The keys go back to the menu that opened the field, unless they left it for something else. */
  const close = () => {
    const hasKeys = root.current?.contains(root.current.ownerDocument.activeElement) === true;
    setRenaming(false);
    if (!hasKeys) return;
    root.current?.querySelector<HTMLElement>(".od-env-head .od-ui-button")?.focus();
  };
  const mark = (next: Partial<EnvironmentMark>) => go.mark(origin, { label, pinned, ...next });
  const isOut = isSignedOut(availability);
  const options: (Option & { value: EnvironmentAction })[] = [];
  if (environment.kept) {
    // Neither is of the server: another device of the person has its own.
    options.push(
      { value: "rename", label: "Rename…", icon: Pencil, group: "On this device" },
      { value: "pin", label: pinned ? "Unpin" : "Pin to the top", icon: pinned ? PinOff : Pin },
    );
  }
  if (origin === null && props.chooseFolder !== null) {
    options.push({
      value: "folder",
      label: "Change the projects folder…",
      icon: FolderOpen,
      starts: true,
    });
  }
  if (origin !== null) {
    if (isOut) options.push({ value: "sign-in", label: "Sign in…", icon: LogIn, starts: true });
    else if (availability.is === "paused")
      options.push({ value: "look", label: "Resume", icon: CirclePlay, starts: true });
    else options.push({ value: "look", label: "Try now", icon: RefreshCw, starts: true });
    options.push({ value: "settings", label: "Server settings", icon: Settings });
  }
  const act: Readonly<Record<EnvironmentAction, () => void>> = {
    rename: () => setRenaming(true),
    pin: () => mark({ pinned: !pinned }),
    folder: () => props.chooseFolder?.(),
    look: () => origin !== null && go.look(origin),
    "sign-in": () => origin !== null && go.signIn(origin),
    settings: go.settings,
  };
  return (
    <li class="od-env" ref={root}>
      <div class="od-env-head">
        <Icon of={origin === null ? Laptop : Server} size={16} />
        <div class="od-env-text">
          {renaming ? (
            <RenameField
              name={label ?? name}
              maxLength={MAX_LABEL_LENGTH}
              onDone={(text) => {
                // Left blank, it has the name everyone knows.
                const read = readLabel(text.replaceAll(/\s+/g, " "));
                if (read !== undefined) mark({ label: read });
                close();
              }}
              onCancel={close}
            />
          ) : (
            <h2 class="od-env-name" title={origin === null ? name : hostOf(origin)}>
              <span class="od-env-label">{name}</span>
              {pinned ? <Icon of={Pin} size={12} label="Pinned" /> : null}
            </h2>
          )}
          {origin !== null && label !== null ? <p class="od-env-line">{hostOf(origin)}</p> : null}
          <p class="od-env-line" data-state={availability.is}>
            <span class="od-env-dot" />
            <span>{availability.text}</span>
          </p>
        </div>
        <MenuButton
          label={`Actions for ${name}`}
          icon={Ellipsis}
          options={options}
          onPick={(value) => act[value as EnvironmentAction]()}
        />
      </div>
      {isOut && origin !== null ? (
        <div class="od-env-sign-in">
          <Button onClick={() => go.signIn(origin)}>Sign in…</Button>
        </div>
      ) : origin !== null && projects.length === 0 ? (
        <p class="od-env-line od-env-none">
          {availability.is === "available" ? "No project for you there" : "No project known yet"}
        </p>
      ) : (
        <ul class="od-env-projects" aria-label={`Projects of ${name}`}>
          {props.children}
        </ul>
      )}
    </li>
  );
}
