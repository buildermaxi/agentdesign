<p align="center">
  <img src="packages/desktop/assets/icon.svg" alt="" width="96" height="96">
</p>

<h1 align="center">AgentDesign</h1>

<p align="center">Agents first design tool</p>

<p align="center">
  <a href="#connect-your-agent">Connect your agent</a> ·
  <a href="docs/mcp.md">What agents can do</a> ·
  <a href="docs/remote-access.md">On a server</a> ·
  <a href="#where-the-rest-is">Docs</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/app-dark.webp">
    <img src="docs/images/app-light.webp" alt="The agentdesign window. Three phone screens of a sea swimming app are on the canvas, and one is marked “claude-code is editing”. On the right, a person's comment on a button, and the agent's answer that it made the change.">
  </picture>
</p>

<p align="center"><em>A person left a comment on the yellow button. The agent made the change, and answered with a question.</em></p>

Ask Claude Code, Codex or Cursor for a screen, and it draws it on a canvas in front of you. You watch, leave a comment where
something is off, and change by hand what you like.

The agent works through [MCP](https://modelcontextprotocol.io), the usual way for an agent to use another program. What it makes is
HTML with its styles written inline, kept in a file on your computer.

## What makes it different

- **The canvas is the code.** A design is HTML, drawn by Chromium, the engine of Chrome. The screen you look at is the code you get: ask
  the agent for it as HTML, React or Tailwind.
- **The agent is told what went wrong.** When part of what it writes is refused, the answer says which part and why. It can also look
  at a picture of its work, and check it for cut text, weak contrast or a narrow screen.
- **Every change has an author, and can be undone.** You can undo what an agent did for one comment. An agent can take back its own
  work, and not yours.
- **Your designs are files of yours.** Each is one `.opendesign` file, which is JSON, in `Documents/agentdesign` unless you choose
  another folder. The images and fonts it uses are copied to your computer too. There is no account to make and no cloud.

It is young. It has no reusable components, no clickable prototypes and no hover states, and two people cannot edit one design at the
same time.

## Try it

### On your computer

**On a Mac**, download the app, from version 0.3.0 on: for an
[Apple chip](https://github.com/buildermaxi/agentdesign/releases/latest/download/AgentDesign-macos-arm64.dmg) (M1 or later) or an
[Intel one](https://github.com/buildermaxi/agentdesign/releases/latest/download/AgentDesign-macos-x64.dmg). Apple menu → About This Mac
says which you have. Open the file, drag **AgentDesign** to **Applications**, then open it from there.

**The first time, macOS refuses to open it**, because Apple has not checked this app. It says that it could not verify that
AgentDesign is free of malware. To open it all the same:

1. Click **Done**, and not "Move to Trash".
2. Open **System Settings → Privacy & Security**, and scroll down to **Security**.
3. Next to the line about AgentDesign, click **Open Anyway**. Confirm, with your password.

From then on, it opens as any other app. [More about this](docs/on-your-computer.md#the-first-time-on-a-mac), and how to update it.

**On Linux**, or to change its code, run it from its source, with [git](https://git-scm.com) and
[Bun](https://bun.com/docs/installation):

```bash
git clone https://github.com/buildermaxi/agentdesign.git
cd agentdesign
bun install
bun run dev
```

The first start also downloads Electron, which draws the window. If the window does not open on Ubuntu, see
[When the window does not open](docs/on-your-computer.md#when-the-window-does-not-open).

In the window:

1. Click **New file**.
2. Press <kbd>F</kbd>, then drag on the canvas. This draws an *artboard*: the frame that holds one screen. It stays selected.

Leave the window open, and [connect your agent](#connect-your-agent).

### On a Linux server

This is for designs you open in a browser from your other devices, on a machine that is always on. It needs:

- Debian 13, or Ubuntu 24.04 or later, with systemd, on x64 or arm64, and 2 GB of memory.
- [Tailscale](https://tailscale.com/download), a private network between your devices, on the server and on each of them. In its
  [DNS settings](https://login.tailscale.com/admin/dns), turn on MagicDNS and HTTPS Certificates.

Then, as a normal user and not `root`:

```bash
curl -fsSL -o install-agentdesign.sh https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh &&
  sh install-agentdesign.sh &&
  export PATH="$HOME/.local/bin:$PATH" &&
  sudo tailscale set --operator=$USER &&
  agentdesign up
```

The line with `sudo` lets your user change all of Tailscale on that machine, not only this address. `up` starts the server in the
background, gives it a private HTTPS address, and prints a link that signs you in.

Then, on the server:

- `agentdesign setup-browser` installs what an agent needs to see its work, and asks for your password. Designs open and save without it.
- `agentdesign invite claude --agent` prints how to connect an agent, and its token.

[docs/remote-access.md](docs/remote-access.md) has each step, a domain of your own instead of Tailscale, more people, updates and backups.

## Connect your agent

This is for an agent on the same computer as the app, with the app open.

**1. Add agentdesign to it.** For Claude Code, in another terminal, in the folder you work in:

```bash
claude mcp add --transport http agentdesign http://127.0.0.1:7431/mcp
```

For Codex:

```bash
codex mcp add agentdesign --url http://127.0.0.1:7431/mcp
```

For Cursor (`~/.cursor/mcp.json`), and others that take a JSON configuration:

```json
{ "mcpServers": { "agentdesign": { "type": "http", "url": "http://127.0.0.1:7431/mcp" } } }
```

The app has these to copy too, with its own address: **Connect an agent…** on Home, or in **Settings → MCP**.

**2. Start a new session of the agent**, in that same folder, and ask it:

> With the agentdesign MCP server, which artboard is selected, and what size is it? Change nothing.

It should answer with the name and the size you see on the canvas. Your agent is connected.

**3. Ask it for something:**

> Design a sign-up screen for a sea swimming club in that artboard, at the size of a phone.

It shows on the canvas as it is made. To ask for a change, press <kbd>C</kbd>, click on what is off and write. Then tell the agent to look
at your comments. To use the screen in your project, ask the agent for its HTML, React or Tailwind code.

If it reads nothing, or the wrong design: [docs/connect-an-agent.md](docs/connect-an-agent.md#when-it-reads-nothing-or-the-wrong-design).

## Where the rest is

| Document | For |
|---|---|
| [On your computer](docs/on-your-computer.md) | who runs the app: its files, its port, designs with no window, the move from opendesign, its former name |
| [Connect an agent](docs/connect-an-agent.md) | who connects one, here or to a server: each client, tokens, what is saved and when, what to do when it fails |
| [The MCP](docs/mcp.md) | who wants to know what an agent can do: every tool, and how a call names its design |
| [On a server, from your other devices](docs/remote-access.md) | who sets a server up with the install script |
| [Running a server by hand](docs/self-hosting.md) | who would rather run it from a clone, as a service of the system |
| [The server: who owns what](docs/server.md) | who changes the code of the server |
| [Editing a design that lives elsewhere](docs/shared-editing.md) | who changes the code of the editor |

## Development

```bash
bun install
git config core.hooksPath .githooks   # once per clone
bun run check                         # format, lint, types and tests
```

It is an Electron app, in TypeScript from end to end. [AGENTS.md](AGENTS.md) says what the product is, how the code is laid out and the
rules to follow, for people and agents alike.
