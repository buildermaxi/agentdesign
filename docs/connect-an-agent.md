# Connect an agent, to its first read

An agent is connected once it has **read the design you meant**. A server that is listed, or a green light in the client, only says that
something answered. So: connect it, start a new session, have it read, then have it make one change and take it back.

- [On this computer](#on-this-computer)
- [Agents that only speak stdio](#agents-that-only-speak-stdio)
- [The first read](#the-first-read)
- [Then a change, and back](#then-a-change-and-back)
- [A project on a server](#a-project-on-a-server)
- [The token of a remote project](#the-token-of-a-remote-project)
- [T3 Code](#t3-code)
- [Who sees what](#who-sees-what)
- [What is saved, and when](#what-is-saved-and-when)
- [When the service ends](#when-the-service-ends)
- [When it reads nothing, or the wrong design](#when-it-reads-nothing-or-the-wrong-design)

## On this computer

In the app, press **Connect an agent…** on Home, or in **Settings → MCP**. Pick the client and copy: the address in it is
the one this app has now, its port included. An address in `127.0.0.1` is for the agents of this computer alone. With no design open, it asks
for the one to read first, and goes on over it once you open it.

By hand, with the default port:

```sh
claude mcp add --transport http agentdesign http://127.0.0.1:7431/mcp     # Claude Code
codex mcp add agentdesign --url http://127.0.0.1:7431/mcp                 # Codex
```

```json
{ "mcpServers": { "agentdesign": { "type": "http", "url": "http://127.0.0.1:7431/mcp" } } }
```

There is no token here: what runs on this computer is trusted. A client that takes no address launches the "stdio bridge" instead, which
the same dialog gives too: [Agents that only speak stdio](#agents-that-only-speak-stdio).

With no window, [`agentdesign serve <folder>`](on-your-computer.md#without-the-app) prints its address as it starts, and an agent connects the same way.

## Agents that only speak stdio

Some clients take no address: they start a program and talk to it (stdio). `bun run mcp` is that program, the bridge. It relays to the app that
is open, or to an `agentdesign serve`: one of them must run, as for HTTP. From a clone, after `bun install`, the agent launches it with the
clone's path:

```sh
claude mcp add agentdesign -- bun run --cwd /path/to/agentdesign mcp
```

```json
{
  "mcpServers": {
    "agentdesign": { "command": "bun", "args": ["run", "--cwd", "/path/to/agentdesign", "mcp"] }
  }
}
```

With the [app installed on a Mac](on-your-computer.md#install-the-app-on-a-mac), there is no clone: the bridge is in the app, and needs
[Node](https://nodejs.org) 24 or later, which the app does not install. **Connect an agent…**, with "stdio bridge", has the whole
command to copy. For Claude Code:

```sh
claude mcp add agentdesign -- node /Applications/AgentDesign.app/Contents/Resources/app/mcp.mjs --url http://127.0.0.1:7431/mcp
```

From a clone, add `--url http://127.0.0.1:<port>/mcp` after `mcp` for another port. For a server elsewhere, `--headers <file>` gives
[the agent's token](#the-token-of-a-remote-project).

The bridge can start before the app, and never starts it: until the app is open, it lists no tools and every call answers that agentdesign is
not running. Once it is, the agent is told that the tools changed, and reads how to work with `get_guide`. If its list stays empty, restart
its session.

`bun run build` also bundles it into `dist/mcp.mjs`, which runs on Node (`node dist/mcp.mjs`).

## The first read

A client reads its servers as a session starts: **start a new one**. Then ask it what you can check with your eyes. Once a snippet is
copied, the dialog gives this request with the name and the path of the design in front, to copy too:

> With the agentdesign MCP server, look at the design "Checkout" (file: /home/ann/designs/Checkout.opendesign). Which board is selected
> there, and what size is it? If none is, name its boards. Change nothing.

Select a board first, and compare. The dialog then shows the agent, the project, the file and the time of that read, and leaves your canvas
where it is. Closed meanwhile, it goes on in Settings → MCP. What does not count, and is said as such: being listed, a call that failed, a read of another design. "Skip" ends the
wait, and copying a snippet again starts it over.

An agent names itself, and some go by another name than the client you picked, or by the one of an agent already at work. The app then shows who read the design, and you
say whether it is the one.

## Then a change, and back

> Rename that board to "Checkout (test)", then take a look at what changed. Then undo your change.

The name changes on the canvas and comes back. The agent undoes its own work alone (`undo_my_changes`), and never yours. **Edit → Undo**
takes back the last change too, whoever made it.

## A project on a server

A server has one address for agents, `https://design.example.com/mcp`, whatever its projects. An agent reaches there those its name was invited
to: one more invitation is enough for the next project, with nothing to change where the agent runs. On the server:

```sh
agentdesign invite claude --agent                   # may write
agentdesign invite reviewer --agent --read          # may only read
agentdesign invite shop-agent --agent --project Shop --days 30
```

`--project` says which project the invitation is for. The agent lists the projects it may reach and picks: name the project in your request,
or it asks you when several fit.

**A session may reach every project its agent was invited to.** What is written in one of them (a text, a comment, the notes) could mislead it into
changing another. The server keeps the projects apart, and cannot tell that a call was not what you wanted. To keep the work of a client apart,
invite another name for it, to that project alone.

It prints who the agent is and how its changes are signed, until when, **what that name may do in every project**, the commands for Claude
Code and Codex, which have no secret, and last the token, once. From a clone, `access token claude` gives the token, and the commands are these:

```sh
claude mcp add --transport http agentdesign https://design.example.com/mcp \
  --header 'Authorization: Bearer ${AGENTDESIGN_TOKEN}'
codex mcp add agentdesign --url https://design.example.com/mcp \
  --bearer-token-env-var AGENTDESIGN_TOKEN
```

The single quotes matter: with double ones the shell puts the token itself in the file. Cursor reads it as `${env:AGENTDESIGN_TOKEN}`:

```json
{
  "mcpServers": {
    "agentdesign": {
      "url": "https://design.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:AGENTDESIGN_TOKEN}" }
    }
  }
}
```

The app gives the same, whatever project it is on, and never a token: it knows only yours.

**A person's link or code is not for an agent.** `agentdesign invite Ann` signs in a browser or the app, once. Never put it in the
configuration of an MCP client: it does not work there, and whoever reads it first is Ann.

## The token of a remote project

Send it as you would a password, apart from the commands. Where the agent runs, give it to the variable without it going in the history of the shell:

```sh
read -rs AGENTDESIGN_TOKEN && export AGENTDESIGN_TOKEN      # paste it, then Enter: nothing shows
claude                                                      # from this same terminal
```

It lasts as long as that terminal. For a client that starts by itself, put it where your system keeps the secrets of a session, or in a
file only you can read that your shell profile loads. The stdio bridge reads such a file with no variable, `--headers <file>`:

```
Authorization: Bearer <token>
```

**Another name, or another token?** A name is one identity: all its tokens reach the same projects, and its changes, claims and undo are one.

| What you want | What to do |
|---|---|
| The same agent on another machine | `agentdesign invite claude --agent` again: one more token, the former still works |
| To tell two agents apart, or that one cannot undo the other's work | Another name |
| An agent that sees one project alone, or only reads | Another name, invited to that project, or with `--read` |
| To replace a token (rotation) | Invite again, start a session with the new one, have it read, then `agentdesign access revoke <ID>` the former. `invite` gives its ID |
| A token was seen by someone | `agentdesign access revoke <ID>` first, then invite again |

`agentdesign access list` has the names, their rights and their tokens, by ID: a token itself is never shown again, by anything.

## T3 Code

Its sessions run on one machine, which T3 Code calls an environment: a server of `127.0.0.1` is looked for **there**, not where you read this. In **Settings → Tools**, pick the
environment that has agentdesign, then "Add server":

- **By address**: `http://127.0.0.1:7431/mcp`, or the port that Settings → MCP shows.
- **By command**, which may start before the app does: the one "Connect an agent…" gives for "Other", as "stdio bridge".
- **A server elsewhere**: its address, and a header `Authorization` with `Bearer ${AGENTDESIGN_TOKEN}`, or the token itself marked
  **Secret**.

The same, in the `settings.json` of that environment:

```json
{
  "mcpServers": {
    "agentdesign": {
      "url": "https://design.example.com/mcp",
      "headers": { "Authorization": "Bearer ${AGENTDESIGN_TOKEN}" }
    }
  }
}
```

It gives the server to the sessions that start from then on. One whose variable is not set where T3 Code runs is left out of the session, and only
T3 Code's log says so. In the app, pick "Other": the agent goes by the name of the program behind it, such as `codex-mcp-client`,
or by none (`unnamed-agent`), and you say whether it is the one. [T3 Code's own guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/tools.md).

## Who sees what

| Where | What it shows of an agent |
|---|---|
| The app, on this computer or on an `agentdesign serve` | Settings → MCP: how to connect one, its first read and its last calls. While it works on a design, that design's canvas and tab say so. Its changes are on the canvas as they come |
| The app, on a project of a server | The same, for who may read the project too: pick the server in Settings → MCP. The agent has the name of its access, `claude#…`, whatever it says of itself |
| A browser | Its changes on the canvas as they come, its marks and its comments, and the address to copy on Home. No list of its calls: check the first read by the answer |
| An agent that may only read | The reading tools alone ([mcp.md](mcp.md)). Its first read counts; the change above is refused, as `read-only` |

## What is saved, and when

| Where the agent is connected | When a call that writes answers |
|---|---|
| The app | The change is on the canvas, and saved right after. `lastSave`, in `get_document_info`, says how that went: `ok: false`, the last changes are not on the disk |
| `agentdesign serve`, a project of a server | The change **is on the disk**. If it could not be, the call fails and nothing changed |

When a save fails on `serve` or a server, the version with the change is kept as a draft in `.opendesign-recovery`, beside the design, and the
answer says where. **Read that answer**: when the disk refuses the draft too, it is in the memory of the server alone until it can be written,
and a restart before that loses it. Past 20 drafts of one design, no other is kept. Two answers are not the same:

- **`save-failed`**: the file does not have the change.
- **`save-unknown`**, `outcome-unknown`, or no answer at all: it may have it. **Read the design before doing it again**, or it may be there twice: after a
  `save-unknown`, `open_file` first, which reads the file.

A restart ends the undo history, the checkpoints and the transactions that were not committed. Every change that was saved stays. The agent opens its file again and
reads it before it goes on.

## When the service ends

| What runs | Ends when |
|---|---|
| The app with a server of its own | Its window closes. Agents then have nothing to call |
| The app that joined an `agentdesign serve`, or a project of a server | Never by the window: the server and its agents go on |
| `agentdesign serve` | Ctrl+C, or its terminal closes |
| A server that `agentdesign up` started | `systemctl --user stop agentdesign`: it starts again with the machine |

## When it reads nothing, or the wrong design

| What happens | Why, and what to do |
|---|---|
| The agent has no agentdesign tool | The session is older than the configuration, or the app was closed when it started: open the app, then a new session |
| "agentdesign is not running, or does not answer at …" | The bridge finds nothing at that address. Compare the port with the one in Settings → MCP, and give it with `--url` |
| Refused connection, by address | The app is closed, on another port, or on another machine than the agent: `127.0.0.1` is always the agent's own |
| It is connected, and Settings → MCP does not list it | It talks to another agentdesign: a second one, on another port or in another environment. Copy the snippet again |
| `file-required` | Several designs are open, or it is on a server, and it did not say which: nothing was done. Give it the path. The request above has it |
| `invalid-path`, `unknown-project` | On a server: that name has no access to the project, or there is none. `agentdesign access list`, there. It works in the wrong one: name the project |
| `project-unavailable` | The server cannot open the project, such as one whose folder is gone. Its log says why. The others go on |
| `file-not-open` | The design is not open in that server: `open_file` with the path, then the same call |
| `no-document-open`, or no node and `viewed: false` | Nobody looks at a design there, so nothing is selected: it asks which board, or finds it by name |
| HTTP 401 | The token ended, was revoked, or was not sent: is `AGENTDESIGN_TOKEN` set in the terminal the client was started from? |
| HTTP 404 | The address is that of before a server had one for every project, or is not whole: it is `https://<your server>/mcp`. The token stays the same |
| `read-only` | It may read alone. `agentdesign access grant <name> <project> write` gives more, to all its tokens. Another invitation changes no right it has |

More on lists of tools that do not refresh, and on an access that changed: [mcp.md](mcp.md#when-the-access-or-the-server-changes).
