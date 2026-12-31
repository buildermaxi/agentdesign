# agentdesign — agent guide

Agent-first interface design tool: Electron desktop app, TypeScript end to end, MCP as the main product.

## Product
agentdesign is an interface design tool, close to Paper. Its main user is an agent (Claude Code, Codex, Cursor…)
working through the MCP, which is the product; the human watches, comments and adjusts on the canvas.

It was named opendesign, and may be installed beside that version: nothing of the machine is shared (port, data and projects
folders, cookie, MCP name). Kept on purpose: the `.opendesign` files with what is written beside them (its locks keep both
apps from overwriting each other), `opendesign://` references, `@opendesign/*` packages and names no one sees.

- **The document is HTML with inline styles.** What is on the canvas is exactly the exported code, rendered by
  Chrome: we write no layout, text or GPU engine. No stylesheets or classes in a design, so no `@media` and no
  `:hover` (a state is its own artboard; dark mode is a token mode).
- **Agents get honest feedback.** A write reports what it refused and why, never a silent loss, and the app checks
  the result for the agent in a hidden render window: screenshots, `lint` (overflow, contrast, alignment…),
  breakpoints, token modes, the accessibility tree.
- **Every change is a command**, human or agent: undoable, saved, and in the history under its author. An agent can
  undo its own work without touching the human's, and a human gesture is never overwritten by an agent mid-drag.
- **A design is a local `.opendesign` file** of canonical JSON, readable without the app. Images live in a local
  library and fonts in a local cache, so a design never depends on the internet.
- **The CSS subset grows by need**: a property comes when a real screen or gesture needs it, with a test against
  Chrome, not for completeness.
- **The human editor is focused, not Figma-sized**: select, move and resize (translated into clean CSS), edit text,
  layers and properties, comments. Its feel matters more than its feature count.
