/** @jsxImportSource preact */
import {
  AGENT_CLIENTS,
  type AgentCall,
  type AgentClient,
  type AgentEntry,
  type AgentsReport,
  type AgentsStatus,
  connectSnippet,
  SNIPPET_FORMS,
  type SnippetForm,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { Copy, X } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { timeAgo } from "./home.tsx";
import { Section } from "./panel-section.tsx";
import { Segmented } from "./segmented.tsx";

/**
 * The Agents panel (#172): the MCP server, how to connect a client to
 * it, the clients that called a tool and their last calls. The main process says what it shows; it
 * floats at the right of what the window shows, which stays in use behind it.
 */
export type AgentsPanelProps = {
  report: ReadonlySignal<AgentsReport | null>;
  /** The last snippet copied, or that could not be; `null` a moment after. */
  copied: ReadonlySignal<CopiedSnippet | null>;
  /** Milliseconds: "5 min ago" counts from it. */
  now(): number;
  /** Picks the client whose snippets show: the next report has it. */
  pick(client: AgentClient): void;
  copy(client: AgentClient, form: SnippetForm): void;
  close(): void;
};

export type CopiedSnippet = { client: AgentClient; form: SnippetForm; ok: boolean };

/** How often the times since the last calls are read again, in milliseconds. */
const TIMES_MS = 30_000;

const CLIENTS: Readonly<Record<AgentClient, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  other: "Other",
};

const FORMS: Readonly<Record<SnippetForm, string>> = { http: "HTTP", stdio: "stdio bridge" };

/** What to do with each client's snippets. */
const INSTRUCTIONS: Readonly<Record<AgentClient, string>> = {
  "claude-code": "Run one of these in a terminal, in the folder you work in.",
  codex: "Run one of these in a terminal.",
  cursor: "Add one of these to ~/.cursor/mcp.json.",
  other: "Give your client the address, or, if it only takes a command, the bridge.",
};

/** What the top bar's item says of the server, past "Agents"; `null` while it runs. */
export function serverProblem({ server }: AgentsStatus): string | null {
  if (server.state === "on") return null;
  return server.reason === "port-taken" ? "port taken" : "off";
}

/** The top bar's item: a dot for the server, and what is wrong with it in words. */
export function AgentsItem(props: { status: ReadonlySignal<AgentsStatus | null>; toggle(): void }) {
  const status = props.status.value;
  if (status === null) return null;
  const problem = serverProblem(status);
  const { server } = status;
  return (
    <button
      type="button"
      class="od-agents-item"
      aria-expanded={status.open}
      title={server.state === "on" ? `MCP server on at ${server.url}` : server.message}
      onClick={props.toggle}
    >
      <span class="od-agents-dot" data-state={server.state} aria-hidden="true" />
      Agents
      {problem === null ? null : <span class="od-agents-problem">· {problem}</span>}
    </button>
  );
}

export function AgentsPanel(props: AgentsPanelProps) {
  const report = props.report.value;
  const [, again] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => again((count) => count + 1), TIMES_MS);
    return () => clearInterval(timer);
  }, []);
  if (report === null) return null;
  const { server, agents, calls } = report;
  return (
    <aside
      class="od-agents"
      tabIndex={-1}
      aria-label="Agents"
      onKeyDown={(event) => {
        // Its keys are its own: on one of its buttons, Enter or Delete is not the canvas's. With
        // the platform's modifier, they are the window's shortcuts.
        if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          props.close();
        }
      }}
    >
      <div class="od-agents-title">
        <h2>Agents</h2>
        <Button quiet icon={X} aria-label="Close Agents" title="Close" onClick={props.close} />
      </div>
      <div class="od-agents-content">
        {server.state === "on" ? (
          <p class="od-agents-server">
            <span class="od-agents-dot" data-state="on" aria-hidden="true" />
            <span>
              The MCP server is on at <code>{server.url}</code>
            </span>
          </p>
        ) : (
          <p class="od-agents-server od-agents-off" role="status">
            {server.message}
          </p>
        )}
        {server.state === "on" ? (
          <Connect
            at={{ url: server.url, bridge: report.bridge }}
            client={report.client}
            pick={props.pick}
            copied={props.copied.value}
            copy={props.copy}
          />
        ) : null}
        <Section id="agents-seen" title="Connected agents">
          {agents.length === 0 ? (
            <p class="od-agents-note">
              {server.state === "on"
                ? "No agent has called a tool since the app started. Connect one, then ask it to look at your design."
                : "No agent can connect while the server is off."}
            </p>
          ) : (
            <ul class="od-agents-list" aria-label="Connected agents">
              {agents.map((agent) => (
                <AgentRow key={agent.name} agent={agent} now={props.now()} />
              ))}
            </ul>
          )}
        </Section>
        <Section id="agents-activity" title="Activity">
          {calls.length === 0 ? (
            <p class="od-agents-note">The agents' tool calls show here, the newest first.</p>
          ) : (
            <ol class="od-agents-list" aria-label="Tool calls, the newest first">
              {calls.map((call) => (
                <CallRow key={call.id} call={call} />
              ))}
            </ol>
          )}
        </Section>
      </div>
    </aside>
  );
}

