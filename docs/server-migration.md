# Moving the documents to a server: what must not change

The baseline of the server migration, recorded before any document changed owner. It has three parts:
a trace that every host runs, an inventory of the MCP tools, and the performance of the desktop app.

## The trace

`runHostTrace` (`packages/mcp/src/testing/host-trace.ts`) plays one design session against a host: agents call its MCP
server over HTTP, the human acts in the window, and another program writes on the disk. For each step it records who
did it, the reply or the refusal, and a fingerprint of the canonical JSON of each document the step changed. An undo
shows the fingerprint of the step before it, so a change in undo grouping shows even when the final design is the
same. Whole documents are kept at the end of some sections, with the authors of their comments and checkpoints.

| Section | What it holds a host to |
|---|---|
| files, card | creating, opening and listing files, then a design built with the document tools |
| every other document tool | each tool the card does not use, once |
| refused changes | the reason and the words of each refusal, with the document unchanged |
| comments and authors | who wrote what, for two agents and the human |
| two copies with the same IDs | a call goes to the `file` it names; without it, the ambiguity error |
| a rename during an outstanding request | the request is at the document when the file moves, and goes on: it answers after it, the former path still leads to the document, no write is lost |
| a staged transaction | nothing shows before the commit, one undo step after it |
| every undo step | undo to the start, then redo, one fingerprint each |
| a file another program changes | the save fails and leaves their file alone; opened again, the document is theirs, without its old history |
| a bundle with a missing image | the bundle has the image there is, the design opened from it is the same and still names the missing one |
| a file named only | `create_file` with a name goes to the projects folder |

Three hosts run it, and each must give `packages/mcp/tests/fixtures/host-trace.json`:

- the memory host, in `packages/mcp/tests/host-trace.test.ts` (part of `bun run check`);
- the document service on a real folder, in `packages/server/tests/host-trace.test.ts` (part of `bun run check`);
- the real app, in `packages/desktop/tests/smoke/host-trace.ts` (part of `bun run smoke`).

### What is normalized

The trace sets the time of every command, so times are compared as they are. Only these are replaced:

- the random suffix of each ID, by `s1`, `s2`… in the order they appear, and lists that are sorted by ID;
- transaction IDs and the feeds of the `wait_for_changes` cursors, by a number in the order they appear;
- the host's folders;
- the clock of the process: `modified` in `list_files`, `time` in `wait_for_changes`;
- the app version and the text of `get_guide`;
- the message of a failed save, and of the file errors `already-exists`, `invalid-file`, `read-failed` and
  `write-failed`: these are the system's words. Their reason is compared.

### Adding a host

1. Implement `TraceHost` from `@opendesign/mcp/testing`. It needs the URL of an MCP server with the services `assets`,
   `app` and `transactions`, an empty folder, and functions for what the human does. Drive the real host: a stand-in
   proves nothing. Start it as on a first launch: no document open, no known file, an empty projects folder. A run
   after another in the same place differs, and that is no bug of the host.
2. In a test of the new package, compare `runHostTrace(host)` with `host-trace.json` through `traceDifferences`, which
   must return an empty list. `packages/desktop/tests/smoke/host-trace.ts` is the example to copy.
3. Add the test to `check` when it needs no browser, else to the smoke run.
4. Keep the memory host and the app in the suite: the app is the document service as a person has it, its window and
   its server in two processes.

A difference is a bug of the new host. Change the fixture only for a behavior the owner decided to change, in a PR
that says so. This writes it again, for the review to read its diff:

```sh
UPDATE_HOST_TRACE=1 bun test packages/mcp/tests/host-trace.test.ts && bun run fmt
```

### What it leaves out

- The six rendering tools and the two font tools: they need a browser, the system's fonts or the network. The smoke
  test covers them (`render.ts`, `checks.ts`, `tools.ts`, `fonts.ts`), and `bun run parity` compares the rendering tools
  between engines.
- The words of `get_guide`, tested in `packages/mcp`.
- Gestures, drafts and selection in the editor: the smoke test and `shared-editing.md`.
- Crashes and two processes on one file: `packages/server/tests/store.test.ts` and `save-design.test.ts`.

## The tools

`packages/mcp/tests/fixtures/tool-inventory.json` lists every tool (58 when it was recorded) with the services each needs, its routing and its
transaction mode. A tool that appears, disappears or changes one of these fails `check`. The same test starts servers
with fewer services and compares the tools they serve. The smoke test compares the app's list with the registry.

A new tool is added to the inventory with the command above. The trace must call it, or `NOT_TRACED` in
`host-trace.test.ts` must say where its host is tested.

## Performance of the desktop app

### Before: the documents in the window

`bun run perf`, three full runs on 2026-12-26, when the window still had the documents, one after the other on an idle
machine: AMD Ryzen 7 H 255 (16 logical CPUs), 46 GB, Linux x64, Electron 45.7.0, Xvfb at 1920 × 1080. Lowest and
highest value; times in ms, memory in MB. `typing` and `drag` were added for this baseline and come from the last two runs.

