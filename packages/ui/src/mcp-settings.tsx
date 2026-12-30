/** @jsxImportSource preact */
import {
  type AgentCall,
  type AgentEntry,
  type AgentServerStatus,
  environmentName,
  type McpReport,
  type PlacesReport,
  type PlaceText,
  type Platform,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Copy,
  Laptop,
  Server,
} from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { AgentAvatar } from "./agent-mark.tsx";
import { type CopiedText, SetupCard, type SetupActions } from "./agent-setup.tsx";
import { toolWords } from "./agent-words.ts";
import { Button } from "./controls.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Icon } from "./icon.tsx";
import { PlaceCard, PlaceLine } from "./place-card.tsx";
import { ThisMachine } from "./place-names.ts";
import type { CopiedPlace } from "./servers.tsx";
import { timeAgo } from "./time-ago.ts";

/**
 * Settings → MCP (#138): the server agents connect to, its address, the agents that called it, and their
 * last calls, on demand. One server at a time: this machine's, or one elsewhere, whose one address is that of
 * all its projects. The main process says what it shows (`McpReport`).
 */
export type McpSettingsProps = {
  /** `null` until the server picked is known. */
  report: ReadonlySignal<McpReport | null>;
  places: ReadonlySignal<PlacesReport | null>;
  platform: Platform;
  copied: ReadonlySignal<CopiedPlace | null>;
  /** The last text copied of the agent being connected. */
  copiedText: ReadonlySignal<CopiedText | null>;
  setup: SetupActions;
  /** Shows another server: `null` for this machine's. */
  pick(origin: string | null): void;
  copy(what: PlaceText): void;
  /** Opens the dialog that connects one more. */
  connect(): void;
  /** Shows a server among those of the person, where its problem is dealt with. */
  showServer(origin: string): void;
  /** Milliseconds: "5 min ago" counts from it. */
  now(): number;
};

/** How often the times since the last calls are read again, in milliseconds. */
const TIMES_MS = 30_000;
/** This machine among the servers to pick from: no origin is empty. */
const HERE = "";

/** What the servers of the person are called; `null` is this machine. */
function nameOf(origin: string | null, places: PlacesReport | null, platform: Platform): string {
  return origin === null
    ? (places?.machine.label ?? ThisMachine(platform))
    : environmentName(places?.servers ?? [], origin);
}

/** Whose settings show, when there is more than one server: at the end of the section's head. */
export function McpServerPicker(props: McpSettingsProps) {
  const { platform } = props;
  const places = props.places.value;
  const report = props.report.value;
  if (places === null || places.servers.length === 0) return null;
  return (
    <Dropdown
      label="MCP server"
      value={report === null ? null : (report.origin ?? HERE)}
      options={[
        { value: HERE, label: nameOf(null, places, platform), icon: Laptop },
        ...places.servers.map(({ origin }) => ({
          value: origin,
          label: nameOf(origin, places, platform),
          icon: Server,
        })),
      ]}
      onPick={(value) => props.pick(value === HERE ? null : value)}
    />
  );
}

export function McpSettings(props: McpSettingsProps) {
  const report = props.report.value;
  const [, again] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => again((count) => count + 1), TIMES_MS);
    return () => clearInterval(timer);
  }, []);
  if (report === null) return null;
  const { origin, server, logs, setup } = report;
  const name = nameOf(origin, props.places.value, props.platform);
  const what = { mcp: origin };
  const copied = props.copied.value;
  const own =
    typeof copied?.what === "object" && "mcp" in copied.what && copied.what.mcp === origin
      ? copied
      : null;
  const several = logs.length > 1;
  const agents = logs.flatMap((log) =>
    log.agents.map((agent) => ({ agent, project: several ? log.project : null })),
  );
  return (
    <>
      <PlaceCard
        icon={origin === null ? Laptop : Server}
        title={name}
        problem={server.state === "off"}
        rows={
          server.state === "on"
            ? [
                <li key="address" class="od-place-project od-mcp-address">
                  <span>Address</span>
                  <code class="od-place-name" title={server.url}>
                    {server.url}
                  </code>
                  <Button
                    quiet
                    icon={own?.ok === true ? Check : Copy}
                    aria-label={`Copy the MCP address of ${name}`}
                    onClick={() => props.copy(what)}
                  >
                    {own === null ? "Copy" : own.ok ? "Copied" : "Not copied"}
                  </Button>
                </li>,
              ]
            : []
        }
      >
        <StatusLine server={server} />
        {server.state === "on" ? (
          <Button variant="primary" onClick={props.connect}>
            Connect an agent…
          </Button>
        ) : origin === null ? null : (
          <Button onClick={() => props.showServer(origin)}>Show in Servers</Button>
        )}
      </PlaceCard>
      {setup === null ? null : (
        <SetupCard setup={setup} copied={props.copiedText.value} actions={props.setup} />
      )}
      <section class="od-mcp-section" aria-label="Agents">
        <h3>Agents</h3>
        {agents.length === 0 ? (
          <p class="od-agents-note">{noAgent(report)}</p>
        ) : (
          <ul class="od-settings-card od-agents-seen">
            {agents.map(({ agent, project }) => (
              <AgentRow
                key={`${project} ${agent.name}`}
                agent={agent}
                project={project}
                now={props.now()}
              />
            ))}
          </ul>
        )}
      </section>
      <CallLog logs={logs} />
      <p class="od-icon-word" role="status">
        {own === null ? "" : own.ok ? "Copied" : "Could not copy"}
      </p>
    </>
  );
}

