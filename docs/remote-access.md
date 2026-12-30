# agentdesign on a server, from your other devices

The same designs from any browser and by agents, on a machine that is always on. A few commands set it up, with a
[published version](https://github.com/buildermaxi/agentdesign/releases). To run it from a clone instead, on the same machine and with the
same addresses: [self-hosting.md](self-hosting.md).

- [Set it up](#set-it-up)
- [Add people and agents](#add-people-and-agents)
- [An agent's first read](#an-agents-first-read)
- [Cloudflare Tunnel](#cloudflare-tunnel)
- [More projects](#more-projects)
- [Update, and go back](#update-and-go-back)
- [Back up](#back-up)
- [Put a backup back](#put-a-backup-back)
- [Remove](#remove)
- [When something is wrong](#when-something-is-wrong)
- [Other machines](#other-machines)

## Set it up

You need:

- A Linux machine with systemd, which keeps the server running (Debian 13, Ubuntu 24.04 or later; x64 or arm64), and 2 GB of memory.
- A **normal user** on it, not `root`: the server is a service of that user, and its browser refuses `root`.
- [Tailscale](https://tailscale.com/download) on it and on your devices. In its
  [DNS settings](https://login.tailscale.com/admin/dns), turn on MagicDNS, which gives the machine a name, and HTTPS Certificates,
  which a browser needs to sign you in. With a domain of your own instead:
  [Cloudflare Tunnel](#cloudflare-tunnel).

Only have `root`, as on a new VPS? Make a user first:

```sh
adduser design && usermod -aG sudo design && loginctl enable-linger design && su - design
```

Then, as that user:

```sh
curl -fsSL -o install-agentdesign.sh https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh &&
  sh install-agentdesign.sh &&
  export PATH="$HOME/.local/bin:$PATH" &&
  sudo tailscale set --operator=$USER &&
  agentdesign setup-browser &&
  agentdesign up
```

Each line runs only if the one before worked: where it stops, the last message says why, and nothing after it ran. In order: it
downloads the installer, and runs it; lets this terminal find the command, as the next ones do by themselves; lets your user ask Tailscale
for an address, once; installs what the visual checks need, once; starts the server. If it is `setup-browser` that stops, `agentdesign up`
works all the same: designs open and save without it.

`up` prints the address, such as `https://box.tail1234.ts.net`, and a link with a code. Open the link on any device of your tailnet
and press "Sign in". The code works once, within 5 minutes: `agentdesign invite <your name>` gives another, for each other device.

It needs no Node, Bun or git, opens no port, and starts again with the machine. Your designs are in `~/designs`
(`agentdesign up --folder <folder>`, the first time, for another). Run `up` again at any time: it repairs what is broken, restarts the server
only if it must, and changes no access.

The two done once are the only ones that need `sudo`: if you made the user for this, `deluser design sudo`, as root,
takes it back afterwards. The first lets your user change all of Tailscale on this machine, not that address alone.

### Three things to be ready

`agentdesign status` tells them apart, and gives the command that repairs each:

- **The server** answers, here and at its address.
- **Designs open and save.** This needs no browser on the machine.
- **The visual checks run**: `screenshot`, `lint`, `get_computed_styles`, `get_accessibility_tree`, `render_modes` and
  `render_breakpoints`. They need the browser that `agentdesign setup-browser` installs. Without it each of them fails and says so, and
  no other tool does. With it, `lint` and `render_breakpoints` still name in `notChecked` the rules a server cannot check, such as
  `missing-font`: nothing is known of those.

Each is `ok`, `NO` when it failed, `??` when it was looked at and cannot be seen from there (another sign-in in front of the address, or
systemd that does not answer), or `--` when nothing can be said until the server answers.

`agentdesign status --json` gives the same to a program: `ok`, `failed`, `unknown` or `skipped` for the service, what answers on the
machine, its address, its start with the machine, saving and the visual checks, with the time. What is not `ok` has its `reason`,
and what `failed` one `repair`, which the others may not have. It has no address, folder, name or token in it: you can share it. Both
exit with 1 when something failed, and only then.

## Add people and agents

```sh
agentdesign invite Ann                 # a person: a link with a code, for one device
agentdesign invite Ann --read          # who may only look
agentdesign invite Ann --expires 24h   # for who will not open it now: 7d at most
agentdesign invite claude --agent      # an agent: how to connect it, and its token
```

A person's code signs in one device, once, within 5 minutes unless `--expires` says otherwise. Whoever has it first is that
person: send it as you would a password. The device then stays signed in for 90 days (`--days`). The same command signs in
another, or the same one again, with the same rights: yours too, since `up` gives a code the first time alone.

A name is one identity: every token of `claude`, or device of Ann, reaches all the projects that name was invited to. `invite` says which
these are.

Being in your tailnet gives no right: everyone signs in. To see and take back what you gave:

```sh
agentdesign access list
agentdesign access revoke <ID>         # one device, one token, or a code
agentdesign access remove Ann          # everything they have
```

**The app** takes the same link in Settings, Servers, "Add server", or the address and the code. It says who the code is for before it
uses it. A code signs in one device: for a browser and the app, invite twice. [Connect: browser, app, agents](self-hosting.md#connect-browser-app-agents).

### An agent's first read

`agentdesign invite claude --agent` prints the commands for Claude Code and Codex, which have no secret, then the token, once. It lasts 90 days
(`--days`), and is given apart, as a password. Where the agent runs:

```sh
read -rs AGENTDESIGN_TOKEN && export AGENTDESIGN_TOKEN      # paste the token, then Enter: nothing shows
```

Paste the command there, start a **new session** of the agent from that terminal, and ask it:

> With the agentdesign MCP server, list the designs. Open Checkout and name its boards. Change nothing.

If they are the right ones, a change that comes back: *"Rename the first board to Test, then undo your change."* One invited with `--read` is
refused that, as it should be.

[connect-an-agent.md](connect-an-agent.md) has the rest: other clients and T3 Code, when to give another name or another token,
how to replace one, and what to do when it reads nothing.

### When a code does not work

| What happened | What to do |
|---|---|
| It expired, or was not copied whole | `agentdesign invite Ann` again. The former needs nothing: it ends by itself |
| "This code was used already", and it was not Ann | `agentdesign access list` has each device with when it signed in: revoke that one, then invite Ann again |
| The server did not answer when it was sent | Press "Sign in" again, in the same page: it gets the same access. A page loaded again needs another code |
| It was sent to the wrong person | `agentdesign access revoke <ID>`, the one `invite` gave. If they used it, the device it signed in ends too |
| A device is lost | `agentdesign access revoke <ID>` of that device. The others go on |

## Cloudflare Tunnel

For a public address of your own, with no Tailscale on any device:

```sh
agentdesign up --url https://design.example.com
```

The server listens on `127.0.0.1:7431` alone, and the tunnel leads there: make it as in
[An address: Cloudflare Tunnel](self-hosting.md#an-address-cloudflare-tunnel).

Anyone on the internet can then open the address, and gets a page that asks who they are: the designs are for those you invited, and
agents with a token. That is the only sign-in there is. Put no other one before it, as the app and agents cannot pass it.

People and agents are added and connect in the same way at both addresses: [Add people and agents](#add-people-and-agents).

`agentdesign up --tailscale` goes back.

## More projects

A project is a folder of designs, with its own people and agents.

```sh
mkdir ~/shop
agentdesign access project add Shop ~/shop
agentdesign invite shop-agent --agent --project Shop
```

An agent that is connected already needs no other address: `agentdesign invite claude --agent --project Shop` lets it into this one too, and it
finds it at its next list. It then reaches both in one session: [when to give another name](connect-an-agent.md#a-project-on-a-server).

To bring designs of the app with their images: [Move a project there, and back](self-hosting.md#move-a-project-there-and-back). There,
`access` is `agentdesign access`, and everything is your user's: no `chown`, and no `/var/lib`.

## Update, and go back

```sh
agentdesign update                     # the latest, then restarts
agentdesign update 0.1.0               # that one. The version before stays on the disk, to go back
```

[Back up](#back-up) first. `agentdesign --version` says which one you have, and so does everything that came with it: the MCP, and
`get_document_info`.

A version that does not start is left for the one before, by itself. Designs, accesses and what you revoked stay as they are. One
thing stops it: the new version may have written a design, or the accesses, in a format the one before does not read. The server then
stays stopped, rather than run without them, and the message names the files. Wait for a version that repairs it, or
[put the backup back](#put-a-backup-back). `agentdesign update <an older version>` looks first too, and changes nothing if that
version could not read what is there.

**An agent connected to a server of 0.2.0 or before has to be given the new address, once.** Each project had one then, and the server now has one for all of them. Until then
many clients only say that they could not connect. The token stays the same, and so does what it may reach:

```sh
claude mcp remove agentdesign
claude mcp add --transport http agentdesign https://design.example.com/mcp \
  --header 'Authorization: Bearer ${AGENTDESIGN_TOKEN}'
```

Tokens given before the codes stay good until they end. A version from before the codes takes none, but the devices they signed in
go on there. In the app, a project opened there with `--join` still takes a token where it asks for a code.

What was not committed in an agent's transaction, and the undo history, end with a restart; no saved change is lost.

## Back up

Keep `~/.agentdesign/data` (accesses and images) and the folder of **every** project together, with the server stopped.
`agentdesign access list` has the folders under "Projects".

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)   # which a shell opened with `su` lacks
systemctl --user stop agentdesign &&
  (umask 077 && tar -czf ~/agentdesign-backup.tar.gz -C ~ .agentdesign/data designs)
systemctl --user start agentdesign
```

This one has `~/designs` only. Each project that is elsewhere goes at the end of the `tar` line: with `~/shop`,
`.agentdesign/data designs shop`.

The archive has no token, only their hashes, but all your designs: keep it as private as them.

## Put a backup back

A backup has the accesses of its day: **a device or a token you revoked since is valid again**, and so is a code not used yet.
So look at them before the server starts. All of this is as the user of the server, with no `sudo`.

1. Say which version is to run from now on, stop the server, and write down the accesses of now:

   ```sh
   export XDG_RUNTIME_DIR=/run/user/$(id -u)
   to=$(agentdesign --version)   # after an update that failed, the version before it: to=0.1.0
   systemctl --user stop agentdesign
   agentdesign access list > ~/access-now.txt
   ```

2. Put aside what is there, then the backup in its place. Name the same folders as when you made it: with `~/shop`, `~/designs ~/shop`.

   ```sh
   mkdir ~/before-restore &&
     mv ~/.agentdesign/data ~/designs ~/before-restore/ &&
     tar -xzf ~/agentdesign-backup.tar.gz -C ~
   ```

3. Compare the accesses, still with no server, and with the command of that version: a newer one could change them again. A line with
   `<` was so before you put the backup back, one with `>` is so now.

   ```sh
   ~/.agentdesign/versions/$to/agentdesign access list | diff ~/access-now.txt -
   ```

   With that same command: `access revoke <ID>` for each `<` line that says `revoked`, and for each `>` line with an invitation.
   For a `>` line that gives a right you had taken back, `access deny <who> <project>`, or `access remove <who>`. Compare again, until
   no `>` line lets in someone it should not. If the list of step 1 could not be made, read all of this one instead, and revoke what
   you do not know.

4. Start it:

   ```sh
   ~/.agentdesign/versions/$to/agentdesign update $to
   ```

Look at your designs, then remove `~/before-restore`: it has the ones of just before.

## Remove

`agentdesign uninstall` removes the server and the command, and leaves both: it says where they are.

## When something is wrong

`agentdesign status` checks the server, its address, its start with the machine, whether designs can be saved and whether the visual
checks run, and gives the command that repairs each. The log is `journalctl --user -u agentdesign`, after the `export XDG_RUNTIME_DIR` above in a shell opened with `su`.

| What shows | What to do |
|---|---|
| `curl: (22) … error: 404`, and nothing more | That version is not [published](https://github.com/buildermaxi/agentdesign/releases), or GitHub does not give it now: check the version, then try again |
| `agentdesign: command not found` | `export PATH="$HOME/.local/bin:$PATH"`, or a new terminal |
| A visual check answers `render-failed` | `agentdesign setup-browser`. What was drawn is saved |
| An update "does not read what it wrote" | [Put a backup back](#put-a-backup-back), or wait for the next version: the server stays stopped |
| Tailscale did not take the address | `sudo tailscale set --operator=$USER`, then `agentdesign up` |
| Uninstall says something is left | Nothing was removed: do what it says, then run it again |
| The address has `:8443` or `:10443` | Port 443 leads to something else already, which was left as it is |
| Another program uses the port 7431 | The agentdesign app, perhaps: close it, or `agentdesign up --port 7500` |
| `systemctl --user` does not answer | Sign in as that user itself, over SSH: not with `sudo` |
| It stops when you sign out | `sudo loginctl enable-linger $USER` |
| "Something in front of … asks for a sign-in or a check of its own" | [Remove it](self-hosting.md#an-address-cloudflare-tunnel): agentdesign signs people in itself |
| The page is refused | [self-hosting.md](self-hosting.md#when-something-is-wrong) has each message |
| An agent is refused, or reads the wrong design | [connect-an-agent.md](connect-an-agent.md#when-it-reads-nothing-or-the-wrong-design) |

## Other machines

- **Linux with no systemd, or a container**: `agentdesign up` needs systemd. Add a project and an access with `agentdesign access`,
  as above, then have what you use there run
  `agentdesign serve --remote ~/.agentdesign/data --url https://design.example.com`.
- **Alpine**: its libraries (musl) run neither the Node nor the Chromium that come with this.
- **A Mac or Windows**: there is no server for them to install. On a Mac, the app has its own.
