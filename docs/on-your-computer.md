# agentdesign on your computer

The app, what it keeps and where, and the same designs with no window. To connect an agent to either:
[connect-an-agent.md](connect-an-agent.md). For your other devices and other people: [remote-access.md](remote-access.md).

- [Run the app](#run-the-app)
- [When the window does not open](#when-the-window-does-not-open)
- [The address agents use](#the-address-agents-use)
- [When the port is taken](#when-the-port-is-taken)
- [Without the app](#without-the-app)
- [For agents on other machines, from a clone](#for-agents-on-other-machines-from-a-clone)
- [Beside opendesign, its former version](#beside-opendesign-its-former-version)

## Run the app

From a clone, after `bun install`:

```sh
bun run dev                                  # opens with no document: File → New or File → Open
bun run dev -- path/to/file.opendesign       # opens that file
```

| What it keeps | Where |
|---|---|
| Designs, unless you say otherwise | `~/Documents/agentdesign`, one `.opendesign` file each. On a Linux that has no Documents folder, `~/agentdesign` |
| Images, downloaded fonts and settings | its data folder: `~/.config/agentdesign` on Linux, `~/Library/Application Support/agentdesign` on a Mac |

An image an agent places (a URL, a `data:` URL, or a local file through `add_image`) is copied into the library, `assets/` in the data
folder, so a design never depends on the internet.

## When the window does not open

Ubuntu 24.04 and later restrict what Chromium's sandbox needs, and the terminal then names the sandbox. This allows it until the machine
restarts:

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

It allows it to every program, not to this one alone. To keep it, put `kernel.apparmor_restrict_unprivileged_userns=0` in a file of
`/etc/sysctl.d/`. Never turn the sandbox off instead.

## The address agents use

While the app runs, it serves its MCP over HTTP at `http://127.0.0.1:7431/mcp` (menu **MCP → Copy MCP URL**), and no more once its window
closes. Tools write to the files open in the window, one per tab: open or create a file first, from the menu, or the agent does with
`open_file` and `create_file`. Every change shows on the canvas, is saved, and can be undone with Edit → Undo.

The app answers an agent first and saves right after: `lastSave`, in `get_document_info`, says how that went.

## When the port is taken

If another program has port 7431, such as another agentdesign window, the window says so and agents cannot reach it. Close the program
using the port, then restart agentdesign.

If it is an `agentdesign serve` ([below](#without-the-app)), the app asks whether to join it. The window then shows that server's designs,
and the server and its agents go on once the window closes.

## Without the app

The same server with no window and no Electron. It serves the designs of one folder, over HTTP on this machine only, to agents and to a
browser, where they can be edited too. It needs [Node](https://nodejs.org) 24 or later beside Bun. From a clone, after `bun install`:

```sh
bun run install-browser                      # once: the headless Chromium of the visual checks
mkdir -p ~/designs && bun run serve ~/designs
```

A relative folder counts from the root of the clone. It prints its address, by default the app's (`http://127.0.0.1:7431/mcp`): close the
app first, or pass `--port`. The app started after it can join it. Ctrl+C stops it.

**An agent** connects as it does to the app, and creates or opens files of that folder, and nothing outside it. Every write is on disk before
it is answered. When one cannot be saved, the call fails and the version with it is kept in `.opendesign-recovery`, beside the design, if the
disk takes it. The answer says what was kept, and whether the design may have the change all the same:
[what is saved, and when](connect-an-agent.md#what-is-saved-and-when). The app may have the same file open: neither writes over the other's changes.

**Images** come from the app's library, or from `--assets <folder>` (an empty folder, or a library), and **downloaded fonts** from the app's,
or from `--fonts <folder>`. Not there yet: adding images or fonts, and telling an agent of a missing font.

**The visual checks** are what looks at a design: `screenshot`, `lint`, `get_computed_styles`, `get_accessibility_tree`, `render_modes` and
`render_breakpoints`. They need the browser of the first line. Everything else opens, changes and saves a design without it. The server says as it starts
whether they can run, and what to run if not.

**To watch and edit**, open that address without `/mcp` (`http://127.0.0.1:7431/`) in a browser on the same machine: the designs of the
folder, each in its tab, followed live as an agent works, with the canvas and the panels of the app. One page edits a design at a time, and
another takes over with "Edit here". It cannot add images or download fonts yet, nor create, rename or delete a design: an agent can create
one.

It is for the programs of this machine: put no proxy in front of it. For other machines, there is `--remote`.

## For agents on other machines, from a clone

[remote-access.md](remote-access.md) does all of this with one command, `agentdesign`, and is where to start.
[self-hosting.md](self-hosting.md) does it by hand as a service, with backups and the move of a project. This is the least of it, to see it
run. The same server, with `--remote`, gives each project (a folder of designs) to those you name. It needs Tailscale Serve or Cloudflare
Tunnel on this machine, for [an address with TLS](self-hosting.md#an-address-tailscale-serve). It needs Node 24 too. After `bun install`:

```sh
mkdir -p ~/designs
bun run access ~/agentdesign-data project add Shop ~/designs
bun run access ~/agentdesign-data agent add claude
bun run access ~/agentdesign-data grant claude Shop write
bun run access ~/agentdesign-data token claude        # its token, shown once
bun run serve --remote ~/agentdesign-data --url https://design.example.com
```

The agent then connects with that token, which its client reads from a variable:
[a project on a server](connect-an-agent.md#a-project-on-a-server).

A person gets a link with a code that works once. They open it in a browser, or give it to the app in Settings, Servers, "Add server":

```sh
bun run access ~/agentdesign-data person add Ann
bun run access ~/agentdesign-data grant Ann Shop write
bun run access ~/agentdesign-data invite Ann Shop --url https://design.example.com
```

`bun run access ~/agentdesign-data list` shows the IDs and who may do what, and `revoke`, `deny` and `remove` take it back at once.
[server.md](server.md#the-remote-server) says what is checked.

## Beside opendesign, its former version

agentdesign was named opendesign. The two can be installed and run together: agentdesign has its own port (7431, not 7421), data folder
(`agentdesign`, not `Electron`), projects folder (`~/Documents/agentdesign`) and name in the agents' configuration. Designs are still
`.opendesign` files, which both open.

The images of a design are in the data folder of the app that made it, so agentdesign shows them as missing until it has a copy. With
agentdesign closed, and before it has images of its own (this replaces its index of them):

```bash
# Linux
mkdir -p ~/.config/agentdesign && cp -R ~/.config/Electron/{assets,fonts} ~/.config/agentdesign/
# Mac
cd ~/Library/Application\ Support && mkdir -p agentdesign && cp -R Electron/{assets,fonts} agentdesign/
```
