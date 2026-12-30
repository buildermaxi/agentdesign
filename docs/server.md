# The server: who owns what, and the rules

How the documents are served today. For what each function does, read the comment on it: this page has only what
spans several files. Elsewhere: gestures, conflicts and drafts of a view in [shared-editing.md](shared-editing.md);
installing and running a server in [remote-access.md](remote-access.md) and [self-hosting.md](self-hosting.md); connecting an
agent in [connect-an-agent.md](connect-an-agent.md).

## Who owns what
Every document lives in a server, on one path: the document service. Windows, browser pages and agents are its clients.

| Host | Serves | To | Starts from |
|---|---|---|---|
| the app's server, a process the window starts (`dist/app-server.mjs`) | the whole disk | its window; agents on 127.0.0.1 | `app-host.ts` |
| `agentdesign serve <folder>` | one folder | the programs of this machine, browsers and the app included | `serve.ts` |
| `agentdesign serve --remote <data>` | projects, each a folder | agents and people of other machines, who authenticate | `serve-remote.ts`, `remote-project.ts` |

Files named with no folder, here and below, are in `packages/server/src`.

- **The document service** (`document-service.ts`, `document.ts`) knows no disk, network or window: its host gives it
  what it read and how to save. A document has one session and one queue: agents' calls, a person's edits and saves run
  one at a time, in the order asked. A call for one document never waits for another.
- **A document is named** by its ID, which survives a rename and lasts as long as the service, and by its generation,
  which rises each time its file is read again. A new generation is a new session: the history, the transactions and the
  waits of the former one end. Never read a file again over changes that are not on disk.
- **A view closed closes no document**, the last one included. Closing the document does, for everyone.
- **One server writes a design at a time.** `release` then `take` (`handover.ts`) moves one between the app's server and
  `serve`, and in between neither touches it. `bun run rehearse` checks the whole of it.

## What a save guarantees
All hosts save through `save-design.ts`. The `.opendesign` file is the only copy that counts.

- **The file is always complete**, the former version or the new one, whenever the process dies.
- **Nobody's version is written over.** Processes of agentdesign take turns with a lock beside the design. A file
  another program changed is a conflict: it stays theirs, and ours stays too, in the window (the app) or as a draft in
  `.opendesign-recovery` (`serve`, remote).
- **`serve` and remote save before they answer** (`savesFirst`): a write that fails is taken back. `save-failed`: the
  file does not have it. `save-unknown`: it may; read the file before doing it again. A draft that cannot be written
  either stays in memory until it can: a crash before that loses it.
- **The app answers first**, saves right after, and `lastSave` tells how it went. A crash of its server loses what was
  not on disk yet. Its window does not close over a change that cannot be saved, unless the person discards it.
- **A restart ends** the history, the checkpoints and the open transactions, and replies must not pretend otherwise.

**Not guaranteed**, as Node has no operation that gives it. These are known, not bugs to find again:

- What another program writes, or a link it swaps in, between the last look at the file and the rename is lost.
- So is what another agentdesign saved, if ours was suspended for over 4 s at that very instant, then resumed.
- After a power loss the former version may be back: a failed flush of the folder is not reported.
- With no hard links (exFAT, some network folders), a crash can leave a **new** file short, never one that existed.
- The lock follows the real path: two hard links, or two spellings where case is ignored, have one each. It also needs
  exclusive creation and one clock, which a synchronized folder may lack. The look before the rename is then all there is.
- `serve` records the images of a transaction at its commit: a cleanup in the app before that can delete one. The commit
  is saved, and `lastSave` has a `warning`.

## The sync protocol
Messages and validators: `packages/core/src/sync-protocol.ts`. Client: `sync-client.ts` beside it, the same in the app, in
a browser and in tests. Host: `sync-hub.ts`, its network `sync-http.ts`. Both sides rely on this:

- **One socket is one view of one document.** The text comes over HTTP, the changes over the socket, numbered with none
  left out. The host follows the document before it says `welcome`, so a text read after it misses nothing.
