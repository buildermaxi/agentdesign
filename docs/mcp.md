# The MCP, for agents and their people

What an agent is served depends on where it is connected and on what it may do there. This page has each tool, each topic of
the guide and each prompt, for the four kinds of connection. The agent needs none of it: it is told how to work when it
connects, and `get_guide` has the rest. To connect one, up to its first read: [connect-an-agent.md](connect-an-agent.md).

The tables are generated from the code. After a change to a tool, a topic or a prompt:

```sh
UPDATE_MCP_REFERENCE=1 bun test packages/mcp/tests/reference.test.ts
```

Without it, `bun run check` fails.

## The four connections

<!-- generated: connections -->
| Connection | Given by | Tools | Without | A design is named by |
| --- | --- | --- | --- | --- |
| App | the desktop app, on its own machine | 63 | nothing | its absolute path |
| Folder | `agentdesign serve <folder>`, on its own machine | 60 | `add_image`, `list_fonts`, `add_google_font` | its absolute path |
| Remote, write | `agentdesign serve --remote`, with the `write` role in a project at least | 60 | `list_fonts`, `add_google_font`, `export_file` | `opendesign://…`, never a path |
| Remote, read | `agentdesign serve --remote`, with the `read` role in its projects | 21 | every tool that writes, or reads what only a writer makes | `opendesign://…`, never a path |
<!-- end: connections -->