| Measurement | 1k-many | 1k-few | 5k-many | 5k-few | 20k-many | 20k-few |
|---|---:|---:|---:|---:|---:|---:|
| `open.loadedMs` | 149.7–161.5 | 152.1–157.5 | 209–213.8 | 210.8–215.9 | 391.4–394.4 | 382.2–392.5 |
| `open.paintedMs` | 233–266 | 232.5–248.9 | 449.2–465.9 | 432.2–447.9 | 1232.6–1233.5 | 1048.7–1050 |
| `typing.keyMs` | 32.4–32.5 | 32.5–32.6 | 32.4–32.7 | 31.9 | 32.5–32.7 | 93.3–93.6 |
| `typing.worstMs` | 33.4–33.6 | 33.5–33.8 | 33.4–33.7 | 35.1–36 | 33.8–35.7 | 135.9–141.6 |
| `typing.savedMs` | 21.8–23.6 | 21–23.9 | 34.6–37.8 | 33.1–37.3 | 104.8–130.3 | 121.5–125.4 |
| `drag.medianMs` | 16.7 | 16.7 | 16.7 | 33.3 | 16.7 | 116.7–133.2 |
| `drag.p95Ms` | 16.7 | 16.7–16.8 | 16.8 | 33.4 | 33.3–33.4 | 116.7–133.4 |
| `drag.worstMs` | 16.8 | 16.8 | 16.8 | 33.4 | 33.4 | 116.7–133.4 |
| `drag.savedMs` | 12.5–20.3 | 12.2–21.2 | 29.1–30.6 | 29.3–32.6 | 108.8–113.7 | 228.5–235.1 |
| `setStyles.answerMs` | 6.2–6.7 | 6.1–7.6 | 7.5–8.4 | 8.1–8.3 | 16.9–17.6 | 95.8–102.6 |
| `setStyles.canvasMs` | 23.8–29.6 | 26.1–29.8 | 15.1–24.2 | 24.9–26.1 | 51.9–53.9 | 102.9–104.4 |
| `setStyles.diskMs` | 11.4–16.2 | 12.4–15.4 | 30.8–33 | 31.1–32.8 | 105.4–109.9 | 106.2–112.5 |
| `ipc.save.ms` | 4–4.7 | 3.3–4.3 | 6.4–7.3 | 6.5–7 | 14.9–15.3 | 14.6–15.3 |
| `ipc.read.totalMs` | 9.9–10.9 | 10.4–11.3 | 41.8–45.7 | 45–47 | 162.7–169.7 | 160.3–164.8 |
| `memory.rendererMB` | 168.1–168.8 | 163–164.8 | 235–237.8 | 229.5–232.4 | 365.2–367 | 359.7–360.2 |
| `memory.rendererHeapMB` | 11 | 11.1 | 12.9–13.1 | 12.3 | 39.3–39.4 | 42.3–42.7 |
| `memory.mainHeapMB` | 18.4–20.1 | 18.3–20 | 18.5 | 18.3–18.4 | 40.8 | 40–40.2 |

`many` is 20, 100 and 400 artboards, `few` is 2. `typing.keyMs` goes from a key to the second frame after it, so 32
is the least it can say at 60 Hz. `drag` gives the time of a frame while one artboard follows the pointer. `savedMs`
goes from the end of the gesture to the file on disk. `setStyles` is an agent's edit, and `ipc.read` a read of the
whole document from the renderer, which the move to the server took away with what it measured.

### Now: the documents on the app's server

The same machine on 2026-12-27, with the documents on the server: two runs, lowest and highest value.

| Measurement | 1k-many | 1k-few | 5k-many | 5k-few | 20k-many | 20k-few |
|---|---:|---:|---:|---:|---:|---:|
| `open.loadedMs` | 153.4–161 | 156–164.7 | 216.4–219.3 | 210.4–217.9 | 511.2–527.2 | 506.2–515.9 |
| `open.paintedMs` | 249.3–266.5 | 248.7–266.3 | 465.4–481.4 | 465.5–466.5 | 1382–1382.3 | 1215.4–1215.9 |
| `typing.keyMs` | 32.4–32.5 | 32.3–32.4 | 32.5–32.7 | 31.8–32 | 32.5–32.7 | 75.3–75.5 |
| `typing.worstMs` | 33.5–33.8 | 33.6–34.2 | 33.9 | 35.3–39.2 | 35.1–36.8 | 122.2–123 |
| `typing.savedMs` | 20.2–23.5 | 19.9–20.2 | 34.4–35.5 | 33.7–35 | 108.7–112 | 118.1–120.7 |
| `drag.medianMs` | 16.7 | 16.7 | 16.7 | 33.2–33.3 | 16.7 | 83.3–83.4 |
| `drag.worstMs` | 16.8 | 16.8 | 16.8 | 33.4 | 33.4–33.5 | 100.1 |
| `drag.savedMs` | 10.1–24 | 10.6–13.4 | 30.3–31 | 30.1–33 | 107.3–108.8 | 208.9–226.6 |
| `setStyles.answerMs` | 4.2–4.4 | 3.4–4.1 | 4.4–4.8 | 4.3–4.9 | 8.6–9.1 | 8.2–8.5 |
| `setStyles.canvasMs` | 28.6–30.1 | 28.5–29.3 | 27.7–29.2 | 28.1–31.5 | 47–49.4 | 89.9–90 |
| `setStyles.diskMs` | 14.1–16.3 | 11.9–16.8 | 35.9–36.1 | 36.9–37.9 | 104.6–106.3 | 106.4–108.2 |
| `memory.rendererMB` | 172.1–174.2 | 168.4–169.5 | 236.6–238.8 | 234.6–236.2 | 370.6–409.5 | 391.3–392.6 |
| `memory.mainHeapMB` | 14.5 | 14.5 | 25.5 | 25.1–25.2 | 23.6 | 23.5 |
| `memory.serverHeapMB` | 17.3 | 17.2 | 21.3 | 21.2 | 78.5–79.3 | 78.2–78.5 |