function StatusLine({ server }: { server: AgentServerStatus }) {
  if (server.state === "off") {
    return (
      <PlaceLine icon={CircleAlert} problem>
        {server.message}
      </PlaceLine>
    );
  }
  if (server.state === "waiting") return <PlaceLine>{server.message}</PlaceLine>;
  return (
    <PlaceLine dot>
      {server.remote
        ? "MCP server on. One address for all its projects: each agent has a token of its own."
        : "MCP server on, for the agents of this computer, while agentdesign is open."}
    </PlaceLine>
  );
}

function noAgent({ server, logs }: McpReport): string {
  if (server.state === "off") return "No agent can connect while the server is off.";
  if (logs.length === 0) {
    return "Open a project of this server in Home to see here which agents called it.";
  }
  return "No agent has called a tool since the server started. Connect one, then ask it to look at a design.";
}

function AgentRow(props: { agent: AgentEntry; project: string | null; now: number }) {
  const { name, lastCall, document, working } = props.agent;
  const doing =
    working.length > 0
      ? `Editing ${working.map((each) => each.name).join(", ")}`
      : document === null
        ? null
        : `Last in ${document.name}`;
  const where = working.length > 0 ? working : document === null ? [] : [document];
  const detail = [doing, props.project].filter((each) => each !== null).join(" · ");
  return (
    <li class="od-agents-row">
      <AgentAvatar size={34} />
      <div class="od-agents-who">
        <span class="od-agents-name" title={name}>
          {name}
        </span>
        {detail === "" ? null : (
          <span
            class="od-agents-detail"
            data-working={working.length > 0 ? "" : undefined}
            title={where.map(({ path }) => path).join("\n")}
          >
            {detail}
          </span>
        )}
      </div>
      <time dateTime={lastCall} title={new Date(lastCall).toLocaleString()}>
        {timeAgo(lastCall, props.now)}
      </time>
    </li>
  );
}

/** The last calls of every project shown, the newest first: listed once asked for. */
function CallLog({ logs }: Pick<McpReport, "logs">) {
  const [open, setOpen] = useState(false);
  const calls = logs
    .flatMap(({ project, calls: own }) => own.map((call) => ({ call, project })))
    .toSorted((a, b) => Date.parse(b.call.time) - Date.parse(a.call.time) || b.call.id - a.call.id);
  if (calls.length === 0) return null;
  const failed = calls.filter(({ call }) => call.failure !== null).length;
  const several = new Set(calls.map(({ call }) => call.agent)).size > 1;
  return (
    <section class="od-mcp-section" aria-label="Recent calls">
      <h3>
        <Button
          quiet
          icon={open ? ChevronDown : ChevronRight}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Recent calls
        </Button>
        <span class="od-agents-detail">{calls.length}</span>
        {failed === 0 ? null : (
          <span class="od-agents-detail" data-problem="">
            {`${failed} failed`}
          </span>
        )}
      </h3>
      {!open ? null : (
        <ol class="od-settings-card od-agents-calls" aria-label="Tool calls, the newest first">
          {calls.map(({ call, project }) => (
            <CallRow
              key={`${project} ${call.id}`}
              call={call}
              by={[several ? call.agent : null, logs.length > 1 ? project : null]}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

/** `by`: whose it is and in which project, where the calls listed are of several. */
function CallRow({ call, by }: { call: AgentCall; by: readonly (string | null)[] }) {
  const { tool, agent, time, duration, failure } = call;
  const state = duration === null ? "running" : failure === null ? "ok" : "failed";
  const words = toolWords(tool, duration === null);
  const name = tool === "" ? "(no tool named)" : tool;
  const of = by.filter((each) => each !== null).join(" · ");
  return (
    <li
      class="od-agents-call"
      data-state={state}
      title={`${agent}, ${new Date(time).toLocaleTimeString()}`}
    >
      <span class="od-agents-state">
        {state === "running" ? (
          <span class="od-agents-running" />
        ) : (
          <Icon of={state === "ok" ? CircleCheck : CircleX} />
        )}
      </span>
      <div class="od-agents-what">
        <div class="od-agents-line">
          {words === null ? <code>{name}</code> : <span class="od-agents-words">{words}</span>}
          <span class="od-agents-outcome">
            {duration === null
              ? "Running"
              : `${failure === null ? "" : "Failed · "}${formatDuration(duration)}`}
          </span>
        </div>
        {words === null && of === "" ? null : (
          <div class="od-agents-line od-agents-detail">
            {words === null ? null : <code>{name}</code>}
            {of === "" ? null : <span class="od-agents-by">{of}</span>}
          </div>
        )}
        {failure === null ? null : (
          <div class="od-agents-failure" title={failure.message}>
            {failure.reason === null ? null : <code>{failure.reason}</code>} {failure.message}
          </div>
        )}
      </div>
    </li>
  );
}

/** "0 ms", "340 ms", "1.2 s", "45 s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}
