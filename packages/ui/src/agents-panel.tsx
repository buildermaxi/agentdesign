/** @jsxImportSource preact */
import {
  AGENT_CLIENTS,
  type AgentCall,
  type AgentClient,
  type AgentEntry,
  type AgentServerStatus,
  type AgentsReport,
  type AgentsStatus,
  connectSnippet,
  isRemoteServer,
  SNIPPET_FORMS,
  type SnippetForm,
  TOKEN_VARIABLE,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { Check, ChevronDown, CircleCheck, CircleX, Copy, Plus, X } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { AgentAvatar, AgentMark } from "./agent-mark.tsx";
import { AgentReview, type ReviewedDesign } from "./agent-review.tsx";
import { CLIENTS, type CopiedText, SetupCard, type SetupActions } from "./agent-setup.tsx";
import { toolWords } from "./agent-words.ts";
import { AwaySection } from "./away-card.tsx";
import { Button } from "./controls.tsx";
import { Dialog } from "./dialog.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Icon } from "./icon.tsx";
import { Segmented } from "./segmented.tsx";
import { timeAgo } from "./time-ago.ts";

/**
 * The Agents panel (#172): the clients that called a tool, their last calls, and the MCP server. The
 * main process says what it shows; it floats at the right of what the window shows, which stays in
 * use behind it. How to connect a client is a dialog of its own (`ConnectDialog`).
 */
export type AgentsPanelProps = {
  report: ReadonlySignal<AgentsReport | null>;
  /** The design shown behind it; `null` over Home. */
  design: ReadonlySignal<ReviewedDesign | null>;
  /** Milliseconds: "5 min ago" counts from it. */
  now(): number;
  /** Opens the dialog that connects one more. */
  connect(): void;
  copied: ReadonlySignal<CopiedText | null>;
  setup: SetupActions;
  close(): void;
};

export type ConnectDialogProps = {
  report: ReadonlySignal<AgentsReport | null>;
  /** The last snippet copied, or that could not be; `null` a moment after. */
  copied: ReadonlySignal<CopiedText | null>;
  setup: SetupActions;
  /** Picks the client whose snippets show: the next report has it. */
  pick(client: AgentClient): void;
  copy(client: AgentClient, form: SnippetForm): void;
  close(): void;
};

/** How often the times since the last calls are read again, in milliseconds. */
const TIMES_MS = 30_000;

const FORMS: Readonly<Record<SnippetForm, string>> = { http: "HTTP", stdio: "stdio bridge" };

/** What to do with each client's snippets. */
const INSTRUCTIONS: Readonly<Record<AgentClient, string>> = {
  "claude-code": "Run in your terminal, in the folder you work in",
  codex: "Run in your terminal",
  cursor: "Add to ~/.cursor/mcp.json",
  other: "Give your client the address, or, if it only takes a command, the bridge.",
};

/** What the top bar's item says of the server, past "Agents"; `null` while it runs. */
export function serverProblem({ server }: AgentsStatus): string | null {
  if (server.state === "on") return null;
  return server.reason === "port-taken" ? "port taken" : "off";
}

/** The top bar's item: a dot for the server, and what is wrong with it in words. */
export function AgentsItem(props: {
  status: ReadonlySignal<AgentsStatus | null>;
  /** What shows is behind a question: the panel is not to be had. */
  disabled: ReadonlySignal<boolean>;
  toggle(): void;
}) {
  const status = props.status.value;
  if (status === null) return null;
  const problem = serverProblem(status);
  const { server } = status;
  return (
    <button
      type="button"
      class="od-agents-item"
      disabled={props.disabled.value}
      aria-expanded={status.open}
      title={server.state === "on" ? `MCP server on at ${server.url}` : server.message}
      onClick={props.toggle}
    >
      <AgentMark size={18} />
      Agents
      {problem === null ? null : <span class="od-agents-problem">· {problem}</span>}
      <span class="od-agents-dot" data-state={server.state} aria-hidden="true" />
      <Icon of={ChevronDown} size={14} />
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
  const { server, agents, calls, work, setup } = report;
  const design = props.design.value;
  const several = new Set(calls.map(({ agent }) => agent)).size > 1;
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
        {design === null ? null : <AwaySection design={design} />}
        {setup === null ? null : (
          <SetupCard setup={setup} copied={props.copied.value} actions={props.setup} />
        )}
        {agents.length === 0 ? (
          <p class="od-agents-note">
            {server.state === "on"
              ? "No agent has called a tool since the app started. Connect one, then ask it to look at your design."
              : "No agent can connect while the server is off."}
          </p>
        ) : (
          <ul class="od-agents-seen" aria-label="Connected agents">
            {agents.map((agent) => (
              <AgentRow key={agent.name} agent={agent} now={props.now()} />
            ))}
          </ul>
        )}
        {design === null ? null : (
          <AgentReview
            design={design}
            work={work}
            calls={calls}
            now={props.now()}
            call={(call) => <CallRow key={call.id} call={call} named={false} />}
          />
        )}
        <section class="od-agents-activity">
          <h3>Activity</h3>
          {calls.length === 0 ? (
            <p class="od-agents-note">The agents' tool calls show here, the newest first.</p>
          ) : (
            <ol class="od-agents-calls" aria-label="Tool calls, the newest first">
              {calls.map((call) => (
                <CallRow key={call.id} call={call} named={several} />
              ))}
            </ol>
          )}
        </section>
      </div>
      <footer class="od-agents-foot">
        <ServerLine server={server} />
        {server.state === "on" ? (
          <Button icon={Plus} onClick={props.connect}>
            Connect an agent
          </Button>
        ) : null}
      </footer>
    </aside>
  );
}

/** Whether the MCP server runs, and where; or why not, and what to do. */
function ServerLine({ server }: { server: AgentServerStatus }) {
  if (server.state === "off") {
    return (
      <p class="od-agents-server od-agents-off" role="status">
        {server.message}
      </p>
    );
  }
  return (
    <p class="od-agents-server">
      <span class="od-agents-online">
        <span class="od-agents-dot" data-state="on" aria-hidden="true" />
        MCP server online
      </span>
      <span class="od-agents-url">{server.url}</span>
    </p>
  );
}

/**
 * What a client needs to reach the app's MCP server, to copy: a dialog, from the Agents panel, Home
 * or an empty page.
 */
export function ConnectDialog(props: ConnectDialogProps) {
  const report = props.report.value;
  const [form, setForm] = useState<SnippetForm>("http");
  if (report === null) return null;
  const { server, client, bridge, setup } = report;
  const remote = server.state === "on" && isRemoteServer(server.url);
  const copied = props.copied.value;
  const done = copied?.client === client && copied.form === form ? copied : null;
  return (
    <Dialog
      title="Connect an agent"
      picture={<AgentAvatar size={38} />}
      width={560}
      foot={
        server.state === "on" ? (
          <span class="od-agents-online">
            <span class="od-agents-dot" data-state="on" aria-hidden="true" />
            MCP server online
          </span>
        ) : null
      }
      buttons={
        <Button data-autofocus variant="primary" onClick={props.close}>
          Done
        </Button>
      }
      close={props.close}
    >
      {server.state === "off" ? (
        <ServerLine server={server} />
      ) : (
        <div class="od-connect">
          <Segmented
            label="Client"
            value={client}
            segments={AGENT_CLIENTS.map((value) => ({ value, label: CLIENTS[value] }))}
            onPick={(value) => {
              const picked = AGENT_CLIENTS.find((each) => each === value);
              if (picked !== undefined) props.pick(picked);
            }}
          />
          <div class="od-connect-head">
            <span>{INSTRUCTIONS[client]}</span>
            <Dropdown
              label="How it connects"
              value={form}
              options={SNIPPET_FORMS.map((value) => ({ value, label: FORMS[value] }))}
              onPick={(value) => {
                const picked = SNIPPET_FORMS.find((each) => each === value);
                if (picked !== undefined) setForm(picked);
              }}
            />
          </div>
          <div class="od-connect-snippet" data-form={form}>
            <pre>{connectSnippet(client, form, { url: server.url, bridge })}</pre>
            <Button
              quiet
              icon={done?.ok === true ? Check : Copy}
              aria-label={`Copy for ${CLIENTS[client]}, ${FORMS[form]}`}
              onClick={() => props.copy(client, form)}
            >
              {done === null ? "Copy" : done.ok ? "Copied" : "Not copied"}
            </Button>
          </div>
          {remote ? <TokenNote {...{ client, form }} /> : null}
          {setup?.client === client ? (
            <SetupCard setup={setup} copied={copied} actions={props.setup} />
          ) : (
            <p class="od-agents-note">
              {remote
                ? "Once it is copied, this follows the agent until it has read your design."
                : "Keep agentdesign open: the address is of this computer, for the agents that run on it. " +
                  "Once it is copied, this follows the agent until it has read your design."}
            </p>
          )}
          {/* Said aloud too: the button keeps its own name. */}
          <span class="od-icon-word" role="status">
            {copied === null ? "" : copied.ok ? "Copied" : "Could not copy"}
          </span>
        </div>
      )}
    </Dialog>
  );
}

/** Where the token of a server elsewhere comes from, and where it goes: never in what is copied. */
function TokenNote({ client, form }: { client: AgentClient; form: SnippetForm }) {
  return (
    <p class="od-agents-note">
      The agent has a token of its own, which the server's owner gives once, with{" "}
      <code>agentdesign invite &lt;name&gt; --agent</code>. Where the agent runs, put it in{" "}
      {form === "http" ? (
        <>
          the variable <code>{TOKEN_VARIABLE}</code>
          {client === "other" ? (
            <>
              , and have the client send the header <code>Authorization: Bearer &lt;token&gt;</code>
              , the token read from it as that client writes a variable: often{" "}
              <code>{`\${${TOKEN_VARIABLE}}`}</code>
            </>
          ) : null}
        </>
      ) : (
        <>
          a file only you can read, as <code>Authorization: Bearer &lt;token&gt;</code>, and give
          that file for <code>HEADERS_FILE</code>
        </>
      )}
      . A person's link or code is not for an agent.
    </p>
  );
}

function AgentRow({ agent, now }: { agent: AgentEntry; now: number }) {
  const { name, lastCall, document, working } = agent;
  const doing =
    working.length > 0
      ? `Editing ${working.map((each) => each.name).join(", ")}`
      : document === null
        ? null
        : `Last in ${document.name}`;
  const where = working.length > 0 ? working : document === null ? [] : [document];
  return (
    <li class="od-agents-row">
      <AgentAvatar size={34} />
      <div class="od-agents-who">
        <span class="od-agents-name" title={name}>
          {name}
        </span>
        {doing === null ? null : (
          <span
            class="od-agents-detail"
            data-working={working.length > 0 ? "" : undefined}
            title={where.map(({ path }) => path).join("\n")}
          >
            {doing}
          </span>
        )}
      </div>
      <time dateTime={lastCall} title={new Date(lastCall).toLocaleString()}>
        {timeAgo(lastCall, now)}
      </time>
    </li>
  );
}

/** `named`: several agents made the calls listed, so each says whose it is. */
function CallRow({ call, named }: { call: AgentCall; named: boolean }) {
  const { tool, agent, time, duration, failure } = call;
  const state = duration === null ? "running" : failure === null ? "ok" : "failed";
  const words = toolWords(tool, duration === null);
  const name = tool === "" ? "(no tool named)" : tool;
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
        {words === null && !named ? null : (
          <div class="od-agents-line od-agents-detail">
            {words === null ? null : <code>{name}</code>}
            {named ? <span class="od-agents-by">{agent}</span> : null}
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

/** Gives the panel in `area` the keys, for the human who opened it: maybe to go through what was done. */
export function focusAgents(area: HTMLElement): void {
  const steps = area.querySelector<HTMLElement>(".od-away-section [data-goes-on]");
  (steps ?? area.querySelector<HTMLElement>(".od-agents"))?.focus();
}
