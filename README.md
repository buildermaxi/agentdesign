# agentdesign

Agent-first interface design tool, close to Paper: Electron desktop app, TypeScript end to end, Chromium as the rendering engine, very capable MCP.

Working name. See [AGENTS.md](AGENTS.md) for what the product is and how it is built.

## Development

```bash
bun install
git config core.hooksPath .githooks   # once per clone
bun run check                          # format + lint + types + tests
```

Agent rules are in [AGENTS.md](AGENTS.md).

## Run the app

```bash
bun run dev                                  # opens with no document: File → New or File → Open
bun run dev -- path/to/file.opendesign       # opens that file
```

### Beside opendesign, its former version

agentdesign was named opendesign. The two can be installed and run together: agentdesign has its own port (7431, not
7421), data folder (`agentdesign`, not `Electron`), projects folder (`~/Documents/agentdesign`) and name in the agents'
configuration. Designs are still `.opendesign` files, which both open.

The images of a design are in the data folder of the app that made it, so agentdesign shows them as missing until it has a
copy. With agentdesign closed, and before it has images of its own (this replaces its index of them):

```bash
# Linux
mkdir -p ~/.config/agentdesign && cp -R ~/.config/Electron/{assets,fonts} ~/.config/agentdesign/
# Mac
cd ~/Library/Application\ Support && mkdir -p agentdesign && cp -R Electron/{assets,fonts} agentdesign/
```

## On a server, from your other devices

