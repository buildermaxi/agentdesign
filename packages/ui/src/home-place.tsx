/** @jsxImportSource preact */
import type { PlacesReport, Platform, ProjectsReport, RemotePlace } from "@opendesign/core";
import {
  ChevronDown,
  CirclePause,
  Folder,
  FolderOpen,
  Laptop,
  RefreshCw,
  Server,
  Settings,
} from "lucide-preact";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { folderLabel, hostOf, thisMachine, ThisMachine } from "./place-names.ts";
import type { Option } from "./popup.tsx";
import { isOnThisMachine } from "./servers.tsx";
import { timeAt } from "./time-ago.ts";

/** The places Home may list, in the app: a page in a browser is one place. */
export type HomePlaces = {
  open(place: RemotePlace | null): void;
  /** Shows the servers of the Settings. */
  settings(): void;
  /** Asks a server again, now. */
  look(origin: string): void;
};

const valueOf = (place: RemotePlace) => `${place.origin}/projects/${place.project}`;

/** The place Home lists, under its title: it opens the menu of the others. */
export function PlaceMenu(props: {
  places: PlacesReport;
  /** Its designs, once listed. */
  report: ProjectsReport | null;
  platform: Platform;
  go: HomePlaces;
  chooseFolder(): void;
}) {
  const { places, report, platform, go } = props;
  const { here } = places;
  const local = isOnThisMachine(places);
  const others = new Map<string, RemotePlace>();
  const options: Option[] = [{ value: "this", label: ThisMachine(platform), icon: Laptop }];
  if (local) {
    options.push({ value: "folder", label: "Change the projects folder…", icon: FolderOpen });
  }
  let starts = true;
  for (const { origin, projects } of places.servers) {
    for (const [index, { id, name, writes }] of projects.entries()) {
      const place = { origin, project: id };
      others.set(valueOf(place), place);
      options.push({
        value: valueOf(place),
        label: name,
        icon: Folder,
        ...(writes ? {} : { hint: "View only" }),
        ...(index === 0 ? { group: hostOf(origin), starts } : {}),
      });
      starts = false;
    }
  }
  options.push({ value: "settings", label: "Server settings", icon: Settings, starts: true });
  const at =
    here === null
      ? local && report !== null
        ? folderLabel(report.folder, report.home)
        : local
          ? ThisMachine(platform)
          : "No server"
      : hostOf(here.origin);
  return (
    <MenuButton
      label={`Place: ${at}`}
      title={local ? (report?.folder ?? at) : at}
      class="od-home-place"
      menu="od-place-menu"
      options={options}
      selected={local ? "this" : here === null ? null : valueOf(here)}
      onPick={(value) => {
        if (value === "folder") props.chooseFolder();
        else if (value === "settings") go.settings();
        else if (value === "this") {
          if (!local) go.open(null);
        } else {
          const place = others.get(value);
          if (place !== undefined && (here === null || value !== valueOf(here))) go.open(place);
        }
      }}
    >
      <Icon of={local ? Folder : Server} size={16} />
      <span class="od-home-path">{at}</span>
      <Icon of={ChevronDown} size={14} />
    </MenuButton>
  );
}

/** In the place of Home's cards while its server cannot be used. */
export function ServerAway(props: {
  places: PlacesReport;
  /** There are designs of it open. */
  open: boolean;
  platform: Platform;
  go: HomePlaces;
}) {
  const { places, go } = props;
  const { away, here } = places;
  if (away === null) return null;
  const { step, message } = away;
  const isPaused =
    here !== null &&
    places.servers.some(({ origin, link }) => origin === here.origin && link.paused !== null);
  const waits = (step === "network" || away.outage === true) && here !== null;
  const machine = thisMachine(props.platform);
  // The one that may help is first; an address that is no server's has none, but to leave it.
  const repair =
    here === null
      ? null
      : { label: isPaused ? "Resume" : "Try now", run: () => go.look(here.origin) };
  return (
    <section class="od-home-away" role="status" aria-label="The server cannot be used">
      <span class="od-place-icon">
        <Icon of={isPaused ? CirclePause : waits ? RefreshCw : Server} size={20} />
      </span>
      <h2>
        {isPaused
          ? "Reconnecting is paused"
          : waits
            ? "The server does not answer"
            : step === "edge"
              ? "Another sign-in page is in front of the server"
              : "The server cannot be used"}
      </h2>
      <p>
        {isPaused
          ? `${hostOf(here.origin)} is asked nothing until you resume, or agentdesign starts again.`
          : waits
            ? `${hostOf(here.origin)} is tried again automatically. If it has another address now, add it in the server settings.${props.open ? " Your open designs come back by themselves." : ""}`
            : message}
      </p>
      <p class="od-home-away-since">Since {timeAt(Date.parse(away.since))}</p>
      <div class="od-home-buttons">
        <Button variant={repair === null ? "primary" : "normal"} onClick={() => go.open(null)}>
          Work on {machine}
        </Button>
        {repair === null ? null : (
          <Button variant="primary" onClick={repair.run}>
            {repair.label}
          </Button>
        )}
      </div>
    </section>
  );
}