- **Polish over breadth.** The quality of what exists (feel, edge cases, error messages, an agent's ergonomics) comes
  before new scope.
- We reuse ideas from other tools (Paper's architecture above all), never their proprietary code.

**Out of scope**, the owner's decision to change: mobile app; multiplayer and cloud sync; Figma-style components,
prototyping, vector networks; hover and focus states; AI image generation; several windows or split view. Later:
shaders and video export, an advanced pen tool, Figma import.

Decisions about a feature live in its issue and in the code's comments, not in this file.

## Stack
- TypeScript on Bun workspaces. Use `bun` only (`bun add`, `bunx`, `bun test`, `bun run`): never `npm`, `npx`, `yarn` or `pnpm`.
- Oxc for lint (`oxlint`) and format (`oxfmt`), `tsc` for types.
- Electron goes in `packages/desktop` only. Its binary downloads on first use (`bun run dev` or
  `smoke`), or with `bun run install-electron`, which CI runs in a step of its own.

## Commands
- `bun install`, then once per clone: `git config core.hooksPath .githooks`
- `bun run check`: format check + lint + typecheck (`static`) + tests. CI runs both and the gates below side by side on Linux; `main`
  requires the job named `check`, which passes when all of them did, so a new job goes in its `needs`. `check` and
  `smoke` also run on macOS, which `main` does not require: read a failure there all the same.
- `bun run lint:unused`, part of `lint`: Knip refuses a file, an export or a dependency nothing uses. Delete it; a new
  entry point (a script, a smoke test) goes in `knip.jsonc`.
- `bun run lint:focused`, part of `lint`: refuses a test registered with `.only`, by its file and line.
- `bun run lint:clock`, part of `lint`: refuses a test that compares a time of the wall clock with a limit. What only waits passes.
- `bun run smoke`: builds the app and runs the smoke test in real Electron (under `xvfb-run` on Linux with no
  display). When `packages/desktop` or `packages/ui` change, it is a gate too, and CI runs it. Never with
  `--no-sandbox`: if the OS blocks Chromium's sandbox, change the OS setting (see `.github/workflows/ci.yml`).
  It shows a real window and takes the focus: leave the machine alone meanwhile. A failure that says the window
  was hidden or lost the focus may be only that: run it again before you look further. One also lists what the app's
  processes did in its last seconds: no CPU used, with long waits for one or many faults from disk, is the machine's.
  `-- --only=<group>,<group>` runs some of its groups while you work; the gate is the whole of it, which CI runs in
  three (`--shard`). A new group goes in `scripts/smoke-plan.ts` and in `smoke/main.ts`: they are compared, and one that
  did not run fails. A group needs no other to have run before it. A failure ends with what to type to see it again,
  and leaves `out/smoke/*.json`, without paths or secrets, which CI keeps. It needs `install-browser` once.
- `bun run serve <folder> [--port <port>] [--assets <folder>] [--fonts <folder>]`: the MCP server with no Electron, on Node,
  and the editor for a browser at its address.
  `bun run install-browser`, once per machine, downloads the headless Chromium of its screenshots.
- `bun run serve --remote <data folder> --url <https URL>`: the same for agents and people of other machines, who
  authenticate; `bun run access <data folder> …` says who they are. The rules: `docs/server.md`. On a server of
  one's own: `docs/self-hosting.md`, and `bun run build:serve`, which builds that alone.
- `bun run release <version> [--arch=x64]`: what `scripts/install.sh` installs on a server, into `out/release`. Merging the
  release pull request publishes it, and nothing else does (`docs/releasing.md`): it is the owner's to merge, and alone changes
  the version. `bun run release-pr` says what it would be. `docs/remote-access.md` is the guide of what is installed,
  `packages/server/src/installed-command.ts` its `agentdesign` command. `scripts/smoke-install.sh out/release` runs it all, on a machine to throw away: CI does.
- `bun run dmg <version>`: the app for a Mac in `out/dmg`, on a Mac only. `packages/desktop/tests/installed-app.ts` opens it as a person
  does, on a machine to throw away: CI does both, on an Apple chip and on Intel.
- `bun run verify-release <version> [--install]`: a published version as anyone gets it, read only. `verify-release.yml` runs it
  after a release, on x64 and arm64, or by hand: never a check of a pull request.
- `bun run smoke:serve [<file>] [-t <test>]`: that server end to end, with a real MCP client and that Chromium, the page
  included, and `dev:fixture`, in Electron. A gate when `packages/server`, `packages/ui`, `packages/mcp/evals` or that
  fixture changes, and CI runs it. A new file goes in
  `SHARDS` of `scripts/smoke-serve.ts`, which CI runs side by side: `bun run test` fails on one with tests that nothing runs.
- `bun run evals [--case <id>]`: real agents at work through our MCP, their designs checked. By hand, before and after a
  change to a tool's description, the instructions or the guide: it calls a model and costs. `packages/mcp/evals/README.md`.
- `bun run parity [--only=<fixture>]`: the six rendering tools on that Chromium and on the app's render window, within
  the tolerances of `packages/desktop/tests/parity/compare.ts`. A gate when either renderer changes, and CI runs it.
- `bun run dev [-- path/to/file.opendesign]`: builds into `dist/` and launches the app. `-- --join=<address>`: on the
  `agentdesign serve` there, on this machine, or a project of one elsewhere.
- `bun run dev:fixture [<file>] [--replay] [--pause] [--remote] [--keep]`: the app of this checkout on a synthetic design, or
  on a copy of `<file>`, with its build, data and ports its own: several may run at once, beside the app someone works in.
  It says its addresses, ends with Ctrl+C and deletes its folder. `--replay` does an agent's request with no model: stale
  state, saved content, someone else's edits and undo, each with a case that must be caught and its control. A replay that
  fails keeps its folder. `--pause` leaves the person's part to one, `--remote` is on a remote server, whose access ends.
- `bun run rehearse <file>`: a copy of a design from the app's server to `agentdesign serve` and back, checked at each step.
- `bun run perf`: measures generated test files in real Electron against `scripts/perf-budgets.json`. By hand
  only, not in `check` or CI. `-- --opens=<n>`: the opening alone, `n` times, as one says little.
- `bun run latency`: the page on a host 150 ms away, in real Electron (`docs/shared-editing.md`). By hand only.
- `bun run cold-open`: a design of a remote server opened in a browser that has nothing of it (`docs/server.md`). By hand only. It
  needs `install-browser` once.
- `bun run test` for all tests: unlike `bun test`, it fails and names the files when some did not run, and says when the
  machine had no memory left. A process goes through many files, so a test leaves nothing in it: a page of `ui` is `page()`.
  `bun test packages/core` for one package, `bun run fmt` to format.

## Map
| Package | Role | May depend on |
|---|---|---|
| `packages/core` | nodes, CSS subset, commands, patches, undo, file format | nothing: no DOM, Node, Bun or Electron |
| `packages/mcp` | MCP tool definitions and transports | `core`, Node |
| `packages/server` | the documents and all that is around them: files on disk, image library, fonts, bundles, Home; the server the app starts, `agentdesign serve` with captures and no Electron, the remote server and its access | `core`, `mcp`, Node, `playwright-core`, `ws` |
| `packages/desktop` | Electron main process: windows, tabs, menu, dialogs, the render window; a client of the server it starts or joins | `core`, `mcp`, `server`, Node, Electron |
| `packages/ui` | renderer: scene, HUD, panels | `core`, DOM |

Each package has `src/` (entry `src/index.ts`), `tests/` (`*.test.ts`, Bun APIs allowed there) and its own `tsconfig.json`.
`desktop` and `server` never import `ui`: the build bundles the renderer once, and both load it as files. It has one entry:
what a browser lacks is a capability given to it (`packages/ui/src/capabilities.ts`), never a test of where it runs.
No document lives in the window or its main process: `docs/server.md`, "The app and its server".
The IPC contract (message types and validators) lives in `core` (`bridge.ts`); channel names and anything that
touches Electron stay in `desktop`. The network contract of a view and its client live there too (`sync-protocol.ts`,
`sync-client.ts`), the network itself given by who runs the client: `docs/server.md` has its rules. `@opendesign/server`'s entry never loads `playwright-core`: it would end up in
the app's bundle. `@opendesign/core/testing` holds the generators of the property tests.
`@opendesign/mcp/testing` holds the trace every MCP host must pass and the tool inventory: `docs/server.md`
says how to add a tool or a host. A change to the table above, to `lib` or `types` in a `tsconfig.json`, to the
dependencies of a package or to the lint needs the owner's approval before it is written.

## Which proof
The contract to read before a change, and the smallest test that would catch its mistake: run it while you work, extend it
for what is new, then run the gates of "Commands". `dev:fixture` shows the change in a scene anyone can have again.

| A change to | Its contract | Smallest regression |
|---|---|---|
| an MCP tool | `docs/server.md`, "Adding a tool" | `packages/mcp/tests/tools.test.ts`; the trace every host must pass, or where else it is tested: `packages/mcp/tests/host-trace.test.ts` |
| what a role is told, offered or refused | `docs/server.md`, "Adding a tool", "The remote server" | `packages/mcp/tests/connection.test.ts`: every text and tool, on each kind of connection; `packages/server/tests/remote.test.ts`: each refusal |
| a text agents read | `packages/mcp/evals/README.md`; its size: `docs/server.md`, "Adding a tool" | `packages/mcp/tests/descriptions.test.ts`, `packages/mcp/tests/guide.test.ts`, `packages/mcp/tests/context.test.ts`; evals by hand: they cost |
| a save, a conflict, a restart | `docs/server.md`, "What a save guarantees" | `packages/server/tests/save-design.test.ts`, `packages/server/tests/request-replay.test.ts` |
| the editor: a control, a gesture | `docs/shared-editing.md` | its file in `packages/ui/tests`, on the shipped component, as `packages/ui/tests/quad-control.test.ts`; its group of `smoke` |
| connecting an agent, its first read | `docs/server.md`, "Reviewing what agents did" | `packages/desktop/tests/agent-setup.test.ts`, `packages/server/tests/agent-reads.test.ts`; `packages/server/tests/help.test.ts` for each `--help`; `smoke -- --only=agents` |
| joining, signing in, access | `docs/server.md`, "The app and its server", "Signing in a device" | `packages/server/tests/invitation.test.ts`, `packages/server/tests/access-store.test.ts`, `packages/desktop/tests/places.test.ts`, `packages/desktop/tests/place-lists.test.ts`; `smoke -- --only=joined,remote` |
| rendering | `docs/server.md`, "Rendering" | `packages/server/tests/capture.test.ts`; `parity` |
| the installed command | `docs/remote-access.md` | `packages/server/tests/installed-command.test.ts`; `scripts/smoke-install.sh`, which CI runs |
| the app as a Mac installs it | `docs/on-your-computer.md`, `docs/releasing.md` | `packages/desktop/tests/installed-app.ts`, which CI runs |
| how a release is made | `docs/releasing.md` | `scripts/release.test.ts`, `scripts/ci.test.ts` |

One change often has several clients: a person in the app or a browser, an agent here or elsewhere, one who only reads. Say
in the PR who can start it, who sees it, and how each recovers.

## Hard invariants
- The table of "Map" is enforced by each package's `tsconfig.json` (`lib`, `types`), by its `package.json` dependencies
  (isolated installs, see `bunfig.toml`) and by lint. Editing any of those to make an import compile changes the
  architecture: ask first.
- Import another package as `@opendesign/<name>`, never by relative path.
- What a remote caller names is looked for in one project alone: the one an agent's reference names, or that of a person's
  URL, once the access to it is checked. It is asked of the store again before each write and each answer. A message for one
  says no path of the machine, and nothing of a project it may not reach. A new route or tool gets its refusals in
  `packages/server/tests/remote.test.ts`, and a tool its call in `packages/mcp/src/testing/every-call.ts`.
- Anything entering `core` from outside (file, MCP call, IPC message) is `unknown` until validated.
- UI that might be reused (a control, a dialog, a card, a message…) is a shared component in `packages/ui`, never
  markup and styles local to one screen. Look for an existing one first: `controls.tsx` holds `Button`, `TextInput`
  and `Select`, `icon.tsx` holds `Icon`; a new one gets a file of its own name next to them in `packages/ui/src`.
  `bun run lint:controls` refuses a raw control whose class does not draw its box.
- A color of the editor is a role of the palette in `renderer.css` (`--od-ui-*`, light and dark): `lint:colors`
  refuses a raw one.
- Every icon of the editor comes from Lucide, imported by name and shown by the shared `Icon`, never a hand-drawn
  `<svg>` or a text character. Icons inside a user's design are not concerned.
- Run `bun run check` and read the actual output before claiming work is done.
- Never weaken `check`, add unjustified lint/type suppressions, or bypass hooks (`--no-verify`).
- Never run `git add -A` blindly and never commit `.env` or secrets.
- The title of a PR, and of a commit, starts with what it is: `feat:`, `fix:`, `perf:`, `revert:` for who uses agentdesign, else
  `docs:`, `refactor:`, `test:`, `ci:`, `build:` or `chore:`; `!` before the colon for what breaks something. After it, what
  changed for that person, as they would say it: it is a line of the release notes. CI checks it (`scripts/titles.ts`).
- Follow `.github/PULL_REQUEST_TEMPLATE.md` for PRs, including with `gh pr create --body`. List only commands
  actually run on `HEAD`.
- When fixing a bug, write a failing test first and confirm it fails before implementing the fix.
- `check` often runs beside other checks, which slows tests 3 to 10 times, so `bun run test` gives each test 60 s.
  A test over 5 s alone sets `}, 60_000)` for plain `bun test` (less only to catch a hang). A speed test
  compares two input sizes (`growthRatio`) unless its limit is 50 times its time alone, and a time budget
  counts CPU time (`cpuMs`), never the wall clock. `lint:clock` counts the 50 times from a comment right above
  the limit: `// clock: 12 ms alone, <why>`.
- When addressing review comments, verify each finding in code first: fix real issues, reject false positives with
  evidence, then re-run `check`.

## Dependencies
Prefer built-in Bun / Web / JS APIs and a few lines of inline code over micro-packages. Add a library only when it is
well established, actively maintained and genuinely needed, and add it to the one package that uses it.

## Maintenance loop
When a bug or review exposes a recurring agent mistake, turn it into a check, a lint rule or a one-line rule here.
Delete rules that go stale.
