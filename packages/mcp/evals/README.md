# Evals of the MCP

A test says that a tool does what it says. An eval says that an agent, given our tools and our texts (tool
descriptions, `SERVER_INSTRUCTIONS`, the guide), does good work with them. Each case is a design, a sentence a user
could say, and a check of the file the agent leaves behind.

```bash
bun run evals                                   # every case, twice; a third time when the two disagree
bun run evals --case small-edit --samples 1     # one case, once
bun run evals --baseline <folder>               # compared with the results of an earlier run
```

**When:** by hand, before and after a change to a tool's description, the instructions, the guide or a tool's shape.
Never in `check` or CI: it calls a model, and its answer varies.

**What runs:** Claude Code (`claude`, signed in, or with an API key) with no window, on `agentdesign serve` and a new
folder for each run. It gets our MCP and nothing else: no tool of its own, none of this machine's settings, memory or
skills. `bun run install-browser` is needed once.

**Cost:** about $0.25 a run at list price, so about $5 for all, taken from the plan or the key `claude` uses. No run
starts once `--budget` ($10) is spent, and an agent still working at $2 has failed. One sample of each of the nine
cases came to $2.31 and $2.27; a run lasts 10 to 71 seconds, and three go at a time (`claude-opus-5-6`, 2026-12-28).

**Results:** `runs/<time>/` (not in git) holds `summary.txt`, `results.jsonl` and each run's transcript. Exit code 0:
all passed; 1: a case failed; 2: a run was not judged (no access, a limit, a server not reached) or did not start,
which is neither a pass nor a fail. Read the transcript of a failure before you change a text: the check may be what is wrong.

## Add a case
1. Start from a mistake seen in a real session, not from a rule of ours. The first nine were written from our texts,
   since no mistake had been recorded, and all nine passed on their first run: they may catch what gets worse, and say
   nothing yet of what to improve.
2. The prompt is what the user would say: a symptom or a wish, never a tool's name.
3. The check reads the saved file, `lint`, and the calls, never a model's opinion. It accepts every good answer, not only
   the one you had in mind.
4. Add the answer to `solutions.ts`. `smoke.ts` (part of `bun run smoke:serve`, no model) proves that the check passes
   it and fails an agent that does nothing. Add what is nearly right to `NEAR_MISSES` there: the right words in the
   wrong place, the fault hidden and not fixed. A check that took one for good was the first mistake of these evals.
5. The case should fail on the text as it was and pass on the text as you changed it.

Not covered: other agents (Codex, Cursor), work on the human's selection, long sessions, and whether a design is
beautiful.