function Connect(props: {
  at: { url: string; bridge: string };
  client: AgentClient;
  pick(client: AgentClient): void;
  copied: CopiedSnippet | null;
  copy(client: AgentClient, form: SnippetForm): void;
}) {
  const { at, client, copied } = props;
  return (
    <Section id="agents-connect" title="Connect a client">
      <div class="od-agents-connect">
        <Segmented
          label="Client"
          value={client}
          segments={AGENT_CLIENTS.map((value) => ({ value, label: CLIENTS[value] }))}
          onPick={(value) => {
            const picked = AGENT_CLIENTS.find((each) => each === value);
            if (picked !== undefined) props.pick(picked);
          }}
        />
        <p class="od-agents-note">{INSTRUCTIONS[client]}</p>
        {SNIPPET_FORMS.map((form) => {
          const done = copied?.client === client && copied.form === form ? copied : null;
          return (
            <div key={form} class="od-agents-snippet" data-form={form}>
              <div class="od-agents-snippet-head">
                <span>{FORMS[form]}</span>
                <Button
                  quiet
                  icon={Copy}
                  aria-label={`Copy for ${CLIENTS[client]}, ${FORMS[form]}`}
                  onClick={() => props.copy(client, form)}
                >
                  {done === null ? "Copy" : done.ok ? "Copied" : "Not copied"}
                </Button>
              </div>
              <pre>{connectSnippet(client, form, at)}</pre>
            </div>
          );
        })}
        {/* Said aloud too: the button keeps its own name. */}
        <span class="od-icon-word" role="status">
          {copied === null ? "" : copied.ok ? "Copied" : "Could not copy"}
        </span>
      </div>
    </Section>
  );
}

function AgentRow({ agent, now }: { agent: AgentEntry; now: number }) {
  const { name, lastCall, document, working } = agent;
  return (
    <li class="od-agents-row">
      <div class="od-agents-line">
        <span class="od-agents-name" title={name}>
          {name}
        </span>
        <time dateTime={lastCall} title={new Date(lastCall).toLocaleString()}>
          {timeAgo(lastCall, now)}
        </time>
      </div>
      {document === null ? null : (
        <div class="od-agents-detail" title={document.path}>
          Last in {document.name}
        </div>
      )}
      {working.length === 0 ? null : (
        <div class="od-agents-detail" title={working.map(({ path }) => path).join("\n")}>
          <span class="od-agents-working" aria-hidden="true" />
          Working on {working.map((each) => each.name).join(", ")}
        </div>
      )}
    </li>
  );
}

function CallRow({ call }: { call: AgentCall }) {
  const { tool, agent, time, duration, failure } = call;
  const state = duration === null ? "running" : failure === null ? "ok" : "failed";
  return (
    <li class="od-agents-row" data-state={state}>
      <div class="od-agents-line">
        <code class="od-agents-name" title={tool}>
          {tool === "" ? "(no tool named)" : tool}
        </code>
        <span class="od-agents-outcome">
          {duration === null
            ? "running…"
            : `${failure === null ? "ok" : "failed"} · ${formatDuration(duration)}`}
        </span>
      </div>
      <div class="od-agents-line od-agents-detail">
        <span class="od-agents-name" title={agent}>
          {agent}
        </span>
        <time dateTime={time} title={new Date(time).toLocaleString()}>
          {new Date(time).toLocaleTimeString()}
        </time>
      </div>
      {failure === null ? null : (
        <div class="od-agents-failure" title={failure.message}>
          {failure.reason === null ? null : <code>{failure.reason}</code>} {failure.message}
        </div>
      )}
    </li>
  );
}

/** "0 ms", "340 ms", "1.2 s", "45 s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/** Gives the panel in `area` the keys, for the human who opened it. */
export function focusAgents(area: HTMLElement): void {
  area.querySelector<HTMLElement>(".od-agents")?.focus();
}