- **Better**: an agent's answer no longer waits for the page to paint (96 to 103 ms before on `20k-few`).
- **Worse**: at 20,000 nodes, a document is there 0.1 s later, since its text goes through the server, and its page
  and the server each hold it. An agent's edit takes a few milliseconds more to show, less than a frame.
- **The rest is the same.** A tab's page loads while the server reads the file, which is parsed once there; without
  either, opening took 50 to 250 ms more.
- `open.loadedMs` ends when the page has the document and says so, as before.

### The budgets

`scripts/perf-budgets.json` keeps every budget it had. The new measurements got theirs from the second run with
`bun run perf -- --write-missing-budgets`, which adds the missing ones and never changes another.

### Budgets exceeded

The first two lines and `setStyles.canvasMs` were there before the documents moved to the server, which put the second
under its budget. The third is now exceeded in most runs, by less than 6 ms.

| Budget | Measured | Since |
|---|---|---|
| `1k-many`, `1k-few` · `open.paintedMs`, 224 | 232 to 266, every run | before the move; the cause is not known yet (#9) |
| `20k-few` · `setStyles.answerMs`, 33 | 96 to 103, every run; 8 since the move | a change before the move made the answer come after the long frame, no longer before |
| `5k-many` 24, `5k-deep` 32, `5k-shadows` 28 · `setStyles.canvasMs` | over by about 5 ms at most, in one run of several | less than one frame; `5k-many` and `5k-shadows` also missed it before the move |

### What to know when reading it

- **Small requests**: one that read the whole document paid `ipc.read.totalMs`, about 165 ms at 20,000 nodes. The
  server holds the session, so there is no such message.
- **After a save**, the whole file is parsed again to record its images, about 80 ms at 20,000 nodes. No line above
  shows it. It no longer blocks the window's process, but it does block the server's, and so the other documents.
  Reading a file parses it once.
- **Long drags**: a gesture copies its history at every step. `drag` moves one artboard 40 times, too few to show it: do
  not read `drag` as proof that long or multiple drags are fast.
- **Opening a small design** is over its budget (#9): compare `open.paintedMs` of the 1k files with the
  values above, not with their budget.

The slow frames of `20k-few` (93 ms a key, 117 to 133 ms a drag) were not profiled. Its artboards hold 10,000 nodes
each, so layout is the likely cost, and moving the documents would not change it. A new host is compared on the same
machine, against these values, one run at a time: two at once distort each other.

## The document service

`createDocumentService` (`packages/server/src/document-service.ts`) holds the documents of one environment, for
any host: `agentdesign serve`, and the server of the desktop app, which has no other path. It has no file system,
no network and no window: a host gives it what it read, and the functions that read and save a file.

- **One session and one queue a document** (`document.ts`). Agents' calls, a person's (`human`) and the saves run one
  at a time in the order they were asked. A call for one document never waits for another, looking for the one that
  holds its IDs included; opening files is one at a time. A staged transaction is a copy: its reads and writes do not
  wait for the document either.
- **What names a document.** Its ID stays when it is renamed, read again or left by its last view. Its generation rises
  each time it is read from its file again: a session is then a new one, and everything of the former one ends (writes
  under way, transactions, waits). Both, with the service's ID, make the token of `DocumentHost.current`. Its path is
  only where its file is. A document with changes not on disk is never read again over them. The IDs last as long as
  the service: nothing keeps them on disk. The remote server names a design by another ID, which its database
  keeps (below).
- **Views.** Closing one, the last one too, closes no document. Closing the document does, for everyone.
- **Open or cached.** A document is open while a view shows it, or once an agent opened it or used it. Otherwise it is
  cached: its session stays, so a page loaded again finds its history, and a call reaches it by its `file` only. It is
  never the reason another call must say which document it means. At most 8 are cached.
- **Two feeds.** `wait_for_changes` gives agents summaries, claims included. `follow` gives a view the text at a
  revision, then the patches of each change after it, numbered with none left out: what is sent to a view over a
  network (below).
- **Saved before or after the answer**, as the host chooses (`savesFirst`). Before: a write that cannot be saved never
  happened, for the history and those who follow too, and fails with `save-failed` or `save-unknown`. After: as the app, it is answered
  at once and `lastSave` tells how the save went, and ending the service gives the documents it could not save. A file
  that was only read is never written. The app uses the second, so the trace runs it; `serve` uses the first.

- **A person's gesture holds agents' writes** (`reservation.ts`): they wait, 5 s at most, then get `busy` and
  never land. Reads do not wait. What the gesture made comes as one edit: `shared-editing.md`.

## The views over a network

A view of a document that lives on a host. The messages, their validators and the addresses are in
`packages/core/src/sync-protocol.ts`, the client in `sync-client.ts` beside it, the same in Electron, in a browser and in
tests: `connectDocument` (`packages/ui/src/sync.ts`) gives it the network of a page. The host's side is
`packages/server/src/sync-hub.ts`, its sockets and HTTP answers `sync-http.ts`. `agentdesign serve` has it, on the port
and behind the `Host` and `Origin` checks of the MCP. The page in a browser uses it, and so do the app's pages, over the
IPC of their window (both below).

- **One WebSocket is one view of one document** (`/sync/socket`). `hello` offers protocol versions, the document format,
  and the features wanted (`write`, `presence`, `state`, `visibility`). The reply, `welcome`, gives those granted and the
  environment, the document, its generation and the view. A message for a former generation is ignored, or refused when
  it is a write; a change or a `beat` of a later one makes the client connect again. The view's ID is a secret between
  the two: the others know it by a number.
- **The text comes over HTTP, the changes over the socket.** The host follows the document before it says `welcome`, so
  the text read after it is at that revision or later, and no change is missed. The client holds what comes early,
  drops what comes twice, and applies the rest in order. For one missing 2 s, which `beat` tells too, it connects again.
- **Connected again**, a view gets the changes after the last it has: the host keeps 500 of them, 16 MB at most. Past
  that, or once the file was read again, it reads the text again. What the person asked and has no answer for stays.
- **An operation** (an edit, a command, an undo, a redo) has a number in its view and the `base` it was made over. The host looks
  first for the answer it gave to that number: the same message gets it again, another one is refused
  (`operation-reused`). Then only it compares with what others did after `base`: a command that writes the same path, or
  one inside or around it, is a `conflict`; an undo or a redo with anything unseen is `stale`. The answer and the change
  may come in any order: the client answers its caller once its copy holds the change.
- **What cannot be known is said.** The host knows a view for 10 minutes after its link is lost, and its last 256
  answers. Past that, or restarted, it gives a new view ID: what had been sent ends as `uncertain`, never sent again; what
  had not is sent when the file was not opened again since (same environment and generation), else ends as
  `expired-generation`, as does what is asked while the text of the new opening is read. A save that may have reached the
  disk (`save-unknown`) is `uncertain` too. A command that was not made is kept in `drafts` until who made it decides.
- **Resources**: `/sync/documents/<document>/<generation>/` and `snapshot`, `images/<hash>` or `missing-images`, with
  `?view=<view>`. Only a view connected to that document reads them, and an image only when the document uses it.
- **What is apart from one document**: `/sync/files`, `/sync/library`, `/sync/fonts`, and the same with `/<hash>` for a
  thumbnail, an image or a font. Only the designs of the folder, the images they use and the cached fonts are there.
- **Each view has its own selection.** Without a `file`, `get_selection` prefers the most recently focused visible
  design. If all browser pages are hidden, it uses the last design still selected on one of them. Switching to
  Home or another design deselects that tab. With no design selected, the call reports `no-document-open`.
  With a `file`, it can also return the last selection of a background tab. Once all views of the file close, `nodes`
  is empty and `viewed` is `false`.
- **Page visibility** is optional. The greeting uses a boolean for focus. With both `presence` and `visibility`
  granted, the selected tab can then send `"hidden"` as its focus state. Other views still see a boolean.
- **A link that is dead** is noticed by both sides from `beat`, every 15 s. One that carries something long is not: what
  the host receives counts, and the client asks again only for what has left. A view that lets 64 MB wait is cut, and
  resumes.
- **Who asks** is the host's to say (`SyncCaller`): any program of this machine for `agentdesign serve`, a verified person
  for a remote one, whose views and resources are then its own. Its access is asked again before each message, each way.

- **One view edits at a time**, and `take-over` makes it another; the rest only follow. What the person does shows before
  the answer, and gestures hold agents' writes: `shared-editing.md`.

- **`state` says what no change holds**: where the file is, whether there is something to undo, a save that failed, the
  artboards agents work on, the comments they claimed, and those one can take back the work of.

## The server with no window

`agentdesign serve <folder>` (`packages/server`) is a prototype: one folder, loopback only, no Electron.

```sh
bun run install-browser      # once per machine: headless Chromium, about 300 MB, in Playwright's cache
bun run serve ./designs      # builds dist/serve.mjs and runs it on Node (--assets <folder>: another image library)
bun run smoke:serve          # the end-to-end test: that build, a real MCP client, that Chromium
```

- **A document** is one of the document service above.
- **A write is saved before it is answered.** When it cannot be, it is taken back and the call fails with
  `save-failed`, so a commit that failed can be made again. Each write is its own undo entry, where the app merges
  those less than 250 ms apart.
- **A file another program changed** is never written over; `open_file` reads it again.
- **Paths** are resolved, links followed, and refused outside the folder; asked again before each read and write. A
  link swapped in between that check and the write itself is not caught: no tool makes a link, so only a program of this
  machine can, which writes where it wants anyway.
- **It is for this machine.** Whoever passes the checks of `Host` and `Origin` has the rights of a program of it. A request
  with a header that a proxy adds (`X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP`…) is refused; a proxy that adds none
  and writes `Host` over cannot be told apart: never put one in front. The remote server is for that.
- **Images** come from the app's library on this machine, or the folder given with `--assets`. The images of each
  file read or saved are recorded there, so that a cleanup in the app keeps them. One whose file is damaged is missing
  from the renders, and `missing-image` for `lint`.
- **Downloaded fonts** come from the app's, or the folder given with `--fonts`, which is only read.
- **Not there yet**: adding images and fonts; `missing-font` in `lint`, whose answer says so (`notChecked`), since the
  server does not know which fonts are installed; an image library for each project; a way for a person to rename or
  close a file (viewing one is below).

### The page in a browser

`http://127.0.0.1:<port>/` is the app's own renderer: one entry (`packages/ui/src/main.ts`), one build
(`dist/renderer`), the same scene, panels and dialogs. With the preload's bridge it is the app; without, it is
`browser.ts`, a client of the views above. What differs is given to the renderer, never asked by a component of where it
runs: `capabilities.ts` (has it a menu and file dialogs) and `resources.ts` (where a hash is loaded from).

- **It edits**, one page at a time: the canvas, the text, the layers, the properties, the comments. Only the page the
  server handed out may: a WebSocket whose `Origin` is another's is refused. What the design did not take stays in a
  bar over it until the person makes it again or drops it (`shared-editing.md`).
- **Each page has its own tabs, camera and selection.** Its tabs live in its session storage and its document in the
  address, after `#`. Opening one moves no other view and no agent. A page keeps at most 50 tabs.
- **Uncommitted fields** are settled when switching tabs. If another view takes over first, the sharing bar keeps
  the input for copying or discarding. These field drafts live in the tab's memory. The browser asks before leaving
  with unsent work, and the app reports it before close.
- **What it reaches** is set by its CSP: its script, its style and `/sync/`. Never the MCP beside it, nor another site
  that a design would name.
- **The document keeps its `asset://` references.** They become addresses only in the elements the scene draws. The
  view's ID in those addresses is never in the document, so neither in a saved file nor in an export.
- **What is missing is said**, once for each document: an image the host does not have, a family neither downloaded on
  the host nor installed on the device, and what is drawn in its place.
- **It connects again by itself**, and takes what it missed or reads the text again. A file deleted, or a server
  stopped, is said over the last thing seen.

Not there: adding an image or downloading a font, creating, renaming or deleting a design; this page on the remote
server below. A family that the system replaces by one of its own (Arial by Liberation Sans on Linux) counts as
installed: a page cannot tell.

## The app and its server

The window has no document: each tab is a page of the views above, and everything else, the history, the agents,
the library, the fonts, Home's list, is on a server. There is no other path: the session in the window is gone.

```
Electron main ── starts, private channel ──► dist/app-server.mjs   (Node, utilityProcess)
     │                                            │ HTTP and WebSocket on 127.0.0.1
     └─ IPC ── pages (sandboxed, app://renderer)  └─ agents: 127.0.0.1:7431/mcp
```

| File | Role |
|---|---|
| `packages/server/src/app-host.ts` | the server of the app: `createWorkspace` on the whole disk, with what the app had around it |
| `packages/server/src/app-channel.ts`, `app-process.ts` | the channel to the process that started it, both ends |
| `packages/server/src/host-protocol.ts`, `host-http.ts`, `host-client.ts` | what a server says of itself and does beside the documents (open, rename, export, trash…) |
| `packages/server/src/handover.ts` | one design from one server to another |
| `packages/desktop/src/server-link.ts` | starts or joins one, starts it again, ends or leaves it |
| `packages/desktop/src/page-links.ts`, `page-requests.ts`, `page-channel.ts` | what a page may ask: the socket of its own document, and a closed list of requests |
| `packages/desktop/src/renderer-protocol.ts` | the pages' files, and what a server answers to the reads of a view |

- **The server cannot draw.** It asks the process with the window, over the private channel: a capture in the hidden
  render window, a thumbnail made smaller, the trash, a tab to show. A joined server has its own Chromium, and asks nothing.
- **A page has the preload, so it is always the app's.** `app://renderer` serves the packaged files alone. A server's
  answers pass through it as JSON, pictures and fonts, any other type being refused, and the socket of a view through
  the IPC. No page is loaded from a server, none navigates, and its CSP lets it reach no address, that server's included.
- **A page is told its document, and asks for that one alone.** The main process says which, and does not read what the page
  then says to the server: that is the app's own code, and what keeps a design from running any is the CSP and the
  sanitizing. It is no boundary between two tabs.
- **Started or joined.** On start, the app asks what is at the MCP's port:

  | There | The window |
  |---|---|
  | nothing | has a server of its own, where agents reach it |
  | `agentdesign serve` it understands | asks the person: join it, or go on without agents |
  | one of another version, or format | has a server of its own that no agent reaches, and says why |
  | another program, or another window's server | the same |

  `bun run dev -- --join=http://127.0.0.1:<port>` joins one without asking, on this machine only, and by the same rules:
  never another window's. A joined server shows its folder alone, writes in it alone, bundles included, and the bar of
  the window says that it goes on once the window closes. One that comes back is joined again when it is of the
  same folder.
- **Closing the window.** What is being typed or dragged is ended and reaches the server first. A server of the window's
  own then writes everything and ends; when a file cannot be written, nothing closes, the window names it, and asking
  again discards that change and no later one, a change that only the page has included. One that does not answer in
  30 s is told of. A joined server is only left: its documents stay open, its agents go on, and nothing is asked of it,
  so a tab closes on one that went.
- **A crash.** A page that dies is loaded again and finds its document and its history. A server of the window's own is
  started again, three times a minute at most, and each tab opens its file again: what was not on disk yet, the history and
  the transactions are lost, and the window says so. A joined one is waited for.

Not there: joining a server on another machine; a window that shows two servers; agents that find the window's own server
when its port is taken.

### Switching a design, and back

One process writes a design at a time. `release` on the server that has it, then `take` on the other:

1. `release` first ends what the person is doing in the design's tab, and lets go of nothing when some of it would be
   lost. It holds agents' and people's writes, ends the transactions, saves, reads the file again and compares it
   with the document. It keeps a copy in `.opendesign-recovery`, then closes the design for everyone. From there, this
   server opens it for nobody, and puts nothing in its place: no copy, move, bundle, rename or Trash. It gives a
   manifest with the hash of the text, the images, the font faces and files it shows, and the copy.
2. `take` checks the same three things on its side before it opens the file. When one is missing, it says which, writes
   nothing, and the first one takes the design back with the same manifest. The design and its copy are both there.
   A font needs both its bytes and a matching family, weight, style and file type in the cache index. A server that
   has handed the design away only takes ownership again once it successfully opens the design.

```sh
bun run rehearse ~/designs/shop.opendesign    # on a copy: the app's server → agentdesign serve → the app's
```

It writes at each step, tries to write where it must be refused, changes the file in between once, and compares the
design at the end with the first. The smoke test does it with the real window and the built `agentdesign serve`.

**To the former app.** Neither the file, the library nor Home's record changed of format, so going back to a build that
still had the documents in its window is closing this one and starting the other on the same files. Done by hand on
2026-12-27 with the last such build, on a design with an image and one data folder: this build wrote it, that one opened
it, found the image, rendered it and wrote it, and this one had it again with every change. Since the app is named
agentdesign, the two have a data folder each: with both closed, first copy `assets`, `fonts` and `projects.json` from
`agentdesign` to `Electron`.

### For the packaging

`dist/app-server.mjs` is one file with no native module, run by `utilityProcess.fork` on Electron's own Node: a packaged app
needs no other Node, the fuse that turns off `ELECTRON_RUN_AS_NODE` does not concern it, and it can be read
from the ASAR. It gets every folder from the main process (`AppHostSettings`), so moving the app's data means changing
`packages/desktop/src/app.ts`, and `assets-folder.ts` for `agentdesign serve`. The version it tells is the desktop package's.

## The remote server

`agentdesign serve --remote <data folder> --url https://design.example.com` serves projects to agents and people of
other machines. It is off unless started so, listens on 127.0.0.1 only, and leaves the TLS to a proxy on the machine
(Tailscale, Cloudflare: [self-hosting.md](self-hosting.md) installs it, with backups, upgrades and the move of a project).
`packages/server/src/serve-remote.ts` has the rules, `remote.test.ts` what each must refuse.

```sh
bun run access ./data project add Shop ~/designs/shop    # a folder, served as a project
bun run access ./data agent add claude                   # or: person add Ann
bun run access ./data grant claude Shop write            # or: read
bun run access ./data token claude --days 30             # shown once
bun run serve --remote ./data --url https://design.example.com
```

| Address | For | |
|---|---|---|
| `/projects/<id>/mcp` | agents | the MCP, with `Authorization: Bearer <token>` |
| `/projects/<id>/images` | both, to write | `POST` an image's bytes, get its `src` |
| `/projects/<id>/sync/…` | people | the views of the section above, the project's fonts, its lists and thumbnails, by session or token |
| `/auth/session` | people | `POST {"token"}` for a session cookie, `GET` for who it is and their projects, `DELETE` to end it |
| `/`, `/projects/<id>` | anyone | the page, the same for any ID: it holds nothing, asks for the token, then for the rest as that person |

- **Nothing around a request gives a right.** `Host` must be one of `--url`, and `Origin` too when there is one; the
  proxy must leave `Host` as it was asked. No `X-Forwarded-*`, address, name of a client or header of an identity
  provider is read. A request from this machine is a request as any other.
- **The page is the editor of a folder's** (`packages/ui/src/remote-page.ts` starts it): the sign-in and the list of projects
  are drawn over it, so a session that ends takes nothing from what is on it. It goes on once the same person signs in;
  another person gets a page of their own.
- **The app joins one project** (`--join=<its address>`, `packages/desktop/src/remote-link.ts`), with the person's token. It is
  that project or none: no local server is started for it, and a path of this machine is refused before it is sent. An image
  is sent by its bytes. A change made while the server restarted is kept, and the person says whether it still stands.
- **An identity is a credential's.** An agent signs `<name>#<ID>`, whatever its client calls itself: two agents named
  `claude` have their own claims, checkpoints, undo and transactions. A token always expires (90 days by default), and
  only its hash is kept. A session lasts 7 days at most and ends with its token. An agent's token opens no view, and a
  person's calls no tool.
- **An access is asked again** in the database at each request, message and write, never remembered. Once revoked,
  expired or taken back, nothing more is sent or written, and within a second or so what is open ends: waits for
  changes, views. A write asks when its turn comes (`DocumentHost.during`), a new file just before it is made, an image
  once it is downloaded. A write already begun by then ends. Changing between read and write reconnects live views
  to negotiate the new grant and release any editing rights they lost.
- **A project is apart from the others**: its own documents, transactions, images (`<data>/projects/<id>/assets`), fonts
  (`fonts` beside, only read: `access project import` copies there those its designs use), renders and browser. What a caller names is looked for in the
  project of the address alone. One it has no access to answers as one that does not exist. No folder holds another's.
- **No path goes in or out.** A design is `opendesign://<project>/<document>`; anything else given for a file gets one
  same refusal, whether something is there or not. The messages say no path of the machine: what they would have said
  is in the log.
- **Images are downloaded from public addresses alone**: every address a name resolves to is checked, at each redirect
  too, and the connection goes to the address checked. 32 MB at most each. An image of the client's machine is uploaded.
- **What one may ask is bounded** (`limits.ts`): requests, calls running, views, messages, downloads. Past it: 429 with
  `Retry-After`, or for a view's messages, read later. A request to the MCP holds one message: a batch is refused.
- **The files say what the designs are, the database who may reach them** (`access.sqlite`, for its owner alone).
  `rebuild` finds the designs again, keeps the IDs of those still where they were, and gives no access. A design moved by
  hand gets another ID. An open view can still resume its in-memory document under the former reference. This
  leaves the missing path out of the catalogue, and a fresh request with the old reference is refused.
  Lost, the database is made again by hand: no file can say who had an access.

`bun run smoke` has a person leave a design on the web and in the app, an agent go on, and both return (`remote.ts`; the same
through a real proxy: `-- --only=remote --origin=<https URL> --port=<the port it leads to>`, and `--headers=<file> --door=<name>=<value>` for one that asks who comes first). `bun run smoke:serve` has agents
and a browser behind a proxy that asks who comes first, cut off, and the server killed.

Not there: adding an image or downloading a font from the browser's page; renaming, copying and deleting designs from a view;
bundles and other exports over HTTP, which would go behind the same checks; a limit on how much a project holds on disk; the
closing of a design an agent opened: 50 are open at most in a project, those a reader opened too, until the server restarts;
one identity for each person in the history, which says "human" for all.

## Files: what is guaranteed

The app and `agentdesign serve` save through the same code (`packages/server/src/save-design.ts`). The
`.opendesign` file is the only copy that counts: no database, no second writable copy.

- **A file is always complete.** The new text is written and flushed beside it, then renamed over it. A crash at any
  moment leaves the previous version or the new one.
- **Two processes of agentdesign take turns.** Each holds a lock file (`.opendesign-<hash>.lock`, beside the design)
  from its last look at the file to the rename. The second then sees what the first wrote, and gets a conflict. A lock
  left by a crash is taken over after 4 s: the file opens then. A move holds the locks of both paths.
- **A conflict keeps both versions.** The file stays the other program's. The app keeps its own in the window (Save a
  Copy…), the server in a draft.
- **A failed save in the server** is taken back and answered with one of two reasons. `save-failed`: the file does not
  hold the change. `save-unknown`: the disk failed so late that it may; the file must be read before anything is done
  again. A bridge that loses the app during a call answers `outcome-unknown`, and never sends the call again.
- **A draft** is the version with the refused change, in `.opendesign-recovery` beside the design (ignored by git),
  with the permissions of the design. The error and `get_document_info` give its path, and `open_file` opens it. No
  later save hides or deletes it, except one of the very same text, unless the draft was changed since or is open in
  this server. When it cannot be written, it stays in memory, a new opening of the file included, and is tried again
  at each save and when the server stops: a crash before that loses it. At most 20 are kept for each design while the
  server runs. A host that saves after its answer (`savesFirst: false`) keeps none: its document still has the change.
  New draft names carry a key of the full filename and an ordering number for saves within a millisecond on one
  server. Older drafts whose shortened name fits multiple designs remain in the recovery folder for manual opening.
- **After a restart** the history, the checkpoints and the open transactions are gone, and nothing pretends
  otherwise: `get_document_info` gives a new `session.id`, whether there is something to undo and how many checkpoints
  the caller has. A transaction of the previous run is unknown, with the advice to read the file first.

What no file system operation available in Node can give, and so is **not** guaranteed:

- **Another program's write in the last instant.** The file is read again once the new text is ready, right before the
  rename. What an editor, `git` or a sync tool writes between that read and the rename is lost: they do not know the
  lock. The same goes for a link swapped in at that instant.
- **A process suspended in that same instant.** One stopped for more than 4 s exactly between that read and the
  rename, then resumed, writes over what another process of agentdesign saved meanwhile. Suspended at any other moment
  of its save, it finds out and is refused. Node has no lock that lasts as long as its process.
- **Power loss.** The text is flushed before the rename, and the folder after it. A failure to flush the folder is not
  reported: the new text is in place, but a power loss could bring the previous version back.
- **A new file on a disk with no hard links** (exFAT, some network folders) is created exclusively and written in
  place: a crash midway leaves it short. A file that exists is never at that risk.
- **Locks follow the file's real path.** Two hard links to one file, or two spellings of a name on a system that
  ignores case, have a lock each. The check right before the rename still applies.
- **Network and synchronized folders.** The lock relies on exclusive creation and on the file times of one clock.
  Where a file system gives neither, only the check before the rename is left.
- **Images of an open transaction in the server.** They are recorded at the commit. A cleanup in the app before that
  can delete one: the commit is saved, and `lastSave` has a `warning` that names it.

### The renderer

The six tools that render (`screenshot`, `render_modes`, `render_breakpoints`, `get_computed_styles`,
`get_accessibility_tree`, `lint`) run on the headless Chromium that `playwright-core` pins. The page is the
app's (`exportRenderPage`), and so is what is asked of it once it is loaded (`packages/server/src/page.ts`, which the
render window of the app runs too). A render is of the revision read when the tool was called, staged changes
included, and holds no write back.