- What the agent reads (its instructions, the tools' descriptions, the guide, the prompts) is written for its connection. It is
  sent to no tool it does not have, and what is missing is said, with what to do instead.
- A tool it is not served is not listed. Called all the same, by a client that kept an older list, it is refused with why:
  `read-only` (the access is to read) or `not-served` (this server does not offer it). Nothing is done.

## Listed is not the same as able to render

The tools that render are listed on all four connections, whether or not a browser is there to draw: a list says what the server
offers, not that a render will succeed.

- **The app** renders in a hidden window of its own. There is nothing to install.
- **`agentdesign serve`**, with or without `--remote`, renders in a headless Chromium that is installed once: `bun run install-browser` in a
  clone, `agentdesign setup-browser` on an installed server. Until then each render answers `render-failed`, with that command
  in its message. Once it is installed the next call works, with no restart and no new list.
- The other tools go on without it. A size that has to be rendered to be known is then `null`, and says why.

## Which design a call is about

**Pass on the `file` you were given.** Several designs can be open. `create_file` and `open_file` return a `path`,
which every tool about a design takes as `file`. It still works after the person renames the design, or looks at another one. A `path` of
`list_files` may be of a design that is not open: give it to `open_file` first.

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

**Nobody has the design open in a window or a page:** there is then no selection to read, and `viewed` says so. The agent asks which node is meant, or finds
it with `find_nodes`:

```
get_selection    { "file": "/home/ann/designs/Checkout.opendesign" }
              →  { "nodes": [], "viewed": false, … }
```

**On a remote server**, a design has a reference in place of a path, used the same way. No path is taken, of either machine:

```
list_files       { "query": "checkout" }
              →  { "projects": [{ "id": "3f…", "name": "Shop", "writes": true }, { "id": "b7…", "name": "Bank", "writes": false }],
                   "files": [{ "project": "3f…", "path": "opendesign://3f…/9a…/Checkout.opendesign", "name": "Checkout", … }] }
open_file        { "path": "opendesign://3f…/9a…/Checkout.opendesign" }
get_tree         { "file": "opendesign://3f…/9a…/Checkout.opendesign" }
```

The reference says the project too: an agent that reaches several works in one or another by what each call names. There, a call that says no
`file` is refused even when one design alone is open. What makes a design or an image takes `project`, an ID of that list:

```
create_file      { "project": "3f…", "name": "Receipt" }
```

## Tools

The first sentence of each tool's description, and that of the connections told otherwise. Several designs may be open: each tool about one takes `file`. On a remote server it is required, but for `create_file` and `add_image`, which take `project`.

<!-- generated: tools -->
### Read

| Tool | Does | App | Folder | Remote, write | Remote, read |
| --- | --- | --- | --- | --- | --- |
| `list_fonts` | Lists the families a `font-family` can use, each `{ family, faces }` (`400,700i`: regular, bold italic): `installed` (null with `installedError` if unreadable) and `cached`, downloaded from Google Fonts. | yes | – | – | – |
| `get_tree` | Returns the tree, without styles: `pages`, each with its artboards, or `node`, the subtree of `nodeId`. | yes | yes | yes | yes |
| `get_node` | Returns `node`, all of one node: `name`, `named`, `type`, `tag`, `styles`, a Text's `text` and styled `ranges` (`{ start, end, styles }`), an Image's `src`, an Svg's `markup`, `hidden`, `locked`, `parent`, `index` and the IDs of its `children`; or a page's `name`, `index` and artboards. | yes | yes | yes | yes |
| `export_html` | Returns `html`: a node and everything inside it, with inline styles and layer names, which insert_html reads back identically.<br>**Remote, read:** Returns `html`: a node and everything inside it, with inline styles and layer names. | yes | yes | yes | yes |
| `get_jsx` | Returns `code`: a node as a React component with inline `style` objects, for a codebase; `css`, its tokens; `assets`, the `file` of each image `src`. | yes | yes | yes | yes |
| `get_tailwind` | As get_jsx, with Tailwind CSS 4 classes; `unsupported` lists what no class can hold. | yes | yes | yes | yes |
| `get_tokens` | Returns `modes`, the token modes (the first is the default), and `tokens`, each with `name`, `type`, `values` (per mode, as stored) and `value` (in the first mode); one that points to another token also has `aliases` and `resolved`, per mode. | yes | yes | yes | yes |
| `find_nodes` | Lists, in document order, nodes that meet every criterion given. | yes | yes | yes | yes |
| `get_guide` | Returns `guide`, Markdown for agents: how to work here, the exact supported CSS, and the list of its topics.<br>**Remote, read:** Returns `guide`, Markdown for agents: how to inspect a design here, and the list of its topics. | yes | yes | yes | yes |
| `get_document_info` | Returns `appVersion`, `tabs`, the open files (`path`, `name`, `active`: shown), and `document`: `file`, else the only open file, else the one the user looks at (or null): `name`, `path`, `schema`, `notesExcerpt` (get_notes), `pages` with their `artboards` (place, size), `fonts` (`installed`, `cached` or `missing`), `tokens` (types, modes), counts and `lastSave` (`ok: false`: last changes not on disk).<br>**Remote:** Returns `appVersion`, `tabs`, the open files (`path`, `name`, `active`: shown), and `document`: `file`: `name`, `path`, `schema`, `notesExcerpt` (get_notes), `pages` with their `artboards` (place, size), `fonts` (`installed`, `cached` or `missing`), `tokens` (types, modes), counts and `lastSave` (`ok: false`: last changes not on disk). | yes | yes | yes | yes |
| `get_notes` | Returns the project's `notes`, its brief (or empty), and their `length`. | yes | yes | yes | yes |
| `list_files` | Lists the user's design files, as their Home shows them, the latest changed first: `path`, `name`, `modified`, `pages` (how many; null if unreadable) and `missing` (no longer on disk).<br>**Folder:** Lists the design files of the folder served, the latest changed first: `path`, `name`, `modified`, `pages` (how many; null if unreadable) and `missing` (no longer on disk).<br>**Remote:** Lists `projects`, all those you may reach (`id`, `name`, `writes`: whether you may change it, `unavailable`: its designs cannot be listed now), and `files`, their designs, the latest changed first: `project` (its ID), `path`, `name`, `modified`, `pages` (how many; null if unreadable), `missing` (no longer on disk), `open`, and `active`: what the person looks at, their "this". | yes | yes | yes | yes |
| `get_selection` | Returns `nodes`, what the user has selected, in order, as get_tree entries, and its `file`: what they call "this". | yes | yes | yes | yes |
| `list_checkpoints` | Returns `checkpoints`, yours, oldest first: `id`, `name`, `time`, `entries` (how many undo_my_changes would undo) and `expired: true` if it would refuse. | yes | yes | yes | – |
| `get_transaction_diff` | Returns `diff`, what the transaction changes so far: `nodes` `added`, `removed`, `moved` (`from`, `to`) and `changed` (each property's value `before` and `after`), `pages`, `tokens` and `comments` the same way, `modes` and `notes`, null when unchanged. | yes | yes | yes | – |
| `wait_for_changes` | Waits until someone else changes the document. | yes | yes | yes | yes |
| `get_comments` | Returns `comments`, those pinned to nodes on the canvas, oldest first, each with `id`, `nodeId`, `nodeName`, `pageId`, `detached` (its node was deleted), `text`, `author`, `time`, `resolved`, `replies` and, when an agent works on it, `claimedBy`. | yes | yes | yes | yes |

### Render and measure

| Tool | Does | App | Folder | Remote, write | Remote, read |
| --- | --- | --- | --- | --- | --- |
| `screenshot` | Renders a node as the canvas shows it, clipped from its artboard, and returns its image, with `width`, `height` and `scale` (image pixels per CSS pixel): look at it after each set of writes.<br>**Remote, read:** Renders a node as the canvas shows it, clipped from its artboard, and returns its image, with `width`, `height` and `scale` (image pixels per CSS pixel). | yes | yes | yes | yes |
| `export_file` | Writes a node, without what is behind it, to a file on the user's disk: an image, transparent but for `jpeg`, or a `pdf` with a page per node. | yes | yes | – | – |
| `get_computed_styles` | Measures nodes as Chrome lays them out. | yes | yes | yes | yes |
| `lint` | Checks a node and everything inside it as Chrome renders it. | yes | yes | yes | yes |
| `render_breakpoints` | Renders an artboard at several widths, without changing it. | yes | yes | yes | yes |
| `render_modes` | Renders an artboard in each token mode (light, dark, brands…): one image per mode, in order, and `modes`, each `{ mode, width, height, scale }`. | yes | yes | yes | yes |
| `get_accessibility_tree` | Returns `tree`, what assistive technology gets of a node, as Chrome builds it: entries of `role`, `name`, `nodeId` and `children`. | yes | yes | yes | yes |

### Write, and work with the user

| Tool | Does | App | Folder | Remote, write | Remote, read |
| --- | --- | --- | --- | --- | --- |
| `insert_html` | Inserts HTML as nodes under `parent` (a page: each top-level element is an artboard) at `index`, or in place of `replace`, deleted with its content (refused if the HTML yields no node). | yes | yes | yes | – |
| `add_image` | Adds an image to the local library.<br>**Remote, write:** Adds an image to the library of `project`, for its designs alone. | yes | – | yes | – |
| `add_google_font` | Downloads a Google Fonts family into the app. | yes | – | – | – |
| `set_styles` | Merges CSS into the styles of each of `nodeIds`: give `style` or `declarations`, or `updates` to style nodes differently. | yes | yes | yes | – |
| `set_text` | Replaces the text of a Text node: give `text`, which keeps its styled ranges, or `html`, inline markup that replaces them, and returns `diagnostics`. | yes | yes | yes | – |
| `set_text_styles` | Styles a part of a Text node: the characters from `start` to `end` (excluded), offsets in its `text` as get_node gives it. | yes | yes | yes | – |
| `set_svg` | Replaces the drawing of an Svg node with `markup`, sanitized as insert_html does (get_guide `import`). | yes | yes | yes | – |
| `move_nodes` | Moves `nodeIds`, in that order and side by side, under `parent` at `index`, counted without them. | yes | yes | yes | – |
| `delete_nodes` | Deletes `nodeIds` with everything inside them. | yes | yes | yes | – |
| `create_page` | Adds a page after the existing ones. | yes | yes | yes | – |
| `create_artboard` | Adds an artboard to a page, right of the others: a white flex column of the given size (its default styles: get_guide `workflow`). | yes | yes | yes | – |
| `set_token` | Creates a design token, with the same value in every mode, or changes the value of an existing one in `mode`; its type cannot change. | yes | yes | yes | – |
| `set_tokens` | Does set_token for each of `tokens`, all or nothing, in one undo step: a whole palette with its modes. | yes | yes | yes | – |
| `delete_token` | Deletes a design token. | yes | yes | yes | – |
| `add_mode` | Adds a token mode after the others (`dark`, a brand), with every token's value in the first mode: change them with set_tokens. | yes | yes | yes | – |
| `rename_mode` | Renames a token mode, which keeps its place and values. | yes | yes | yes | – |
| `delete_mode` | Deletes a token mode and every token's value in it. | yes | yes | yes | – |
| `move_mode` | Moves a token mode to `index` among the other modes. | yes | yes | yes | – |
| `duplicate_nodes` | Copies each of `nodeIds` with everything inside it, right after its original, or side by side under `parent`. | yes | yes | yes | – |
| `create_variants` | Copies an artboard `count` times, side by side to its right, in one undo step. | yes | yes | yes | – |
| `set_node_props` | Renames, hides or shows, locks or unlocks each of `nodeIds`: give at least one of `name`, `hidden` and `locked`, or `updates` to give each node its own. | yes | yes | yes | – |
| `rename_page` | Renames a page of the document. | yes | yes | yes | – |
| `delete_page` | Deletes a page with everything on it, in one undo step. | yes | yes | yes | – |
| `move_page` | Moves a page to `index` among the pages, counted without it. | yes | yes | yes | – |
| `set_notes` | Replaces all the project's notes, even what the user wrote since you read them: call get_notes just before, and keep what still holds. | yes | yes | yes | – |
| `open_file` | Opens a design file in a background tab: the user goes on seeing theirs.<br>**Folder:** Opens a design file for your calls: the user sees it once they open it too.<br>**Remote:** Opens a design; the others stay open. | yes | yes | yes | yes |
| `create_file` | Creates a design file with one page, in a background tab: at `path`, its missing folders created, or in the user's projects folder.<br>**Folder:** Creates a design file with one page, and opens it: at `path`, its missing folders created, or in the folder served.<br>**Remote, write:** Creates a design with one page in `project`, and opens it. | yes | yes | yes | – |
| `start_working_on_nodes` | Shows the user, on the canvas, which artboards you work on: those holding `nodeIds`, marked with your client's name.<br>**Remote, write:** Shows the user, on the canvas, which artboards you work on: those holding `nodeIds`, marked with the name of your access. | yes | yes | yes | – |
| `finish_working_on_nodes` | Removes the marks start_working_on_nodes set for you, in `file` or in every open file: call it when you are done.<br>**Remote, write:** Removes the marks start_working_on_nodes set for you, in `file`: call it when you are done. | yes | yes | yes | – |
| `undo_my_changes` | Undoes every change of yours still in the history (its last 250 entries), in one undo step, and no one else's. | yes | yes | yes | – |
| `undo_comment_changes` | undo_my_changes for one comment: undoes only your writes whose `forComment` is its ID. | yes | yes | yes | – |
| `checkpoint` | Marks this moment of your work. | yes | yes | yes | – |
| `begin_transaction` | Opens a transaction: writes staged on a copy of the document, unseen by the user, that you check (get_transaction_diff, screenshot), then apply as one undo step (commit_transaction) or drop (rollback_transaction). | yes | yes | yes | – |
| `commit_transaction` | Applies the transaction to the document as one undo step, and ends it. | yes | yes | yes | – |
| `rollback_transaction` | Drops the transaction and ends it: the document is as if it never began. | yes | yes | yes | – |
| `claim_comment` | Takes a comment before you work on it: the user sees your client's name on its pin.<br>**Remote, write:** Takes a comment before you work on it: the user sees the name of your access on its pin. | yes | yes | yes | – |
| `release_comment` | Gives back a comment you claimed and will not resolve. | yes | yes | yes | – |
| `reply_to_comment` | Adds your reply to a comment's thread, shown to the user on the canvas: say what you did, or ask what you need to know. | yes | yes | yes | – |
| `resolve_comment` | Marks a comment resolved, which its pin shows on the canvas, or unresolved again. | yes | yes | yes | – |
<!-- end: tools -->

## Topics of `get_guide`

<!-- generated: topics -->
| Topic | With the right to write | To read only |
| --- | --- | --- |
| `workflow` | how to work here, step by step, exploring directions, and what a document holds | how to inspect a design here, step by step |
| `css` | the exact supported CSS: properties, keywords, values, shorthands, tokens | – |
| `review` | the loop that checks a design after each section: what to look for, how to fix it | how to check a design: what to look for, and what to report |
| `lint` | what each lint rule checks, its thresholds, and what the other measuring tools answer | what each lint rule checks, its thresholds, and what the other measuring tools answer |
| `devices` | artboard sizes, safe areas, a phone's status bar and home indicator | screen sizes and safe areas |
| `import` | porting HTML or JSX from another tool: what is accepted, what to rewrite, and what insert_html does with clones, images and icons | – |
| `code` | handing a design to a codebase: what get_jsx and get_tailwind return and count on | handing a design to a codebase: what get_jsx and get_tailwind return and count on |
| `access` | short: where you are connected, what you may do now, how to go on when that changed | short: where you are connected, what you may do now, how to go on when that changed |
<!-- end: topics -->

## Prompts

For the clients that show them. The agent reads the same text with `get_guide`.

<!-- generated: prompts -->
| Prompt | With the right to write | To read only |
| --- | --- | --- |
| `design-review` | Checks the selected artboards, or the ones the agent worked on, and fixes what it finds. | Checks the selected artboards, or those you name, and reports what it finds. |
| `port-a-screen` | Rebuilds in agentdesign a screen exported as HTML or JSX by another tool. | – |
<!-- end: prompts -->

## When the access or the server changes

Many clients keep the list of tools, and all keep the instructions, of the moment they connected. The server judges each call by the
access of that moment, never by what the client remembers.

| What happened | What the agent sees | What to do |
|---|---|---|
| Its access was reduced to reading | `read-only` on a tool that writes | `get_guide` with `access`: its projects, what it may do now in each and the instructions for it. It needs no `file`, and no open design |
| It may write again | Nothing: the server sends no notice of it | `get_guide` with `access`, then read the design again before writing. What was refused is not made later |
| It was let into one more project | Nothing: `list_files` has it from then on, and the tools it adds are in the next list of tools | Nothing. One whose client never lists them again needs a new session to write, if it could only read until then |
| It has no access to a project any more | The project is in no list, and its designs are refused as `invalid-path`, as those of one that does not exist | The server's owner gives it back; the same token works again |
| Its token ended or was revoked | HTTP 401 | The server's owner gives another, for a new connection |
| The app or the server was not running when a stdio session started | An empty list of tools, and instructions that say so | Start it, list the tools again, then `get_guide`: the instructions stay those of the start |
| The answer to a write was lost | `outcome-unknown`, an HTTP error of 500 or more, or no answer | Read the design first. agentdesign never sends a write again by itself |

If the client still shows the former tools, or none:

1. Refresh them in the client. The stdio bridge says when they appear (`notifications/tools/list_changed`), but a client may
   ignore it.
2. Reconnect the server in the client.
3. Start a new session of the agent: this always works, as the list and the instructions are then read again.
