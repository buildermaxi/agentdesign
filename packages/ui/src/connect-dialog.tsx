/** @jsxImportSource preact */
import {
  AGENT_CLIENTS,
  type AgentClient,
  connectSnippet,
  type McpReport,
  SNIPPET_FORMS,
  type SnippetForm,
  TOKEN_VARIABLE,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { Check, Copy } from "lucide-preact";
import { useState } from "preact/hooks";
import { AgentAvatar } from "./agent-mark.tsx";
import { CLIENTS, type CopiedText, SetupCard, type SetupActions } from "./agent-setup.tsx";
import { Button } from "./controls.tsx";
import { Dialog } from "./dialog.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Segmented } from "./segmented.tsx";

/**
 * What a client needs to reach an MCP server, to copy, then what is known of it until it has read the
 * design (#138): a dialog, from Home, an empty page or Settings → MCP.
 */
export type ConnectDialogProps = {
  report: ReadonlySignal<McpReport | null>;
  /** The last snippet copied, or that could not be; `null` a moment after. */
  copied: ReadonlySignal<CopiedText | null>;
  setup: SetupActions;
  /** Picks the client whose snippets show: the next report has it. */
  pick(client: AgentClient): void;
  copy(client: AgentClient, form: SnippetForm): void;
  close(): void;
};

const FORMS: Readonly<Record<SnippetForm, string>> = { http: "HTTP", stdio: "stdio bridge" };

/** What to do with each client's snippets. */
const INSTRUCTIONS: Readonly<Record<AgentClient, string>> = {
  "claude-code": "Run in your terminal, in the folder you work in",
  codex: "Run in your terminal",
  cursor: "Add to ~/.cursor/mcp.json",
  other: "Give your client the address, or, if it only takes a command, the bridge.",
};

export function ConnectDialog(props: ConnectDialogProps) {
  const report = props.report.value;
  const [form, setForm] = useState<SnippetForm>("http");
  if (report === null) return null;
  const { server, client, bridge, setup } = report;
  const copied = props.copied.value;
  const done = copied?.client === client && copied.form === form ? copied : null;
  return (
    <Dialog
      title="Connect an agent"
      picture={<AgentAvatar size={38} />}
      width={560}
      foot={
        server.state === "on" ? (
          <span class="od-connect-online">
            <span class="od-place-dot" aria-hidden="true" />
            MCP server on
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
      {server.state !== "on" ? (
        <p class="od-connect-off" role="status" data-problem={server.state === "off" ? "" : null}>
          {server.message}
        </p>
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
            <pre>
              {connectSnippet(client, form, { url: server.url, bridge, remote: server.remote })}
            </pre>
            <Button
              quiet
              icon={done?.ok === true ? Check : Copy}
              aria-label={`Copy for ${CLIENTS[client]}, ${FORMS[form]}`}
              onClick={() => props.copy(client, form)}
            >
              {done === null ? "Copy" : done.ok ? "Copied" : "Not copied"}
            </Button>
          </div>
          {form === "stdio" ? (
            <p class="od-agents-note">
              The bridge runs on Node 24 or later, where the agent runs. agentdesign does not bring
              it: <code>node --version</code> says which one is there.
            </p>
          ) : null}
          {server.remote ? <TokenNote {...{ client, form }} /> : null}
          {setup?.client === client ? (
            <SetupCard setup={setup} copied={copied} actions={props.setup} />
          ) : (
            <p class="od-agents-note">{followNote(report, server.remote)}</p>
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

/** What comes after the copy. */
function followNote({ logs }: McpReport, remote: boolean): string {
  const follows = "Once it is copied, this follows the agent until it has read your design.";
  if (!remote) {
    return (
      "Keep agentdesign open: the address is of this computer, for the agents that run on it. " +
      follows
    );
  }
  return logs.length > 0
    ? follows
    : "Open a project of this server in Home first to see here when the agent has read a design.";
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