- **Every message about the document names its generation.** One of a former generation is ignored, or refused when it
  is a write.
- **An operation is made once.** It keeps its number and its `base` each time it is sent. The host looks for the answer it
  gave to that number **before** it looks for conflicts, and refuses another operation under the same number.
- **What cannot be known is said.** If the host forgot the view or restarted, what had been sent ends as `uncertain` and
  is never sent again by itself. So does a `save-unknown`.
- **The view's ID is a secret**: what the view reads is asked with it. Other views know the view by a number, and the ID
  must never reach a document or an export: only the elements the scene draws have it, in the addresses of their images.
- **A field either side does not know is refused.** What is new is a feature asked for in `hello`, or a new version in
  `SYNC_PROTOCOLS`: an app and a server of two builds do meet.
- **The host asks `SyncCaller.may` again** before each message, each way. It is always yes on this machine alone.

## The app and its server
- **The window has several places at once** (`places.ts`): this machine, and each project of a server elsewhere that has a tab
  or that Home lists. A place has its own link, state, tabs, requests and agents, and nothing gives "the place that shows now" to
  what does work: a tab has one place for its whole life, so a late answer reaches that place or nothing. An ID names one place
  only, never used again. A place with no tab, no opening under way and not in Home is let go of: what it still says is ignored.
- **This machine's server runs from the start of the window to its end**, whatever shows, and its agents with it. The window
  asks before it joins an `agentdesign serve` found on the MCP's port, once something of this machine is wanted. Otherwise it
  starts its own, which agents cannot reach when the port is taken. It never joins another window's, which ends with it.
- **A place elsewhere** (`remote-link.ts`) has its own server or none: nothing meant for it may go to another server or to this
  machine, and no path of this machine is sent to it.
- **An agent of this machine is told nothing of a design elsewhere**: while one shows, no local document is the active one, as
  when Home shows.
- **What one place lacks stops that place alone.** An outage is said on its own tabs. When its access is asked again, its designs are
  hidden behind the question, below the tabs, which still work, until the server lets the same person in: an outage does not show them,
  and an access that ended or was taken back never becomes one again. Signing out or forgetting a server closes its tabs alone, voids the
  codes still on their way there, and touches nothing on the server; one tab that cannot be saved keeps them all. Quitting saves every tab, then ends this machine's server, the only one whose files can refuse it.
- **Home has the environments beside what it lists**, once there is a server: this machine and each server, how it is, its
  projects. What the person calls one, and whether it is pinned, is of this device (`places.json`), is told to no server and goes with
  it: forgetting a server forgets them, signing out of it does not. How each is has the words of Settings, from the same report. A search asks every place what it has (`place-lists.ts`) only while something is typed: through its link if the window has the place,
  else by a request with no socket, a few at a time for each server, and never of one the person paused. What was not searched is named with why: "no result" is never said of it. A
  design found opens in its own place, and Home goes on listing what it did, unless its server asks who the person is or does not answer:
  one that is away or paused opens nothing later.
- **What a place listed is kept in memory alone, never on the disk**, with the thumbnails Home drew: these are designs of other
  people's servers. While a server is away, Home shows them, each picture with when it was last seen; at a start with no network it has
  none, and says so. At most 64 MB of thumbnails (2 MB each) and 20,000 designs, all places together. All of it goes at sign-out, with the server, when a
  credential or a project is refused or taken away, when the access ends by its date, and when somebody else signs in; an answer on its way then is dropped. None is
  given behind the question of a server. Only the window's own page may ask for a thumbnail by its place (`/listed/…`).
- **What is said of a server that cannot be used is the first step that fails**, in the order they are looked at: the
  network, what is in front of the server, the server itself (`AwayStep`), the access of the person, their project
  (`SignInAsked`), then the text of each design, which its view says (`SyncStatus`). With it, since when, and one thing to
  do; never a credential, a path or what a design holds.
