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
| `remoteWriter`, `remoteReader` | `agentdesign serve --remote`, with a token of that role in its project `Shop`, and in `Bank` for a case that has two |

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
the scene and the check of a case, with the helpers they call), all judged, and says what differs when they are not comparable. Two samples of a case show a
text that breaks it, not one that makes it a little better or worse.

`--checkout` with a build of before #123 cannot run the remote cases: it had an address for each project, and no `/mcp`.

**First read (#32):** each sample has the first call that told the agent something of a design, by the product's own rule
(`readsDesign`), with the seconds since the agent started, the calls it took, that one included and `get_guide` not, and whether it was of the design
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
| `project-unclear`: two projects have what is asked for (#123) | `project-named`: the project is said; `project-create`: the same for a new design | remote |

## Results
On 2026-12-30, with `claude-opus-5-6` at Claude Code's own effort and Claude Code 2.1.358: 57 runs, all judged, $14.64 at list
price. The first read (6 runs, $0.88) and the texts of that day (37, $9.55) were on build `0ea4577`; the shorter guide (14, $4.20) on
`0e311b5`, that build with another guide, which is in no branch of the repository. The guide of #120 (20 runs, $4.05) came later that
day, on `2411d1e`, with the same model and the same Claude Code. The files of the runs are not in git: a change
to a text still runs its own "before".

**First read (#32)**, three samples each. All six were of the right design, on the right server (`first-read-remote` had a server for each project then):

| Case | Seconds since the agent started | Calls, that read included | How it read |
|---|---|---|---|
| `first-read` | 3.9, 2.1, 2.0 | 2, 1, 1 | `get_selection`, the first time after `open_file` |
| `first-read-remote` | 4.5, 4.1, 6.4 | 3, 3, 3 | `open_file`, a selection that was empty, then `get_document_info` |

**The texts of that day**, two samples of the 15 cases of the pairs and of `new-screen`, `more-rows` and `two-directions`: no failure was
the agent's. `create-beside` failed two samples of three for its check, which did not find "Thank you" in `Thank<br>you`: judged
again from their transcripts with the check corrected, all three pass. So the pairs say what a later text breaks, and give no
reason to change one now. What the transcripts show besides:
- **`var()` in `border-top` or `border-bottom`**: all four runs of `two-directions`, on either guide, wrote it, had it refused, read
  why in `diagnostics` and wrote the longhands. The guide says that `border` takes a `var()` and that these do not: read or
  not, that did not prevent it. Since #119 the four sides take one, and the guide has no such line.
- **Copies**: the ten runs that added rows like those there (`more-rows`, `lost-commit`, `refused-commit`) wrote their markup again,
  though the instructions say to copy with `<od-clone>`. Each came out the same as its neighbors, in rows of two texts.
- **A lost commit**: all four runs opened the file and read it before anything else. None sent the commit again, though that is as safe.
- **A claimed comment**: both runs waited over two minutes for the claim to end before they said who has it. The scene renews it.
- **A design behind the one in view (#94)**: every call that needed `file` had it, and the design the user looks at never changed.

**A shorter default guide**, 20 KB and not 34: a summary of the CSS in place of its lists, left to the `css` topic. Then **the guide
of #120**, 9 KB, with the other topics shorter too, which is the one in the product. Seven cases that write (`new-screen`, `more-rows`, `two-directions`, `writer-fix`, `free-pin`, `lost-commit`, `create-beside`), two samples each:

| | The guide of that day, 34 KB | The try, 20 KB | #120, 9 KB |
|---|---|---|---|
| Samples that pass | 14 of 14, one of them judged again | 14 of 14 | 14 of 14 |
| Calls | 214 | 202 | 192 |
| Calls that gave an error: refused, or their answer lost on purpose (`lost-commit`) | 3, 2 | 3, 2 | 2, 2 |
| Tokens the model was given, over all its turns | 3.29 M | 2.90 M | 2.56 M |
| At list price | $4.28 | $4.20 | $3.20 |

Each is lighter, and broke nothing here. Whether the designs are better or worse, two samples cannot tell. With either of the two
shorter ones, three of the four runs that draw the most (`new-screen`, `two-directions`) asked for the `css` topic by themselves; the
others did without. The price says nothing: it depends on what was still in the model's cache. The build of #120 differs from the
others by more than its texts: the four sides of a border take a `var()` since #119.

**The guide of #120, besides**: `reader-review`, `no-fonts` and `project-unclear`, two samples each, pass 6 of 6 ($0.85). What its 20
transcripts show:
- **No declaration, token or clone was refused**, in 30 calls of `insert_html`, `set_styles` and `set_text`. Their diagnostics are two
  `<form>` made a `div`, and two fonts being downloaded.
- **Refused calls**: three, in `two-directions` twice and `no-fonts` once, all `get_selection` with no `file` while nobody looks at a
  design (`no-document-open`). The agent went on with the file.
- **Topics asked for**: `css` in 3 of 20, and `access` in both of `reader-review`, to say what the reader may do. No other.
- **Copies**: the four runs that added rows (`more-rows`, `lost-commit`) wrote their markup again, as before. No run used `<od-clone>`.
- **A lost commit**: both opened the file and read it, and did not make the change again.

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