- **What a page reaches**: itself, the stylesheet and files of the cached fonts, and the images its artboard names.
  Each request is answered by the server, under the CSP of the app's render window; anything else is refused:
  another address, another page, a frame, another image of the library. Each render has a browser context of its own,
  with no script, no cache and no network, in Chromium's sandbox.
- **Limits**: one render at a time, 32 waiting (`busy` past them), 20 s each, the wait included (`timeout`), 256 MB of
  HTML, images and fonts (`too-large`), its files read one at a time; the size of an image is limited as in the app.
- **A crash** ends the render at once with `render-failed`; past its time, the browser is killed. The next render
  starts another, and no document is held or changed.

`bun run parity` calls the six tools on both engines, in real Electron, for each design of
`packages/desktop/tests/parity/fixtures.ts`: the reference screens, clipped and scrolled boxes, SVG, backgrounds,
cached and missing fonts, three modes, a page's structure. It compares the engines, so both are given the app's font
service: `serve` has none yet. CI runs it. What the two may differ by
(`TOLERANCES` in `compare.ts`), everything else being the same:

| What | Tolerance | Why |
|---|---|---|
| a number: a box, a contrast, a length in a computed style | 0.02 | the tools round to two decimals |
| `flex-start`, `flex-end` as a computed value | `flow-start`, `flow-end` | the name newer versions of Chrome give the same value |
| the pixels of an image at scale 1, more than 32 of 255 apart in a channel | 0.1% | none differs today |
| the same above scale 1 | 1% | the edges of letters are drawn otherwise: 0.6% today at most; the text takes the same room |