- **Each link is made again by one owner**, later and later up to a limit: a view its socket (`sync-client.ts`), each place the
  server it is on (`remote-link.ts`), a browser's page its session (`remote-page.ts`), Home and Settings the servers they show
  (`servers.ts`). A
  credential refused ends that until somebody signs in: nothing is asked with it again. A machine that wakes, or a network that is back,
  starts again at once on new connections, as the old ones may be dead and not say so.
- **A server's token goes to its own origin only, and to agentdesign alone.** Each link, sign-in, code and look of Settings first asks
  with no credential, at the session's address and where the credential goes next (`whyNotServer`), and the bridge at its own address
  (`lookAhead`). What does not refuse that in our words (`packages/core/src/refusal.ts`) is not the server: a redirect, or a 401 or 403,
  is another sign-in page in front. It is said, and given nothing. No redirect is followed. The bridge looks again after such an answer,
  and leaves out of its `--headers` file the two of Cloudflare Access. Known limits: this is asked at each start and link, not at each
  request, so a page put in front meanwhile may get those of a link that is open (one call of the bridge, but each one while the page answers 404 or 429);
  a page in front of some other addresses alone is not looked for; and a browser sends our cookie to this host, whoever answers there. The page sends a secret once and never gets it
  back, and it is in no log or message. `--join` says what Home lists, before the last place, and is not
  written as it. A file on the command line opens on this machine, whatever Home lists.
- **A server the window started ends with it**, its last writes done. One it joined is only left.
- **The app's server cannot draw or reach the desktop**: it asks the window's process over a private channel
  (`app-channel.ts`) for captures, thumbnails, the Trash, a tab for what an agent opened, which stays behind: only the
  person changes what the window shows. A joined server asks nothing of the window.
- **The app's pages have the preload, so they are only ever the app's own files.** A server's answers reach them as JSON,
  pictures and fonts, any other type refused (`renderer-protocol.ts`), and its sockets over the IPC. Never load a page
  from a server, nor let the CSP reach one. The pages of a place have an origin of their own (`app://place-<id>`), which is what
  says whose image, font or socket is asked for: a page cannot name another place's. Within a place, a page asks for its own
  document alone, but nothing enforces that: the CSP and the sanitizing keep a design from running code.
- **The window's process holds the clipboard for the pages** (`createCopies`): the images of [copied layers](shared-editing.md#copied-layers) come
  after them, when their page may no longer have the focus. A page is given a copy by its ID, which only the clipboard says, and never
  what else the clipboard holds.
- **Actions on files** (`host-protocol.ts`: rename, move, export…) are for programs, never for a browser's page. A server
  offers those it has: a remote project has only `open` and `new`.
- In `packages/desktop/src`, only `app.ts`, `main.ts`, `menu.ts`, `preload.ts` and `render-window.ts` import Electron, so
  the rest is tested without it.

### What is said of a connection
- **The canvas says it once** (`link-notice.ts`, `connection-notice.tsx`), over the design, taking no room and no focus: Reconnecting,
  then Catching up until the design is as on the server and the server has what the person did. An interruption under
  `BRIEF_OUTAGE_MS` is not said. A pause, and what somebody has to repair, are said at once. A sign-in asked, or a design that is over, has
  its own words and no such notice. A screen reader hears each kind once and the return, never a try.
- **The page knows its design, the main process its server**: `PlaceConnection` gives the page the second, with no address but the host.
  Where there is a screen of the servers, the notice opens it (`details`), unless the server is there and only the design's own link is not.
- **Settings say when the server was last there** (`seen` in `places.json`), when it is asked next, why in plain words, and one thing to do.
- **A pause is of one server**, offered while it has a problem. Nothing of it is asked by itself then, not when the machine wakes nor when
  the network is back; its tabs and what was not sent stay. Retry, Resume, a sign-in, or opening a project of it from Home ends it. It is in
  memory alone, so the app asks every server when it starts. Other servers, this machine and every agent go on.

