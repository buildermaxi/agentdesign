# Running agentdesign on a server

The same designs from a browser, from the app and by agents, on a machine that is always on. The server is
`agentdesign serve --remote`: no display, no Electron. It listens on 127.0.0.1 only; Tailscale Serve or Cloudflare
Tunnel, on the same machine, gives it an address with TLS. Who may reach what is in
[server.md](server.md#the-remote-server).

**[remote-access.md](remote-access.md) does this with a few commands and no clone**, and is where to start. This guide is the other way,
by hand: from a clone, as a service of the system with a user of its own. Its parts on Cloudflare, on connecting, and on moving a
project hold for both.

Everything in `<…>` is to replace. The addresses below use `design.example.com`.

- [What it needs](#what-it-needs)
- [Install](#install)
- [Projects and access](#projects-and-access)
- [An address: Tailscale Serve](#an-address-tailscale-serve)
- [An address: Cloudflare Tunnel](#an-address-cloudflare-tunnel)
- [Connect: browser, app, agents](#connect-browser-app-agents)
- [What is on the disk](#what-is-on-the-disk)
- [Back up, restore](#back-up-restore)
- [Upgrade, and go back](#upgrade-and-go-back)
- [Move a project there, and back](#move-a-project-there-and-back)
- [When something is wrong](#when-something-is-wrong)

## What it needs

- Linux with systemd, which starts the server with the machine and again if it ends, and 2 GB of memory (a screenshot runs Chromium).
- You as `root` for the commands of this page, and the server as a **normal user** with no right to anything else, which
  [Install](#install) makes: Chromium's sandbox refuses `root`.
- Node 24 at `/usr/bin/node`, where the service looks for it: one of `nvm`, in a home, is not seen there. Debian's own `nodejs` is
  too old: [NodeSource](https://github.com/nodesource/distributions) has it.
- [Bun](https://bun.com/docs/installation) and git, to build. Bun's installer puts it in `~/.bun/bin`: open a new shell, or
  `export PATH="$HOME/.bun/bin:$PATH"`, if `bun` is not found.
- An address with HTTPS, without which a browser does not sign in. One of these, to choose now, as the service has it in `--url`:
  - **Private**, for your own devices: [Tailscale](https://tailscale.com/download) on the machine and on each of them. In its
    [DNS settings](https://login.tailscale.com/admin/dns), turn on MagicDNS, which gives the machine a name such as
    `box.tail1234.ts.net`, and HTTPS Certificates. `root` may give the address; another user needs
    `sudo tailscale set --operator=<user>` once. [Then](#an-address-tailscale-serve).
  - **A domain of your own**, open to the internet: [Cloudflare Tunnel](#an-address-cloudflare-tunnel), which makes its DNS record and has
    the certificate, or a proxy you run, with [TLS and the `Host` left as it is](remote-access.md#cloudflare-tunnel-or-your-own-proxy).
- Chromium's sandbox needs user namespaces for programs that are not root. Debian allows them. Ubuntu 24.04 and
  later restrict them: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, kept in a file of
  `/etc/sysctl.d/`. Never turn the sandbox off.

## Install

As root, a user of its own, the code, and what it builds. Each line runs only if the one before worked: where it stops, the last
message says why, and nothing after it ran.

```sh
useradd --system --create-home --home-dir /var/lib/agentdesign --shell /usr/sbin/nologin agentdesign &&
  chmod 700 /var/lib/agentdesign &&
  git clone https://github.com/buildermaxi/agentdesign.git /opt/agentdesign &&
  cd /opt/agentdesign &&
  bun install --frozen-lockfile &&
  bun run build:serve
```

`build:serve` writes `dist/`: `serve.mjs`, its page in `renderer/`, `access.mjs` and `mcp.mjs`, which run on Node alone. All of them say the
same version, `0.1.0+source.<commit>`: a build of a clone is never taken for a published one.

Then the browser of the visual checks (`screenshot`, `lint`, `get_computed_styles`, `get_accessibility_tree`, `render_modes`,
`render_breakpoints`), and with `apt` the system libraries it needs. The server runs without them, and designs open and save: only those six
tools fail, and say so. So this can wait, or be done again:

```sh
cd /opt/agentdesign &&
  export PLAYWRIGHT_BROWSERS_PATH=/opt/agentdesign/browsers &&
  bun run install-browser &&
  bun run --cwd packages/server playwright-core install-deps chromium-headless-shell
```

`/etc/systemd/system/agentdesign.service`:

```ini
[Unit]
Description=agentdesign server
After=network.target

[Service]
User=agentdesign
Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/agentdesign/browsers
ExecStart=/usr/bin/node /opt/agentdesign/dist/serve.mjs --remote /var/lib/agentdesign/data --url https://design.example.com --port 7431
Restart=always
RestartSec=2
TimeoutStopSec=60
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/agentdesign

[Install]
WantedBy=multi-user.target
```

`--url` is the address people type, and the only one it answers at; give it again for a second one. Do not add
`RestrictNamespaces` or `MemoryDenyWriteExecute`: Chromium's sandbox and Node need what they forbid.

The server needs a first project before it starts.

## Projects and access

A project is a folder of designs. `agentdesign access` says which there are and who may reach them; it is run on the server,
as the server's user, and takes effect at once, the server running or not. A short name for it, in root's shell:

```sh
access() { runuser -u agentdesign -- node /opt/agentdesign/dist/access.mjs /var/lib/agentdesign/data "$@"; }

install -d -o agentdesign -g agentdesign -m 700 /var/lib/agentdesign/designs/shop
access project add Shop /var/lib/agentdesign/designs/shop
access person add Ann
access grant Ann Shop write          # or: read
access agent add claude
access grant claude Shop write
access token claude --days 30

systemctl daemon-reload
systemctl enable --now agentdesign
systemctl status agentdesign

access invite Ann Shop --url https://design.example.com   # a link with a code for one device of Ann
```

Three things to be ready, each on its own:

- **The server** answers: `systemctl status agentdesign` says `active`, and its address opens the page.
- **Designs open and save**: the folder of each project is the server's user's to write, as `install -d -o agentdesign` makes it.
- **The visual checks run**: a line of `journalctl -u agentdesign`, soon after each start, says `Visual checks (…): ready`, or what
  to do. Even then, `lint` and `render_breakpoints` name in `notChecked` the rules a server cannot check, such as `missing-font`.

- **A person signs in with a code**: it works once, within 5 minutes or `--expires` (`24h`, `7d` at most), and the device then
  stays signed in for 90 days or `--days`. Make one for each device, and another when it ends.
  [What to do when one does not work](remote-access.md#when-a-code-does-not-work), with `access` for `agentdesign access` and
  `access invite Ann Shop --url …` for `agentdesign invite Ann`.
- `access list` shows projects, grants, and the ID and end of each device, token and code not used yet, never a token or a code.
  `revoke <ID>`, `deny <who> <project>` and `remove <who>` take effect within a second, on what is open too.
- **To renew an agent's token**, make the new one, give it, then `revoke` the former: both work in between. A browser or a window
  whose access ended asks to sign in again and goes on with what it had.
- Give each agent its own name: that is what the history shows.

## An address: Tailscale Serve

For the devices of your tailnet alone. The machine is in it, and HTTPS certificates are enabled in the admin console.

```sh
tailscale serve --bg --https=443 http://127.0.0.1:7431
tailscale serve status
```

The address is `https://<machine>.<tailnet>.ts.net`: that is the `--url` of the service. On another port,
`--https=8443`, it is part of it: `--url https://<machine>.<tailnet>.ts.net:8443`. It stays after a restart of the
machine; `tailscale serve --https=443 off` ends it. Do not use `tailscale funnel`, which opens it to the internet.

Being in the tailnet gives no right in agentdesign: the headers with a person's name that Tailscale adds are not read, and
each still signs in. A link with a code opens as it is: the machine ends the TLS itself, and nothing asks anything before the page.

## An address: Cloudflare Tunnel

A public name, with no open port. Put Cloudflare Access before it: agentdesign then only sees those it let in, and still asks
each to sign in.

```sh
cloudflared tunnel login
cloudflared tunnel create agentdesign
cloudflared tunnel route dns agentdesign design.example.com
```

`/etc/cloudflared/config.yml`:

```yaml
tunnel: <tunnel ID>
credentials-file: /etc/cloudflared/<tunnel ID>.json
ingress:
  - hostname: design.example.com
    service: http://127.0.0.1:7431
  - service: http_status:404
```

```sh
cloudflared --config /etc/cloudflared/config.yml service install
systemctl restart cloudflared
```

- **Leave the `Host` as it is**: no `httpHostHeader`, no rule that rewrites it. The server refuses a request for another
  name.
- **In Access**, make a self-hosted application for `design.example.com`, whole, with a policy `Allow` for people. For the
  app and agents, which open no sign-in page, make a service token and a second policy with the action `Service Auth`.
- **They send it** as two headers, from a file only you can read:

  ```
  CF-Access-Client-Id: <client ID>.access
  CF-Access-Client-Secret: <client secret>
  ```

- **A link with a code**: pass Access first, at `https://design.example.com`, then open it. Sent to sign in to Access, a browser
  takes what is after the `#` along to that page, which could read it, and comes back without. The code then has to be typed.
  The app opens no page: it sends the code alone, to the server alone.
- WebSockets need no setting. A call is answered within 45 s at most, and Cloudflare waits 125 s. Turn off what changes
  pages (Rocket Loader, Email Obfuscation) for this name.

## Connect: browser, app, agents

**A browser** opens the link of `access invite`, with the code filled in, or `https://design.example.com`, where it is typed.
It then lists the person's projects. A project has its own address, `https://design.example.com/projects/<project ID>`, to keep or send. The session is a cookie that lasts as long as the device was given, or 7 days at most for who typed a token.

**The app** takes that link too, or the address and the code: Settings, Servers, "Add server". It says who the code signs in,
and to what, before it uses it. "Behind Cloudflare Access", there, takes the service token. The app then has an access of its
own, a device in `access list`, kept with the system's keeper of secrets. Where there is none, it lasts until the app ends, and the
next start takes another code. The same once it ended or was revoked: "Sign in", beside the server, takes a new code.

The server is listed with its projects: open one there or from the menu of Home, and come back to this computer the same
way. The app starts again where it was left. "…" beside the server changes the service token, which is sent to that server
only, and removes the server with all this app keeps of it. The device stays valid on the server until it ends: `access revoke` ends
it before.

A command line opens a project too, for that start alone:

```sh
bun run dev -- --join=https://design.example.com/projects/<project ID>
bun run dev -- --join=https://design.example.com/projects/<project ID> --join-headers=<file>   # behind Cloudflare Access
```

It asks for the link or its code. For a server from before the codes, it takes a token there: `access token Ann --days 90`.

The window has one project at a time, or this computer. When the server does not answer, it waits and says so: it never
starts a server of its own meanwhile, and nothing is written on this machine. One person edits in one view at a time:
"Edit here" takes over from another.

**An agent** has the MCP of one project, `https://design.example.com/projects/<project ID>/mcp`, with its own token:

```sh
claude mcp add --transport http agentdesign https://design.example.com/projects/<project ID>/mcp \
  --header 'Authorization: Bearer ${AGENTDESIGN_TOKEN}'
```

The client reads the token from that variable as it starts, so its configuration has no secret: how to set it, the other clients, the first
read to ask for and how to replace a token are in [connect-an-agent.md](connect-an-agent.md#a-project-on-a-server).

Behind Cloudflare Access, add the two headers above, each with its `--header`. A client that only speaks stdio, or
that reads no variable, runs the bridge with a file of headers:

```sh
claude mcp add agentdesign -- node <clone>/dist/mcp.mjs \
  --url https://design.example.com/projects/<project ID>/mcp --headers <file>
```

```
Authorization: Bearer <agent's token>
CF-Access-Client-Id: <client ID>.access
CF-Access-Client-Secret: <client secret>
```

It needs no view: the agent writes, takes its screenshots and reads the comments with every browser and window closed.

## What is on the disk

| Path | Holds | Lost |
|---|---|---|
| `/var/lib/agentdesign/designs/<project>` | the designs, one `.opendesign` file each, readable without agentdesign; what a failed save kept, in `.opendesign-recovery` | the work |
| `/var/lib/agentdesign/data/access.sqlite` | the catalogue (which folder is which project, the ID of each design), the people and agents, their grants, the hashes of their tokens | everyone gets a new access, and links to projects and designs change |
| `/var/lib/agentdesign/data/projects/<ID>/assets` | the images of the project | images show as missing until added again |
| `/var/lib/agentdesign/data/projects/<ID>/fonts` | its downloaded fonts, only read | text shows in the next font named |
| `/opt/agentdesign` | the code, `dist/` and the browser | installed again |
| `/etc/systemd/system/agentdesign.service`, `/etc/cloudflared` | the configuration | written again |

The undo history, the checkpoints and the transactions not committed are in memory: a restart ends them. Every change was on the
disk before it was answered, so a crash or a `kill -9` loses none; views link again on their own, and an agent opens its file
again.

A design added, moved or removed in the folder by hand is found by `access rebuild`.

## Back up, restore

The designs, the images and the database go together. Stopped, they agree; it takes seconds, and views wait:

```sh
systemctl stop agentdesign &&
  (umask 077 && tar -C /var/lib -czf /root/agentdesign-$(date +%F).tar.gz agentdesign)
systemctl start agentdesign
```

The archive holds all that is in `/var/lib/agentdesign`, hashes of tokens but no token. Keep it as private as the designs. A project whose
folder is elsewhere is not in it: `access list` has the folder of each, to add to the `tar` line and to those below.

A restore brings the accesses of that day back too: **a token or a device revoked since is valid again**, and so is a code not used
yet. So they are looked at before the server starts:

```sh
systemctl stop agentdesign
access list > /root/access-now.txt
mv /var/lib/agentdesign /var/lib/agentdesign.before &&
  tar -C /var/lib -xzpf /root/agentdesign-<date>.tar.gz &&
  access list | diff /root/access-now.txt -
```

A line with `<` was so before the restore, one with `>` is so now. `access revoke <ID>` for each `<` line that says `revoked`, and for
each `>` line with an invitation. For a `>` line that gives a right you had taken back, `access deny <who> <project>`, or
`access remove <who>`. Compare again, until no `>` line lets in someone it should not. If the first list could not be made, read all of
the second, and revoke what you do not know. Then:

```sh
systemctl start agentdesign
```

`-p` and root give each file back to its owner, `agentdesign`. Remove `agentdesign.before` once the designs were looked at.
[remote-access.md](remote-access.md#put-a-backup-back) has the same for a server installed with no clone: its paths, its service and its
user are others.

## Upgrade, and go back

Back up first. Then, as root:

```sh
cd /opt/agentdesign
git rev-parse HEAD                   # to go back to
systemctl stop agentdesign
git pull --ff-only &&
  bun install --frozen-lockfile &&
  bun run build:serve &&
  PLAYWRIGHT_BROWSERS_PATH=/opt/agentdesign/browsers bun run install-browser &&
  systemctl start agentdesign
systemctl status agentdesign
```

What fails there leaves the server stopped, with the message last. Designs and accesses are as they were.

The app and the server must speak the same version of their protocol: one that does not is refused with a message that names
both versions. Browsers get the new page when they are reloaded.

**From a version with no codes**, start the new one before you invite anyone: the former, still running, takes none. Nothing else
changes: tokens stay good until they end, and `access token` still gives one. Going back needs no backup for the codes: devices
stay signed in, codes not used yet wait for the newer version or end, and signing out there no longer ends the device itself:
`revoke` does.

**A server installed when this was opendesign** keeps its paths, its user, its unit and the port of its `--port`: put
`opendesign` for `agentdesign` in the paths and names of this page, but for the address of the repository
(`git remote -v` says which one it follows). Each person signs in once more; tokens and projects stay. Update the app and
the server together: until then the app only says that what answers is no agentdesign server.

To go back, stop the server, `git checkout <commit>` and the same from `bun install` on. Designs, accesses and what you revoked stay. A
design or a database that the newer version wrote in a newer format is refused by the older one, not read wrong: the server does not start on
such a database, and starts without such a design. Nothing looks at that for you here, as `agentdesign update` does where it is installed:
[restore the backup](#back-up-restore) then, before you start it.

## Move a project there, and back

The designs name their images by content, so a project moves by copying files. To try it, use a folder of copies.

On the machine with the app, quit it, then send the designs, its images and its fonts. Its data folder is
`~/.config/agentdesign` on Linux and `~/Library/Application Support/agentdesign` on a Mac (for opendesign, the former
version, each ends in `Electron` instead):

```sh
rsync -a ~/designs/shop/ root@<server>:/var/lib/agentdesign/designs/shop/
rsync -a ~/.config/agentdesign/assets ~/.config/agentdesign/fonts root@<server>:/root/from-app/
```

On the server:

```sh
chown -R agentdesign: /var/lib/agentdesign/designs/shop
install -d -o agentdesign -m 700 /var/lib/agentdesign/moving
cp -r /root/from-app/. /var/lib/agentdesign/moving/ && chown -R agentdesign: /var/lib/agentdesign/moving
access project add Shop /var/lib/agentdesign/designs/shop      # or, for one that is there: access rebuild
access project import Shop --assets /var/lib/agentdesign/moving/assets --fonts /var/lib/agentdesign/moving/fonts
systemctl restart agentdesign                                  # it reads the fonts when it starts
rm -r /var/lib/agentdesign/moving /root/from-app
```

`project import` copies the images and fonts that the designs of the project use, and no other. It names each image it did not
find: the design shows it as missing on both sides. Grant the access, open each design once, then work there only: the copy
left on the first machine does not follow.

To go back, or to leave:

```sh
install -d -o agentdesign -m 700 /var/lib/agentdesign/moving
access project export Shop --assets /var/lib/agentdesign/moving/assets --fonts /var/lib/agentdesign/moving/fonts
access project remove Shop                                    # no one can change it any more; its files stay
```

Then copy the folder of designs and `moving/assets` back with `rsync`, the images into the app's `assets` with the app closed:
it finds them when it starts, and downloads the Google fonts again on its own.

## When something is wrong

`journalctl -u agentdesign` has what the messages leave out: they never name a path of the server.

| What shows | Why |
|---|---|
| 403, "invalid Host header" | the proxy changed the `Host`, or `--url` is not exactly the address used, its port included |
| The page asks to sign in in another tab | the session of Cloudflare Access ended: it is not agentdesign's. The page goes on once you are in |
| The app says something else answers there | Cloudflare Access, with no service token, or with one that ended: Settings, Servers, "…", Cloudflare Access |
| "Chromium is not installed", or "did not start" | the browser is not installed under `PLAYWRIGHT_BROWSERS_PATH`, a library is missing, or user namespaces are restricted |
| A font is said to be missing | only the fonts of the machine and of the project's `fonts` folder show: import them as above |
| 429 | too much at once: it says when to try again |

Not there: adding an image from the browser's page (the app and agents can), downloading fonts on the server, and a limit on what
a project holds on the disk.
