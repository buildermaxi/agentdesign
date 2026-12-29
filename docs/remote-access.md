# agentdesign on a server, from your other devices

The same designs from any browser and by agents, on a machine that is always on. Two commands set it up.

- [Set it up](#set-it-up)
- [Add people and agents](#add-people-and-agents)
- [Cloudflare Tunnel, or your own proxy](#cloudflare-tunnel-or-your-own-proxy)
- [More projects](#more-projects)
- [Update, back up, remove](#update-back-up-remove)
- [When something is wrong](#when-something-is-wrong)
- [Other machines](#other-machines)

## Set it up

You need a Linux machine with systemd (Debian 13, Ubuntu 24.04 or later; x64 or arm64) and 2 GB of memory, a **normal user** on
it, and [Tailscale](https://tailscale.com/download) on it and on your devices. In Tailscale's
[DNS settings](https://login.tailscale.com/admin/dns), turn on MagicDNS and HTTPS Certificates.

Only have `root`, as on a new VPS? Make a user first:

```sh
adduser design && usermod -aG sudo design && loginctl enable-linger design && su - design
```

Then, as that user:

```sh
curl -fsSL https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"  # this terminal does not know the command yet; the next ones do
sudo tailscale set --operator=$USER   # once: lets agentdesign ask Tailscale for its address
agentdesign setup-browser             # once: what screenshots need
agentdesign up
```

`up` prints the address, such as `https://box.tail1234.ts.net`, and a link with a code. Open the link on any device of your tailnet
and press "Sign in". The code works once, within 5 minutes: `agentdesign invite <your name>` gives another, for each other device.

It needs no Node, Bun or git, opens no port, and starts again with the machine. Your designs are in `~/designs`
(`agentdesign up --folder <folder>`, the first time, for another). Run `up` again at any time: it repairs what is broken, restarts the server
only if it must, and changes no access.

The two commands marked "once" are the only ones that need `sudo`: if you made the user for this, `deluser design sudo`, as root,
takes it back afterwards. The first lets your user change all of Tailscale on this machine, not that address alone. Without `setup-browser`, all but the screenshots works.

## Add people and agents

```sh
agentdesign invite Ann                 # a person: a link with a code, for one device
agentdesign invite Ann --read          # who may only look
agentdesign invite Ann --expires 24h   # for who will not open it now: 7d at most
agentdesign invite claude --agent      # an agent: the command to paste where it runs
```

A person's code signs in one device, once, within 5 minutes unless `--expires` says otherwise. Whoever has it first is that
person: send it as you would a password. The device then stays signed in for 90 days (`--days`). The same command signs in
another, or the same one again, with the same rights: yours too, since `up` gives a code the first time alone.

An agent's token is shown once and lasts 90 days (`--days`). Give each agent its own name: that is what the history shows.

A name is one identity: every token of `claude`, or device of Ann, reaches all the projects that name was invited to. For an agent that
must see one
project alone, use another name.

Being in your tailnet gives no right: everyone signs in. To see and take back what you gave:

```sh
agentdesign access list
agentdesign access revoke <ID>         # one device, one token, or a code
agentdesign access remove Ann          # everything they have
```

**The app** takes the same link in Settings, Servers, "Add server", or the address and the code. It says who the code is for before it
uses it. A code signs in one device: for a browser and the app, invite twice. [Connect: browser, app, agents](self-hosting.md#connect-browser-app-agents).

### When a code does not work

| What happened | What to do |
|---|---|
| It expired, or was not copied whole | `agentdesign invite Ann` again. The former needs nothing: it ends by itself |
| "This code was used already", and it was not Ann | `agentdesign access list` has each device with when it signed in: revoke that one, then invite Ann again |
| The server did not answer when it was sent | Press "Sign in" again, in the same page: it gets the same access. A page loaded again needs another code |
| It was sent to the wrong person | `agentdesign access revoke <ID>`, the one `invite` gave. If they used it, the device it signed in ends too |
| A device is lost | `agentdesign access revoke <ID>` of that device. The others go on |

## Cloudflare Tunnel, or your own proxy

For an address of your own, with no Tailscale:

```sh
agentdesign up --url https://design.example.com
```

The server listens on `127.0.0.1:7431` alone. Lead your proxy there, with TLS and with the `Host` left as it is. For Cloudflare,
follow [An address: Cloudflare Tunnel](self-hosting.md#an-address-cloudflare-tunnel), and put Cloudflare Access before it: the
address is public. Open the address once and pass Access before you open a link with a code: its own sign-in page would lose what is
after the `#`, and could read it. With Caddy, this is all:

```
design.example.com {
	reverse_proxy 127.0.0.1:7431
}
```

`agentdesign up --tailscale` goes back.

## More projects

A project is a folder of designs, with its own people and agents.

```sh
mkdir ~/shop
agentdesign access project add Shop ~/shop
agentdesign invite shop-agent --agent --project Shop
```

To bring designs of the app with their images: [Move a project there, and back](self-hosting.md#move-a-project-there-and-back). There,
`access` is `agentdesign access`, and everything is your user's: no `chown`, and no `/var/lib`.

## Update, back up, remove

```sh
agentdesign update                     # the latest, then restarts
agentdesign update 0.1.0               # that one. The version before stays on the disk, to go back
```

A version that does not start is left for the one before, by itself.

Tokens given before the codes stay good until they end. A version from before the codes takes none, but the devices they signed in
go on there. In the app, a project opened there with `--join` still takes a token where it asks for a code.

What was not committed in an agent's transaction, and the undo history, end with a restart; no saved change is lost.

To back up, keep `~/.agentdesign/data` (accesses and images) and your folders of designs, together, with the server stopped:

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)   # which a shell opened with `su` lacks
systemctl --user stop agentdesign &&
  tar -czf ~/agentdesign-backup.tar.gz -C ~ .agentdesign/data designs
systemctl --user start agentdesign
```

`agentdesign uninstall` removes the server and the command, and leaves both: it says where they are.

## When something is wrong

`agentdesign status` checks the server, its address, its start with the machine and the screenshots, and gives the command that
repairs each. The log is `journalctl --user -u agentdesign`, after the `export XDG_RUNTIME_DIR` above in a shell opened with `su`.

| What shows | What to do |
|---|---|
| Tailscale did not take the address | `sudo tailscale set --operator=$USER`, then `agentdesign up` |
| Uninstall says something is left | Nothing was removed: do what it says, then run it again |
| The address has `:8443` or `:10443` | Port 443 leads to something else already, which was left as it is |
| Another program uses the port 7431 | The agentdesign app, perhaps: close it, or `agentdesign up --port 7500` |
| `systemctl --user` does not answer | Sign in as that user itself, over SSH: not with `sudo` |
| It stops when you sign out | `sudo loginctl enable-linger $USER` |
| The page or an agent is refused | [self-hosting.md](self-hosting.md#when-something-is-wrong) has each message |

## Other machines

- **Linux with no systemd, or a container**: `agentdesign up` needs systemd. Add a project and an access with `agentdesign access`,
  as above, then have what you use there run
  `agentdesign serve --remote ~/.agentdesign/data --url https://design.example.com`.
- **Alpine**: its libraries (musl) run neither the Node nor the Chromium that come with this.
- **A Mac or Windows**: there is no server for them to install. On a Mac, the app has its own.
