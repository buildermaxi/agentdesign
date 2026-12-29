/** @jsxImportSource preact */
import {
  actionById,
  type Appearance,
  type AppSettings,
  type Platform,
  type ProjectsReport,
  shortcutLabel,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { Settings, SlidersHorizontal } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Button } from "./controls.tsx";
import { folderLabel } from "./home.tsx";
import { Icon } from "./icon.tsx";
import { Segmented } from "./segmented.tsx";

/**
 * The Settings screen, in the place of Home or of the document shown: what the person sets for the
 * app on their machine. The main process keeps it, and takes the window back to what it showed.
 */
export type SettingsViewProps = {
  settings: ReadonlySignal<AppSettings | null>;
  /** Home's last report: the projects folder. */
  report: ReadonlySignal<ProjectsReport | null>;
  /** What the last action on that folder did, or why it was refused. */
  message: ReadonlySignal<string | null>;
  platform: Platform;
  setAppearance(appearance: Appearance): void;
  /** `null` where the designs are not in a folder of this machine. */
  chooseFolder: (() => void) | null;
  showShortcuts(): void;
};

const LOOKS: readonly { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** What the app calls the machine it is on. */
export const thisMachine = (platform: Platform) =>
  platform === "mac" ? "this Mac" : "this computer";

export function SettingsView(props: SettingsViewProps) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => root.current?.focus(), []);
  return (
    <div class="od-settings" ref={root} tabIndex={-1} aria-label="Settings">
      <nav class="od-settings-nav" aria-label="Settings">
        <h1 class="od-settings-title">Settings</h1>
        <button type="button" class="od-settings-tab" aria-current="page">
          <Icon of={SlidersHorizontal} />
          General
        </button>
      </nav>
      <main class="od-settings-content">
        <General {...props} />
      </main>
    </div>
  );
}

function General(props: SettingsViewProps) {
  const { platform, chooseFolder } = props;
  const report = props.report.value;
  const message = props.message.value;
  const [keys] = actionById("keyboard-shortcuts").shortcuts[platform];
  return (
    <SettingsSection
      title="General"
      about={`How agentdesign looks and works on ${thisMachine(platform)}.`}
    >
      <div class="od-settings-card">
        <SettingsRow title="Appearance" about="The app alone. A design keeps its own token modes.">
          <Segmented
            label="Appearance"
            segments={LOOKS}
            value={props.settings.value?.appearance ?? null}
            onPick={(value) => props.setAppearance(value as Appearance)}
          />
        </SettingsRow>
        {chooseFolder === null ? null : (
          <SettingsRow
            title="Projects folder"
            about={report === null ? "" : folderLabel(report.folder, report.home)}
            hint={report?.folder}
          >
            <Button onClick={chooseFolder}>Change…</Button>
          </SettingsRow>
        )}
        <SettingsRow
          title="Keyboard shortcuts"
          about="Every shortcut of the canvas and the window."
        >
          {keys === undefined ? null : (
            <kbd class="od-settings-keys">{shortcutLabel(keys, platform)}</kbd>
          )}
          <Button onClick={props.showShortcuts}>Show</Button>
        </SettingsRow>
      </div>
      <p class="od-settings-message" role="status">
        {message}
      </p>
    </SettingsSection>
  );
}

function SettingsSection(props: { title: string; about: string; children: ComponentChildren }) {
  return (
    <section aria-label={props.title}>
      <h2 class="od-settings-heading">{props.title}</h2>
      <p class="od-settings-about">{props.about}</p>
      {props.children}
    </section>
  );
}

/** One thing to set: what it is, and its control at the end of the line. */
function SettingsRow(props: {
  title: string;
  about: string;
  /** What the pointer over `about` says. */
  hint?: string | undefined;
  children: ComponentChildren;
}) {
  return (
    <div class="od-settings-row">
      <div class="od-settings-text">
        <h3>{props.title}</h3>
        <p title={props.hint}>{props.about}</p>
      </div>
      <div class="od-settings-control">{props.children}</div>
    </div>
  );
}

/** Opens Settings from the top bar, or leaves it. */
export function SettingsItem(props: {
  settings: ReadonlySignal<AppSettings | null>;
  platform: Platform;
  toggle(): void;
}) {
  const { title, shortcuts } = actionById("settings");
  const [keys] = shortcuts[props.platform];
  return (
    <button
      type="button"
      class="od-bar-item od-settings-item"
      aria-label={title}
      aria-pressed={props.settings.value !== null}
      title={keys === undefined ? title : `${title} (${shortcutLabel(keys, props.platform)})`}
      onClick={props.toggle}
    >
      <Icon of={Settings} size={18} />
    </button>
  );
}
