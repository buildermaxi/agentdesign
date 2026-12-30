/** @jsxImportSource preact */
import {
  actionById,
  type Appearance,
  type AppSettings,
  type Platform,
  type ProjectsReport,
  shortcutLabel,
} from "@opendesign/core";
import type { ReadonlySignal, Signal } from "@preact/signals";
import { type LucideIcon, Plug, Server, Settings, SlidersHorizontal } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { McpServerPicker, McpSettings, type McpSettingsProps } from "./mcp-settings.tsx";
import { folderLabel, thisMachine } from "./place-names.ts";
import { Segmented } from "./segmented.tsx";
import { AddServer, isOnThisMachine, Servers, type ServersProps } from "./servers.tsx";

/**
 * The Settings screen, in the place of Home or of the document shown: what the person sets for the
 * app on their machine. The main process keeps it, and takes the window back to what it showed.
 */
export type SettingsViewProps = {
  /** The one shown. */
  section: Signal<SettingsSectionId>;
  settings: ReadonlySignal<AppSettings | null>;
  /** Home's last report: the projects folder. */
  report: ReadonlySignal<ProjectsReport | null>;
  /** What the last action on that folder did, or why it was refused. */
  message: ReadonlySignal<string | null>;
  platform: Platform;
  setAppearance(appearance: Appearance): void;
  /** Of the designs of this machine. */
  chooseFolder(): void;
  showShortcuts(): void;
  servers: Omit<ServersProps, "platform">;
  mcp: Omit<McpSettingsProps, "platform">;
};

export type SettingsSectionId = "general" | "servers" | "mcp";
const SECTIONS: readonly { id: SettingsSectionId; label: string; icon: LucideIcon }[] = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "servers", label: "Servers", icon: Server },
  { id: "mcp", label: "MCP", icon: Plug },
];

const LOOKS: readonly { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function SettingsView(props: SettingsViewProps) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const asked = root.current?.querySelector<HTMLElement>("[data-asked]");
    (asked ?? root.current)?.focus();
  }, []);
  const section = props.section.value;
  const mcp = { ...props.mcp, platform: props.platform };
  return (
    <div class="od-settings" ref={root} tabIndex={-1} aria-label="Settings">
      <nav class="od-settings-nav" aria-label="Settings">
        <h1 class="od-settings-title">Settings</h1>
        {SECTIONS.map(({ id, label, icon }) => (
          <button
            key={id}
            type="button"
            class="od-settings-tab"
            aria-current={section === id ? "page" : undefined}
            onClick={() => (props.section.value = id)}
          >
            <Icon of={icon} />
            {label}
          </button>
        ))}
      </nav>
      <main class="od-settings-content">
        {section === "general" ? (
          <General {...props} />
        ) : section === "mcp" ? (
          <SettingsSection
            title="MCP"
            about="How agents reach your designs, and what they called."
            action={<McpServerPicker {...mcp} />}
          >
            <McpSettings {...mcp} />
          </SettingsSection>
        ) : (
          <SettingsSection
            title="Servers"
            about="Open designs kept on another machine, in tabs beside those of this one."
            action={
              // With none yet, their card has it.
              (props.servers.places.value?.servers.length ?? 0) === 0 ? null : (
                <AddServer add={props.servers.add} />
              )
            }
          >
            <Servers {...props.servers} platform={props.platform} />
          </SettingsSection>
        )}
      </main>
    </div>
  );
}

function General(props: SettingsViewProps) {
  const { platform } = props;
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
        {!isOnThisMachine(props.servers.places.value) ? null : (
          <SettingsRow
            title="Projects folder"
            about={report === null ? "" : folderLabel(report.folder, report.home)}
            hint={report?.folder}
          >
            <Button onClick={props.chooseFolder}>Change…</Button>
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

function SettingsSection(props: {
  title: string;
  about: string;
  /** What adds to it. */
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section aria-label={props.title}>
      <div class="od-settings-head">
        <div>
          <h2 class="od-settings-heading">{props.title}</h2>
          <p class="od-settings-about">{props.about}</p>
        </div>
        {props.action}
      </div>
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