## Reviewing what agents did
The Agents panel shows, for the design in front, each agent's changes by board and by request (`agent-review.tsx`). The
list `work` tells them (`core/src/agent-work.ts`), from the document's own log (`document-work.ts`) and the calls (`agent-activity.ts`).

- **A request is what its changes name**: the comment (`forComment`), else the transaction, else the one call. Never that they
  were close in time.
- **An edit, its save and a check are three things.** A change is `pending` until a save that has it ended. A check is of the
  revision the call read, says the rules it left out or could not run, and goes at the first change its board could show, by
  anyone. A check of a transaction's copy counts only if that very copy is applied.
- **It is of one opening**, named by document and generation, in memory alone. It has IDs, counts and names of rules: no argument,
  no text, no picture and no path. Whoever may read the design may read it.
- **The scope of an undo is the author's**: the declared name on this machine, the access on a remote server. `undo_my_changes`
  with `preview` says whose work it would take back, and a checkpoint only says since when. For one task: `undo_comment_changes`,
  or the comment's thread, which then offers to reopen a comment still resolved and writes nothing by itself.
- **A first read is a call that read this design and succeeded** (`reads` in the list): a reading tool, of the document itself. A
  list of files, a refused call, a write, a transaction's copy and an empty answer (no selection, no match) are none.
- **Who is being connected is known by the window alone** (`desktop/src/agent-setup.ts`), from the copy of a snippet, in memory. A name
  proves nothing: one read ends it by itself only on this machine, by the name of the client picked, unheard before the copy. Otherwise the person says
  whose read it is. What counts is since the copy, or since the design before this one closed: by the clock, which a server of this
  machine shares. One elsewhere is asked for its calls before the copy is said, and what it had by then, or in its first answer after a design
  closed, is of before: where the two cannot be told apart, one more read is asked for. Nothing of it moves the canvas, is sent, or is kept.
- **No text to copy has a token**: a snippet names the variable or the file the client reads, and `invite` prints the token once, apart.
- A server older than the list answers 404 for it: the panel then has the calls alone, and says it cannot know a first read.

### Since the person last looked
`ui/src/away-work.ts` tells what agents did while a design was out of sight, to a person who comes back: no history to browse.

- **What they last saw is the design as their view showed it in front and current**: the page visible, the design its active tab, the
  link live, every known change applied. The page keeps it, with the drafts: one loaded again has seen nothing, and tells nothing.
- **It counts what agents changed since and still differs from that.** Each change comes to the page with its author. Work done and
  undone meanwhile is nothing; what they had seen and an agent took back is a change. So are the comments agents resolved or replied to.
- **An absence ends at the last change the server had made when they came back**, not at the last the page has: it may still be on its
  way. The list `work` says which it is, so it is asked for at each return. It also says who made changes that came all at once.
- **What is not known is said, with no count**: another opening of a design that differs, a list as long as it may be, a comment nobody is
  known to have resolved, a list the server lacks or does not give (asked three times). What was told before stays.
- **It moves nothing until "Review changes"**: no focus, camera, selection or tab, and it is said aloud once. What is typed in a field is
  kept first, and the review waits for one that is refused. "Back to my view" goes back to the view before the first step. Left
  unanswered, it stays, and the next absence adds to it. Dismissing it forgets the summary alone, never a draft.
- The app goes through the steps in the Agents panel. A browser has no such panel: the card itself has the steps, for a reader too.

## On this machine alone
- **Whoever passes the `Host` and `Origin` checks** of the app's server or of `serve` has the rights of a program of this
  machine. A request with a proxy's headers is refused, but a proxy that adds none and rewrites `Host` cannot be told
  apart: never put one in front.
- **`serve` reads and writes nothing outside its folder**, links followed: each path is looked at again before each use
  (`folder.ts`).

## The remote server
The order of the checks is on `serveRemote`; `remote.test.ts` has what each must refuse, and a new route or tool adds
its own there.

