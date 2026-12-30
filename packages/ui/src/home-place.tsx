/** @jsxImportSource preact */
import {
  type EnvironmentMark,
  environmentName,
  type PlacesReport,
  type Platform,
  type ProjectsReport,
  type RemotePlace,
} from "@opendesign/core";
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
import { folderLabel, thisMachine, ThisMachine } from "./place-names.ts";
import { timeAt } from "./time-ago.ts";

/** The places Home may list, in the app: a page in a browser is one place. */
export type HomePlaces = {
  open(place: RemotePlace | null): void;
  /** Shows the servers of the Settings. */
  settings(): void;
  /** Asks a server again, now. */
  look(origin: string): void;
  /** Asks for what lets the person in there again. */
  signIn(origin: string): void;
  /** Names an environment and pins it, `null` being this machine. */
  mark(origin: string | null, mark: EnvironmentMark): void;
};

/**
 * The folder Home lists, under its title, while this machine is all there is: once there is a server, the
 * environments are beside it (`home-nav.tsx`).
 */
export function PlaceMenu(props: {
  /** Its designs, once listed. */
  report: ProjectsReport | null;
  platform: Platform;
  go: HomePlaces;
  chooseFolder(): void;
}) {
  const { report, platform, go } = props;
  const at = report === null ? ThisMachine(platform) : folderLabel(report.folder, report.home);
  return (
    <MenuButton
      label={`Place: ${at}`}
      title={report?.folder ?? at}
      class="od-home-place"
      menu="od-place-menu"
      options={[
        { value: "this", label: ThisMachine(platform), icon: Laptop },
        { value: "folder", label: "Change the projects folder…", icon: FolderOpen },
        { value: "settings", label: "Server settings", icon: Settings, starts: true },
      ]}
      selected="this"
      onPick={(value) => {
        if (value === "folder") props.chooseFolder();
        else if (value === "settings") go.settings();
      }}
    >
      <Icon of={Folder} size={16} />
      <span class="od-home-path">{at}</span>
      <Icon of={ChevronDown} size={14} />
    </MenuButton>
  );
}

/** In the place of Home's cards while its server cannot be used, or above those it had. */
export function ServerAway(props: {
  places: PlacesReport;
  /** When the designs below were listed, ISO 8601; `null`: none are known. */
  listed: string | null;
  /** There are designs of it open. */
  open: boolean;
  platform: Platform;
  go: HomePlaces;
}) {
  const { places, listed, go } = props;
  const { away, here } = places;
  if (away === null) return null;
  const { step, message } = away;
  const server = places.servers.find(({ origin }) => origin === here?.origin);
  const isPaused = server !== undefined && server.link.paused !== null;
  const lastSeen = server?.link.lastSeen ?? null;
  const waits = (step === "network" || away.outage === true) && here !== null;
  const name = here === null ? "" : environmentName(places.servers, here.origin);
  const machine = thisMachine(props.platform);
  // The one that may help is first; an address that is no server's has none, but to leave it.
  const repair =
    here === null
      ? null
      : { label: isPaused ? "Resume" : "Try now", run: () => go.look(here.origin) };
  return (
    <section
      class="od-home-away"
      data-above={listed === null ? undefined : ""}
      role="status"
      aria-label="The server cannot be used"
    >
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
          ? `${name} is asked nothing until you resume, or agentdesign starts again.`
          : waits
            ? `${name} is tried again automatically. If it has another address now, add it in the server settings.${props.open ? " Your open designs come back by themselves." : ""}`
            : message}
      </p>
      {here === null ? null : (
        <p>
          {listed === null
            ? "Its designs show here once it is back."
            : `Below are its designs as last seen, on ${timeAt(Date.parse(listed))}. They open once it is back.`}
        </p>
      )}
      <p class="od-home-away-since">
        {[
          `Since ${timeAt(Date.parse(away.since))}`,
          // With designs below, theirs is the date that counts.
          ...(listed === null && lastSeen !== null
            ? [`Last connected ${timeAt(Date.parse(lastSeen))}`]
            : []),
        ].join(" · ")}
      </p>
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
