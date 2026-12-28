# opendesign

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

## Connect an agent

**Agents**, at the end of the tab bar, shows whether the MCP server runs, gives the exact command or configuration
to copy for Claude Code, Codex, Cursor or any MCP client, and lists the agents that called it with their last calls.

While the app runs, it serves its MCP over HTTP at `http://127.0.0.1:7421/mcp` (menu **MCP → Copy MCP
URL**). Tools write to the files open in the window, one per tab: open or create a file first (from
the menu, or with `open_file` and `create_file`). Every change shows on the canvas, is saved, and can be undone with Edit → Undo.
Images an agent places (a URL, a `data:` URL, or a local file through `add_image`) are copied into a
local library, `assets/` in the app's data folder, so a design never depends on the internet.

Claude Code:

```bash
claude mcp add --transport http opendesign http://127.0.0.1:7421/mcp
```

Other MCP clients that take a JSON configuration:

```json
{ "mcpServers": { "opendesign": { "type": "http", "url": "http://127.0.0.1:7421/mcp" } } }
```

If port 7421 is taken (by another opendesign window, say), the window says so and agents cannot reach it: close the
program using the port, then restart opendesign. If it is an `opendesign serve` (below), the app asks whether to join it:
the window then shows that server's designs, and the server and its agents go on once the window closes.

### Agents that only speak stdio

`bun run mcp` serves MCP over stdio and relays it to the app that is open (the app must run, as for
HTTP). From a clone, after `bun install`, the agent launches it with the clone's path:

```bash
claude mcp add opendesign -- bun run --cwd /path/to/opendesign mcp
```

```json
{
  "mcpServers": {
    "opendesign": { "command": "bun", "args": ["run", "--cwd", "/path/to/opendesign", "mcp"] }
  }
}
```

Add `--url http://127.0.0.1:<port>/mcp` after `mcp` for an app on another port. The bridge can start
before the app: until the app is open, it lists no tools and every call answers that opendesign is
not running; the agent is told when the tools appear. For a server elsewhere, `--headers <file>` gives the agent's token.
`bun run build` also bundles it into `dist/mcp.mjs`, which runs on Node (`node dist/mcp.mjs`).

### Without the app

An early version of the server that needs no window and no Electron. It serves the designs of one folder, over HTTP
on this machine only:

```bash
bun run install-browser                      # once: the headless Chromium that takes the screenshots
mkdir -p ~/designs && bun run serve ~/designs
```

A relative folder counts from the root of this repository. It prints its address, by default the app's (`http://127.0.0.1:7421/mcp`): close the app first, or pass `--port`. The app started after it can join
it. An
agent connects as above, creates or opens files of that folder, and nothing outside it. Every write is on disk
before it is answered; one that cannot be saved fails and changes nothing, and the version with it is kept in
`.opendesign-recovery`, beside the design. The app may have the same file open: neither writes over the other's
changes. Images come from the app's library, or from `--assets <folder>` (an empty folder, or a library), and
downloaded fonts from the app's, or from `--fonts <folder>`. Ctrl+C stops it. Not there yet: adding images or fonts,
and telling an agent of a missing font.

To watch and edit, open that address without `/mcp` (`http://127.0.0.1:7421/`) in a browser on the same machine: the
designs of the folder, each in its tab, followed live as an agent works, with the canvas and the panels of the app. One
page edits a design at a time, and another takes over with "Edit here". It cannot add images or download fonts yet, nor
create, rename or delete a design: an agent can create one.

It is for the programs of this machine: put no proxy in front of it. For agents on other machines, the same server
runs with `--remote`, gives each project to those you name, and needs a proxy with TLS on this machine:

```bash
bun run access ~/opendesign-data project add Shop ~/designs
bun run access ~/opendesign-data agent add claude
bun run access ~/opendesign-data grant claude Shop write
bun run access ~/opendesign-data token claude        # its token, shown once
bun run serve --remote ~/opendesign-data --url https://design.example.com
```

The agent connects to `https://design.example.com/projects/<project ID>/mcp` with the header
`Authorization: Bearer <token>`. A person (`person add`) opens the same address without `/mcp`, in a browser or in the app
(`bun run dev -- --join=<that address>`), and signs in with a token of their own.
`bun run access ~/opendesign-data list` shows the IDs and who may do what, and `revoke`, `deny` and `remove` take it back at once.
[docs/self-hosting.md](docs/self-hosting.md) sets it up on a server behind Tailscale or Cloudflare, with backups, upgrades and
the move of a project; `docs/server-migration.md` says what is checked, and what is not there yet.

### Tools

| Tool | Does |
|---|---|
| `get_guide` | How to work in opendesign and the exact supported CSS, or one `topic`: `workflow`, `css`, `review`, `devices`, `import` (needs no open document) |
| `get_document_info` | The open files and the one you look at, a file's pages, counts and last save, and the app's version (needs no open document) |
| `open_file`, `create_file` | Opens a `.opendesign` file, or creates one with an empty page (never over an existing file), in a tab of the window |
| `get_tree` | Pages and artboards, or one subtree, without styles |
| `find_nodes` | Searches by name, text, type, tag, style property or value, token; under a node; with a limit |
| `get_node` | One node or page, or several, with styles |
| `get_tokens` | Every design token |
| `export_html` | A node's HTML, which `insert_html` reads back identically |
| `screenshot` | An image of an artboard, a node or a region of it, rendered away from the screen and sized for a model |
| `get_computed_styles` | Nodes' boxes relative to their artboard, overflow, and computed styles, as Chrome lays them out |
| `insert_html` | Inserts HTML under a node, or in place of one (`replace`); `<od-clone node="ID">` copies a subtree, with `style`, a name and a new text as overrides |
| `set_styles` | Merges CSS declarations into nodes' inline styles |
| `set_text` | Replaces a Text node's text |
| `set_svg` | Replaces an icon's SVG markup |
| `set_node_props` | Renames, hides or locks nodes |
| `duplicate_nodes` | Copies nodes with everything inside them |
| `move_nodes` | Moves nodes under another parent or among their siblings |
| `delete_nodes` | Deletes nodes with everything inside them |
| `create_page`, `rename_page`, `move_page`, `delete_page` | Pages |
| `create_artboard` | A sized white frame at the end of a page |
| `set_token`, `delete_token` | Design tokens |
| `add_image` | Adds an image (URL, `data:` URL, local file) to the library (needs no open document) |

Several files can be open, each in a tab. Every tool about a document takes `file`, its absolute path; without it, a
call that could mean several open files is refused, so an agent never writes into the tab you happen to look at.

Every tool declares whether it is read-only, destructive or idempotent, so a client can ask for the right
permission.

Clients that show MCP prompts also get `design-review` (check the selected artboards and fix what is found) and
`port-a-screen` (rebuild a screen exported as HTML or JSX by another tool).
