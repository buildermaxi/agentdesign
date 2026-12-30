/** @jsxImportSource preact */
import {
  type AgentClient,
  type AgentRead,
  type AgentSetup,
  firstRequest,
  type SetupMiss,
  type SetupText,
} from "@opendesign/core";
import { Check, CircleCheck, Copy } from "lucide-preact";
import { useRef } from "preact/hooks";
import { toolWords } from "./agent-words.ts";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";

/**
 * The client being connected (#32), in the dialog that gives its snippet and in Settings → MCP: what
 * to ask it first, and what is known of it, until it has read the design. It moves nothing on the canvas.
 */
export type SetupActions = {
  /** Copies what to ask the agent of `client` first. */
  copy(client: AgentClient): void;
  /** `agent`, which read the design, is the one connected; `null`: it is followed no more. */
  end(agent: string | null): void;
  /** Goes to Home for the design it is to read. */
  choose(): void;
};

/** The last text copied, or that could not be. */
export type CopiedText = { client: AgentClient; form: SetupText; ok: boolean };

export const CLIENTS: Readonly<Record<AgentClient, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  other: "Other",
};

export function SetupCard(props: {
  setup: AgentSetup;
  copied: CopiedText | null;
  actions: SetupActions;
}) {
  const { setup, copied, actions } = props;
  const { client, project, design, read } = setup;
  const card = useRef<HTMLElement>(null);
  /** What was pressed goes with what it ended: the keys stay in the dialog or the screen around it. */
  const end = (agent: string | null) => {
    card.current?.closest<HTMLElement>(".od-dialog, .od-settings")?.focus();
    actions.end(agent);
  };
  return (
    <section
      ref={card}
      class="od-setup"
      aria-label="Agent being connected"
      data-state={read ? "done" : "waiting"}
    >
      <p class="od-setup-title" role="status">
        {read === null ? (
          `Connecting ${nameOf(client)}`
        ) : (
          <>
            <Icon of={CircleCheck} />
            {`${read.agent} has read ${design?.name ?? "the design"}`}
          </>
        )}
      </p>
      {read === null ? (
        <Waiting {...{ setup, copied, actions, end }} />
      ) : (
        <dl class="od-setup-facts">
          <dt>Agent</dt>
          <dd>{read.agent}</dd>
          <dt>Project</dt>
          <dd>{project}</dd>
          <dt>File</dt>
          <dd title={design?.path}>{design?.name ?? "Closed since"}</dd>
          <dt>Read</dt>
          <dd>
            <time dateTime={read.time}>{new Date(read.time).toLocaleString()}</time>
          </dd>
        </dl>
      )}
      <div class="od-setup-actions">
        <Button quiet onClick={() => end(null)}>
          {read === null ? "Skip" : "Dismiss"}
        </Button>
      </div>
    </section>
  );
}

/** How a sentence says it. */
const nameOf = (client: AgentClient) => (client === "other" ? "the agent" : CLIENTS[client]);

function Waiting(props: {
  setup: AgentSetup;
  copied: CopiedText | null;
  actions: SetupActions;
  end(agent: string): void;
}) {
  const { setup, copied, actions, end } = props;
  const { client, design, candidates, missed, tells } = setup;
  if (design === null) {
    return (
      <>
        <p class="od-agents-note">
          Open the design it should read first: this goes on once it shows.
        </p>
        <div>
          <Button onClick={actions.choose}>Choose a design</Button>
        </div>
      </>
    );
  }
  const done = copied?.client === client && copied.form === "request" ? copied : null;
  return (
    <>
      {candidates.length === 0 ? null : (
        <>
          <p class="od-agents-note">
            {`${design.name} was read since. Is this the agent you are connecting?`}
          </p>
          <ul class="od-setup-reads" aria-label="Agents that read it">
            {candidates.map((each) => (
              <CandidateRow key={each.agent} read={each} pick={() => end(each.agent)} />
            ))}
          </ul>
        </>
      )}
      <p class="od-agents-note" role="status">
        {!tells
          ? "This server is of a version that does not say what agents read: compare the answer with your canvas."
          : candidates.length > 0
            ? ""
            : missed === null
              ? `Waiting for its first read of ${design.name}.`
              : missText(missed, design.name)}
      </p>
      <p class="od-agents-note">{`Start a new session of ${nameOf(client)}, then ask it:`}</p>
      <div class="od-connect-snippet">
        <pre>{firstRequest(design)}</pre>
        <Button
          quiet
          icon={done?.ok === true ? Check : Copy}
          aria-label="Copy what to ask it"
          onClick={() => actions.copy(client)}
        >
          {done === null ? "Copy" : done.ok ? "Copied" : "Not copied"}
        </Button>
      </div>
    </>
  );
}

function CandidateRow({ read, pick }: { read: AgentRead; pick(): void }) {
  const { agent, tool, time } = read;
  return (
    <li>
      <span class="od-agents-who">
        <span class="od-agents-name" title={agent}>
          {agent}
        </span>
        <span class="od-agents-detail">
          {`${toolWords(tool, false) ?? tool}, ${new Date(time).toLocaleTimeString()}`}
        </span>
      </span>
      <Button aria-label={`Yes, it is ${agent}`} onClick={pick}>
        Yes, it is
      </Button>
    </li>
  );
}

/** What an agent did that is no read of the design `name`. */
function missText(missed: SetupMiss, name: string): string {
  const { agent } = missed;
  if (missed.kind === "called")
    return `${agent} is connected, and has read nothing of ${name} yet.`;
  if (missed.kind === "failed") return `A call of ${agent} failed: ${missed.message}`;
  return `${agent} read ${missed.name ?? "another design"}, not ${name}: give it the file below.`;
}
