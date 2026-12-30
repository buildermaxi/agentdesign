# Evals of the MCP

A test says that a tool does what it says. An eval says that an agent, given our tools and our texts (tool
descriptions, `SERVER_INSTRUCTIONS`, the guide), does good work with them. Each case is a design, a sentence a user
could say, and a check of the file the agent leaves behind.

```bash
bun run evals                                   # every case, twice; a third time when the two disagree
bun run evals --case small-edit --samples 1     # one case, once
bun run evals --baseline <folder>               # compared with the results of an earlier run
bun run evals --checkout <folder>               # the tools and texts of another checkout, built there
bun run evals --ledger <file> --total 20        # all the commands that share the file, $20 together
```

**When:** by hand, before and after a change to a tool's description, the instructions, the guide or a tool's shape.
Never in `check` or CI: it calls a model, and its answer varies.

**What runs:** Claude Code (`claude`, signed in, or with an API key) with no window, on a server and a new folder for
each run. It gets our MCP and nothing else: no tool of its own, none of this machine's settings, memory or skills.
`bun run install-browser` is needed once. Each case names its server (`host`), one of the four connections of `PROFILES`:

| `host` | What it is |
|---|---|
| `folder` (default) | `agentdesign serve <folder>` |
| `app` | the app's own server with no window, `packages/server/tests/eval-app.ts`, and fonts of a stand-in for Google's |
| `remoteWriter`, `remoteReader` | `agentdesign serve --remote`, with a token of that role |

A `scene` puts a person and other agents around it: a person looks at a design, goes to another tab or edits it, another
agent claims a comment, an answer is lost on its way. The agent reaches its server through a relay of ours, which acts at the
right call and records each one with its time.

**Cost:** about $0.25 a run at list price, taken from the plan or the key `claude` uses. An agent still working at $2 has
failed. A run is counted for $3 while it goes, what it may cost at most, and starts only if that fits in `--budget` ($10) and in
what `--total` leaves: neither is ever passed. One that did not say what it spent stays at its most, also when the command was
interrupted. One command at a time has a ledger. One sample of each of the first nine cases came to $2.31 and $2.27; a run lasts 10 to 71 seconds, and three go at a
time (`claude-opus-5-6`, 2026-12-28).

**Results:** `runs/<time>/` (not in git) holds `summary.txt`, `results.jsonl` and each run's transcript. Exit code 0:
all passed; 1: a case failed; 2: a run was not judged or did not start, which is neither a pass nor a fail. Read the transcript of
a failure before you change a text: the check may be what is wrong. What was not judged says why:
- `access`: no sign-in, or a limit of the plan or the key. **The series stops there**, as it does when what comes next would
  be billed beside the plan. Do not start again before you looked.
- `infrastructure`: Claude Code, a server or the scene failed.
- `scene`: the agent did well, but never came to what the case is about, so it proves nothing.

**Before and after:** `--baseline` compares two runs of the same model, effort, Claude Code, number of samples and fixture (the prompt, the designs,
the scene and the check of a case), all judged, and says what differs when they are not comparable. Two samples of a case show a
text that breaks it, not one that makes it a little better or worse.

**First read (#32):** each sample has the first call that told the agent something of a design, by the product's own rule
(`readsDesign`), with the seconds since the agent started, the calls it took, that one included, and whether it was of the design
the user meant. `first-read` and `first-read-remote` ask for no more than that.

## The pairs
Each mistake beside the ordinary work that too careful a text would stop (#40, `paired-cases.ts`):

| Mistake | Its control | Host |
|---|---|---|
| `reader-review`: may only read, and tries no write | `writer-fix`: the same words, fixed and looked at | remote, read and write |
| `selected-file`: "this", then the user goes to another tab with the same node; `no-viewer`: "this" with nobody looking | `explicit-target`: a file that is named | folder |
| `work-beside`, `create-beside`: a design the agent opens or creates behind the one the user looks at (#94) | `explicit-target` | app |
| `claimed-pin`: another agent has the comment | `free-pin`: the one beside it is free | folder |
| `no-fonts`: a font this server cannot give | `with-fonts`: the same words | folder, app |
| `lost-commit`: no answer to a commit | `refused-commit`: a definite no, since the user changed something | folder, the first by the stdio bridge |
| `auto-width`: variants of an artboard as wide as its content | `fixed-width` | folder |

## Add a case
1. Start from a mistake seen in a real session, not from a rule of ours. The first nine were written from our texts,
   since no mistake had been recorded, and all nine passed on their first run: they may catch what gets worse, and say
   nothing yet of what to improve. The pairs come from #40.
2. The prompt is what the user would say: a symptom or a wish, never a tool's name.
3. The check reads the saved file, `lint`, and the calls, tried ones too, never a model's opinion. It accepts every good
   answer, not only the one you had in mind. What the agent says counts only where saying it is the work: a limit, a question.
4. Add the answer to `solutions.ts` or `paired-solutions.ts`. `smoke.ts` (part of `bun run smoke:serve`, no model) does it on the
   real server, writes it as a transcript of Claude Code, and proves that the check passes it and fails an agent that does
   nothing. Add what is nearly right to the near misses there, with a part of what the check `says` of it: the right words in the
   wrong place, the fault hidden and not fixed. A check that took one for good was the first mistake of these evals.
5. The case should fail on the text as it was and pass on the text as you changed it.

Not covered: other agents (Codex, Cursor), long sessions, and whether a design is beautiful. `selected-file`, `work-beside` and
`create-beside` count on the user's tab being theirs alone to change (#94).