- **Only a credential gives a right.** A code gives one, and is none. No address, forwarded header, identity header or
  client's name does. `Host` and
  `Origin` must be those of `--url`. It listens on 127.0.0.1, and Tailscale Serve or
  Cloudflare Tunnel has the TLS. The second is open to the internet: nothing here counts on something before it.
- **An agent calls the MCP, a person everything else**; both may send images, a person's page at the same address as a program
  (`/projects/<id>/images`): what is pasted or dropped there, and the images of [copied layers](shared-editing.md#copied-layers). Its session must
  say its `Origin`, and its access must be to write. An identity is the credential's: two agents
  of one name have their own claims, checkpoints, undo and transactions. Only a token's hash is kept, and every token ends.
- **Access is asked of the database each time, never remembered**: at the request, when a queued write's turn comes
  (`DocumentHost.during`), just before a file or an image is kept, and before the answer. What is open ends within about
  a second of a revocation. Only a write already begun goes on to its end.
- **Projects share nothing**: documents, transactions, images, fonts, renders and browser are each project's. What a
  caller names is looked for in one project alone, once their access to it is checked: the one the reference of an agent's call names, or that
  of a person's URL. One they may not reach answers as one that does not exist, in the same words, and is named nowhere. No project's
  folder holds another's, or the server's data.
- **An agent has one address, `/mcp`, and each call says its project** (`packages/mcp/src/projects.ts`): in the reference of its
  design, or as `project` for what makes a design or an image. The server keeps no project from one call to the next and guesses none: a call
  that says none is refused, with what to give. The project is found before the tool runs, which then has that project's services
  and nothing of another. Tools and instructions are those of what the agent may do in one project at least; a write in one it
  may only read is `read-only`.
- **To list opens nothing**: `list_files` reads the folder of a project that is not open. One that is broken or slow
  is said `unavailable`, and holds back no other: its folder is waited for 5 s, then its files, read one at a time and again only once
  they changed, 5 s more. A design not read by then has `pages: null`, and the next list goes on from there.
- **No path goes in or out.** A design is `opendesign://<project>/<document>`. Any other name gets one same refusal,
  whether something is there or not. What a message leaves out goes to the log.
- **The page's own text is given in Brotli, and nothing else is compressed**: its HTML, script and style are the same for
  everyone (`page-files.ts`). An answer about a design, a person or a session never is, nor a socket: its size would
  tell what it holds.
- **A 503 says that nothing was done only with our mark** (`NOT_RUN`), given before the call ran, as the server stops. The
  bridge tells any other as unknown, a proxy's or that of a server of 0.1.0: an agent told "refused" writes again.
- **Images are downloaded from public addresses alone**, checked on what the name resolves to and at each redirect; the
  connection goes to the address checked (`address-rule.ts`).
- **The files say what the designs are, `access.sqlite` who may reach them.** `access rebuild` finds the designs again and
  never gives an access.
- Known limits: a project has 50 designs open at most, and one an agent opened stays open until the server restarts.
  The history says "human" for every person.

### Signing in a device
A person signs in with a code that works once; an agent has a token, which no code gives. The addresses, the messages and
what reads a link are in `packages/core/src/invitation.ts`, the rules of use in `access-store.ts`, a program's client in
`invitation-client.ts`.

- **A code is for one person and one project**, 5 minutes unless `--expires` says otherwise. It gives one device, which then is
  that person everywhere they have an access, for `--days`. `POST /auth/invitation` says who and what it is for, and uses nothing:
  a client shows it before the exchange, as the page does. No `GET` takes a code. Revoking the invitation ends the code, or the
  device it gave.
- **The exchange is one transaction**: of two at once, one has a device. The project's grant is looked at in it. A project removed
  or taken back gives no device, and the code is not used.
- **An answer may be lost.** The client makes an `attempt`, random and in memory alone, and sends the code again with it: for 10
  minutes it gets the same device, a page as a page and a program as a program. Nobody else does, and a page loaded again has lost it: that takes another code.
- **A page has a cookie, a program a token.** `POST /auth/session` never gives a page its token, and `/auth/device` refuses a page.
  The cookie lasts as long as the device, and signing out ends both. A token typed in a page still gives 7 days at most.
- **The code is in a link after the `#`**, which no server is sent. A page takes it out of its address before anything else
  (`takeInvitationCode`), as that is also where the name of a design is. It is never kept or logged, by either side, and no message
  repeats it. A browser may have noted the link in its history as it opened it: by then the code is used, or soon ends.
- **The app looks before it uses** (`desktop/src/invitations.ts`), and sends a code only
  to an address the person finished typing: half of one may be another's. The window's page has the code while it is typed, the main process until it was used, and each answer is known by a
  number. A code gives nothing that is kept until it is taken.
- **What a device keeps is its credential alone**: the browser's cookie (`HttpOnly`, for this host), or the app's token with the
  system's keeper of secrets. Where there is none, it is in memory alone, and the client says that closing it takes another code.
- **Older versions meet it.** A change of `access.sqlite`, or of the format of a design, that an older version would read wrong takes
  a new version of it: the older one then refuses it, and `agentdesign update` stops rather than go back on it (`newer-data.ts`). The table of codes is added to `access.sqlite` without a new version of the file, so an older server
  opens it: the devices are tokens like others there. It takes no code, and `invitation-client.ts` says so.

## Rendering
The tools that render run on Playwright's Chromium in `serve` and remote (`chromium.ts`), on the hidden render window in
the app (`render-window.ts`). What is asked of the page is shared (`page.ts`), so only the engine differs.

- **A design is untrusted content.** Its page has no script and no network, and Chromium's sandbox stays on. It gets itself,
  the cached fonts and the images its artboard names, under one CSP (`capture.ts`); any other request is refused.
- **A render holds no write back**: it is of the revision read when the tool was called, staged changes included. Its wait,
  time and bytes are bounded (`chromium.ts`), and a crash or a timeout fails that call alone.
- **`export_file` writes where its agents are** (`export-files.ts`, #5): the app and `serve <folder>` have it, for agents of this
  machine, and a remote server gives `ToolServices` no `files`, so its agents are not served it. A file is whole or not there,
  and takes the place of another only when the call says so.
- **A PDF is printed with a page for each node** (`printNodes`), then cut to the node's size (`pdf.ts`): Chrome rounds pages to
  whole points. What Chrome wrote otherwise than expected is refused, never guessed.
- **`bun run parity`** compares the two engines. All they may differ by is in
  `packages/desktop/tests/parity/compare.ts`, with why; everything else must be the same.

## Adding a tool
1. `packages/mcp/tests/fixtures/tool-inventory.json` lists each tool with the services it needs, its routing and its
   transaction mode: `check` fails until the new one is in it (command below).
2. Have the shared trace call it (`packages/mcp/src/testing/host-trace.ts`), or say in `NOT_TRACED` (`host-trace.test.ts`)
   where its host is tested.
3. Say what names its project on a remote server (`namedBy`), give its call in `packages/mcp/src/testing/every-call.ts`, which plays it on a project
   it may not reach, one it may only read and none at all, and add its own refusals to `packages/server/tests/remote.test.ts`.
4. Write its tables in [mcp.md](mcp.md) again: `UPDATE_MCP_REFERENCE=1 bun test packages/mcp/tests/reference.test.ts`, and count
   what it adds to what agents read (`UPDATE_CONTEXT=1`, below).

**An agent is told only of what it is served.** One value, the `Connection` (`packages/mcp/src/connection.ts`), decides the tools
registered and every text: instructions, descriptions, guide, prompts. A text that names a tool some connection lacks takes the
connection and says otherwise there; `connection.test.ts` reads them all on the four `PROFILES`. A tool that reads what only
writes make has `forReaders: false`.

```sh
UPDATE_HOST_TRACE=1 bun test packages/mcp/tests/host-trace.test.ts && bun run fmt
```

It writes both fixtures again. Each line of their diff is a behavior that changed: the owner decides it, and the PR says it.

**What agents are given to read is counted**, in UTF-8 bytes on each of the four `PROFILES`: the instructions, each tool and each
of its parameters, each prompt, each topic of the guide, alone and as the whole answer (`context.test.ts`). `check` fails when one
differs from `packages/mcp/tests/fixtures/context-baseline.json`, less included, and lists what changed, the largest first. Paste that
list in the PR with what the new text is worth, then accept it:

```sh
UPDATE_CONTEXT=1 bun test packages/mcp/tests/context.test.ts && bun run fmt
```

The file has no total, so two branches that change two tools merge; after a conflict in it, run the command again. The totals have
ceilings, in that test, which the command does not raise. Bytes are what we send: how many tokens a model gets of it is its
client's to decide: it may show one of the two forms of an answer, or load a tool only when it is asked for.

## Adding a host
`runHostTrace` plays one session of agents, a person and another program. The memory host, the document service and the
app all give the same `host-trace.json`, and a new host must too.

1. Implement `TraceHost` (`@opendesign/mcp/testing`) on the real host, never a stand-in, started as on a first launch.
2. Test that `traceDifferences` with the fixture is empty, as `packages/server/tests/host-trace.test.ts` does, or
   `packages/desktop/tests/smoke/host-trace.ts` for one that needs Electron. Put it in `check` if it needs no browser.
3. A difference is a bug of the new host, not a reason to change the fixture.
4. Give its `place` to the MCP server, for `get_guide` with `access`, and test that it serves what a profile of
   `packages/mcp/src/testing/profiles.ts` says. A new set of services is a new profile.

## Reading `bun run perf`
Compare runs of one machine, never two at once. `drag` moves one artboard 40 times: it says nothing of long or multiple
drags.

The second table says where `open.paintedMs` goes, one phase after the other. A person waits for the first two:

| Phase | Until |
|---|---|
| file load | the page says that it has the document (`open.loadedMs`) |
| first useful frame | a frame is painted with an artboard where it stays |
| until the run watches | the page, busy with that frame, answers the run |
| scene settling | the canvas is quiet two frames in a row |
| fonts and images | those of the scene are there |
| final wait | two more frames went |

The last four are mostly the run's own waits, four frames at least. One opening says little: `-- --opens=10` gives medians
and how far they spread. The file is opened from Home at rest, where a page waits for it (`next-page.ts`): one opened
from another document, or as the app starts, also waits for its page to start, as every file did before (#9).

## Reading `bun run cold-open`
A browser with nothing kept opens a design of a remote server, on a connection of 20 Mbit/s and 40 ms given by Chromium.
"Usable" is the first paint with a node of the design, "settled" the last change of the canvas. Medians of three on
2026-12-29, on an AMD Ryzen 7 H 255 that other work kept busy: compare the columns, not the days.

| Nodes | Text of the design (bytes) | Reading it (ms) | Usable, page as it is (ms) | Usable, in Brotli (ms) | Settled, page as it is (ms) | Settled, in Brotli (ms) |
|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 557,989 | 23 | 2,061 | 1,237 | 2,094 | 1,289 |
| 5,000 | 2,805,364 | 77 | 3,413 | 2,407 | 3,797 | 2,835 |
| 20,000 | 11,239,310 | 264 | 6,711 | 5,890 | 7,943 | 7,299 |

The page's files are 2,348,746 bytes as they are and 530,622 in Brotli, for work done once as the server starts (0.13 s for the script on an idle machine).
On a large design most of the rest is its text, which stays as it is.

A view that comes back does not pay for it again. In characters of messages, the same for 1,000, 5,000 and 20,000 nodes:
562 for a rename made elsewhere, 1,478 for one missed while the link was cut, 1,684 for one of its own sent as it comes
back, and no read of the text. It is given again, to who may have it, when the server is another run, or when more
changes were missed than it keeps (`MAX_KEPT_CHANGES`).
`reconnect-cost.test.ts` holds this in `check`.