On a Linux machine that is always on, with [Tailscale](https://tailscale.com/download), as a normal user. The line with `sudo` lets that
user change all of Tailscale on the machine, not the address of this server alone:

```bash
curl -fsSL -o install-agentdesign.sh https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh &&
  sh install-agentdesign.sh &&
  export PATH="$HOME/.local/bin:$PATH" &&
  sudo tailscale set --operator=$USER &&
  agentdesign up
```

`up` runs it in the background, gives it a private HTTPS address, and prints a link that signs you in. Designs then open and save;
`agentdesign setup-browser` installs what the visual checks need.
**[docs/remote-access.md](docs/remote-access.md)** has what the machine needs and the rest: your own domain, more people and agents,
updates, backups. To run it from a clone instead: [docs/self-hosting.md](docs/self-hosting.md).

## Connect an agent

1. Open a design, select a board, then open **Agents**, at the end of the tab bar, and "Connect an agent": it has the exact command
   or configuration for Claude Code, Codex, Cursor or any MCP client, with the port of this app.
2. Start a **new session** of the agent, and ask it to read, which changes nothing: *"With the agentdesign MCP server, which board is
   selected in Checkout, and what size is it?"* Agents gives this request with the path of your design, and says when it was read:
   by which agent, in which project and file, and when.
3. Then a change that comes back: *"Rename that board to Checkout (test), then undo your change."*

A server that is listed proves nothing: that read does. **[docs/connect-an-agent.md](docs/connect-an-agent.md)** has each step, agents of
other machines and their tokens, T3 Code, what is saved and when, and what to do when it reads nothing or the wrong design.

While the app runs, it serves its MCP over HTTP at `http://127.0.0.1:7431/mcp` (menu **MCP → Copy MCP
URL**), and no more once its window closes. Tools write to the files open in the window, one per tab: open or create a file first (from
the menu, or with `open_file` and `create_file`). Every change shows on the canvas, is saved, and can be undone with Edit → Undo.
Images an agent places (a URL, a `data:` URL, or a local file through `add_image`) are copied into a
local library, `assets/` in the app's data folder, so a design never depends on the internet.

Claude Code:

```bash
claude mcp add --transport http agentdesign http://127.0.0.1:7431/mcp
```

Other MCP clients that take a JSON configuration:

```json
{ "mcpServers": { "agentdesign": { "type": "http", "url": "http://127.0.0.1:7431/mcp" } } }
```

If port 7431 is taken (by another agentdesign window, say), the window says so and agents cannot reach it: close the
program using the port, then restart agentdesign. If it is an `agentdesign serve` (below), the app asks whether to join it:
the window then shows that server's designs, and the server and its agents go on once the window closes. The app answers an agent
first and saves right after: `lastSave`, in `get_document_info`, says how that went.

### Agents that only speak stdio

`bun run mcp` serves MCP over stdio and relays it to the app that is open, or to an `agentdesign serve` (one of them must run, as for
HTTP). From a clone, after `bun install`, the agent launches it with the clone's path:

```bash
claude mcp add agentdesign -- bun run --cwd /path/to/agentdesign mcp
```

```json
{
  "mcpServers": {
    "agentdesign": { "command": "bun", "args": ["run", "--cwd", "/path/to/agentdesign", "mcp"] }
  }
}
```

Add `--url http://127.0.0.1:<port>/mcp` after `mcp` for another port. The bridge can start
before the app, and never starts it: until the app is open, it lists no tools and every call answers that agentdesign is
not running. Once it is, the agent is told that the tools changed, and reads how to work with `get_guide`. If its list stays empty,
restart its session. For a server elsewhere, `--headers <file>` gives the agent's token.
`bun run build` also bundles it into `dist/mcp.mjs`, which runs on Node (`node dist/mcp.mjs`).

### Without the app

The same server with no window and no Electron. It serves the designs of one folder, over HTTP on this machine only, to agents and
to a browser, where they can be edited too:

```bash
bun run install-browser                      # once: the headless Chromium of the visual checks
mkdir -p ~/designs && bun run serve ~/designs
```

A relative folder counts from the root of this repository. It prints its address, by default the app's (`http://127.0.0.1:7431/mcp`): close the app first, or pass `--port`. The app started after it can join
it. An
agent connects as above, creates or opens files of that folder, and nothing outside it. Every write is on disk
before it is answered; one that cannot be saved fails and changes nothing, and the version with it is kept in
`.opendesign-recovery`, beside the design. The app may have the same file open: neither writes over the other's
changes. Images come from the app's library, or from `--assets <folder>` (an empty folder, or a library), and
downloaded fonts from the app's, or from `--fonts <folder>`. Ctrl+C stops it. Not there yet: adding images or fonts,
and telling an agent of a missing font.

A design opens, changes and saves with no browser. What looks at one needs it (`screenshot`, `lint`, `get_computed_styles`,
`get_accessibility_tree`, `render_modes`, `render_breakpoints`): the server says as it starts whether these can run, and what to run
if not.

To watch and edit, open that address without `/mcp` (`http://127.0.0.1:7431/`) in a browser on the same machine: the
designs of the folder, each in its tab, followed live as an agent works, with the canvas and the panels of the app. One
page edits a design at a time, and another takes over with "Edit here". It cannot add images or download fonts yet, nor
create, rename or delete a design: an agent can create one.

It is for the programs of this machine: put no proxy in front of it. For agents on other machines, the same server
runs with `--remote`, gives each project to those you name, and needs Tailscale Serve or Cloudflare Tunnel on this machine, for an address with TLS:

```bash
bun run access ~/agentdesign-data project add Shop ~/designs
bun run access ~/agentdesign-data agent add claude
bun run access ~/agentdesign-data grant claude Shop write
bun run access ~/agentdesign-data token claude        # its token, shown once
bun run serve --remote ~/agentdesign-data --url https://design.example.com
```

The agent connects to `https://design.example.com/mcp`, one address for every project it is let into, with the header
`Authorization: Bearer <token>`, which its client reads from a variable:
[the token of a remote project](docs/connect-an-agent.md#the-token-of-a-remote-project). A person (`person add`) gets a link with a code that works once
(`invite <person> Shop --url https://design.example.com`): they open it in a browser, or give it to the app in Settings, Servers,
"Add server".
`bun run access ~/agentdesign-data list` shows the IDs and who may do what, and `revoke`, `deny` and `remove` take it back at once.
[docs/remote-access.md](docs/remote-access.md) does all of this with one command, `agentdesign`; [docs/self-hosting.md](docs/self-hosting.md) does it
by hand, from a clone, and has backups and the move of a project; [docs/server.md](docs/server.md#the-remote-server) says what is checked.

### Tools

[docs/mcp.md](docs/mcp.md) lists every tool, guide topic and prompt, and which of them each kind of connection gets: the app, a
folder, a remote project to write in or only to read. It also says what to do when the access changes or the server was not
running. An agent needs none of it: it is told how to work when it connects, and `get_guide` has the rest.

**Pass on the `file` you were given.** Several designs can be open. `create_file`, `open_file` and `list_files` return a `path`,
which every tool about a design takes as `file`. It still works after the person renames the design, or looks at another one:

```
create_file      { "name": "Checkout" }
              →  { "path": "/home/ann/designs/Checkout.opendesign", "pageId": "1-k3" }
create_artboard  { "file": "/home/ann/designs/Checkout.opendesign", "pageId": "1-k3",
                   "name": "Cart", "width": 390, "height": 844 }
```

**Two designs open, and no `file`:** a call that could mean either is refused, never sent to the one you happen to look at. The
answer has the choice, to call again with one of them:

```
get_tokens       {}
              →  { "error": { "reason": "file-required",
                              "files": ["/home/ann/designs/Checkout.opendesign", "/home/ann/designs/Home.opendesign"], … } }
```

**Nobody looks at the design:** there is then no selection to read, and `viewed` says so. The agent asks which node is meant, or finds
it with `find_nodes`:

```
get_selection    { "file": "/home/ann/designs/Checkout.opendesign" }
              →  { "nodes": [], "viewed": false, … }
```

**On a remote server**, a design has a reference in place of a path, used the same way. No path is taken, of either machine:

```
list_files       { "query": "checkout" }
              →  { "files": [{ "path": "opendesign://3f…/9a…/Checkout.opendesign", "name": "Checkout", … }] }
open_file        { "path": "opendesign://3f…/9a…/Checkout.opendesign" }
get_tree         { "file": "opendesign://3f…/9a…/Checkout.opendesign" }
```