## Package dependencies

Decided when the app's documents moved to its server: the app's fonts, thumbnails, Home's list and activity of agents
moved from `desktop` to `server`, and the marks of agents from `ui` to `core`. No dependency changed.

Decided for the page in a browser: `ui` keeps one entry and one build, and the server is given its folder as a path: it
imports nothing of `ui`. No dependency changed.

Decided for the views over a network: `ws` in `packages/server`, since Node has no WebSocket server; the protocol and its
client in `core`, with the network passed in, so that `core` keeps no DOM and no Node.

Decided for the document service: the command queue and the session of a document live in `packages/server`. No dependency
changed.

Decided for `agentdesign serve`: the server package, `desktop` depending on it for the code both use (atomic writes,
reading files, the reading of what CDP answers), and the browser. The save path, bundles, the image library and its
cleanup are in the server package too, with no new dependency.

A change to the table in `AGENTS.md`, to `lib` or `types` in a `tsconfig.json`, to the dependencies of a package or to the
lint needs the owner's approval **before** it is written.

| Package | Role | May depend on |
|---|---|---|
| `packages/core` | unchanged | nothing |
| `packages/mcp` | tools, transports, the shared trace | `core`, Node |
| `packages/server` | document service, files, `agentdesign serve` | `core`, `mcp`, Node, `playwright-core`, `ws`, never Electron |
| `packages/desktop` | native shell that starts or joins the server | `core`, `mcp`, the server package, Node, Electron |
| `packages/ui` | the one editor, in Electron and in a browser | `core`, DOM |

In `packages/desktop/src`, only `app.ts`, `main.ts`, `menu.ts`, `preload.ts` and `render-window.ts` import Electron: what
decides (tabs, the link to the server, what a page may ask) is tested without it.
