# Token benchmark: does the code graph save tokens? (December 2026)

## What was measured

- **The repo:** a private Scala monorepo with about 1,300 files (1,177 Scala) and about 10 Play services sharing a common library. It has a good `CLAUDE.md` that maps the repo for agents.
- **The task:** headless Claude Code (`claude -p`) answered 3 architecture questions, 3 runs each:
  - one end-to-end request flow
  - one state machine driven by scheduled tasks
  - one cross-service auth trace
- **The setups:**
  - **no graph**
  - **spannercg** (this fork, local mode)
  - **codegraph** 1.6.7 (the original project, from npm)
- **Isolation:** each setup ran on its own clean clone.
  - The only tools allowed were `Read`, `Grep`, `Glob` and the graph's MCP tools.
  - No Bash, so the graph CLIs were unreachable. No sub-agents.
  - Only the project's settings were loaded (`--setting-sources project`, `--strict-mcp-config`).
- **Tokens:** the sum, per API turn, of input, cache reads, cache creation and output.
- **Cost:** Claude Code's `total_cost_usd`. That's the run's price at API list prices; on a subscription it counts against usage limits instead of being billed.
- **Quality:** Opus graded every answer blind, against the code, scoring correctness and completeness 0–10. The answers were shuffled under neutral labels, so the grader didn't know which setup wrote each one.

## Results (medians per question, then averaged)

### Sonnet

| | No graph | spannercg | codegraph |
|---|---|---|---|
| Tokens | 451k | 453k (±0%) | 431k (−5%) |
| Cost | $0.38 | $0.35 (−8%) | $0.36 (−5%) |
| Time | 53s | 55s | 46s (−13%) |
| Tool calls / files read | 34 / 21 | 27 / 11 | 21 / 9 |
| Correctness / completeness | 8.2 / 8.9 | 8.3 / 8.6 | **9.2** / 8.9 |

### Opus (no graph vs codegraph)

| | No graph | codegraph |
|---|---|---|
| Tokens | 381k | 331k (−13%) |
| Cost | $0.95 | $0.77 (−19%) |
| Time | 49s | 46s (−5%) |
| Tool calls / files read | 34 / 23 | 28 / 17 |
| Correctness / completeness | 9.1 / 8.9 | 9.2 / 9.1 |

Per question, the savings tracked how much digging the question needed:
- **The many-file question** saved 22% of tokens and 32% of cost on Opus.
- **The narrow question** cost slightly *more* with a graph, on both models.

## Takeaways

- **The savings are far below codegraph's published 62% fewer tokens / 44% lower cost.** Here it was 5–19% lower cost. Even with a graph, agents kept opening files to check what it said: 9–17 files per question, against zero in codegraph's own runs.
- **Weaker models gain mostly in accuracy.** With Sonnet, codegraph stopped confidently wrong answers (8.2 → 9.2). Opus was already accurate on its own.
- **codegraph beat this fork** on accuracy and speed.
- **Indexing the whole repo took about 10 seconds**, so on repos this size a shared server saves little indexing time.

**Caveats:**
- The sample is small: 3 questions on one repo, 3 runs per setup, and one grading pass.
- The repo's `CLAUDE.md` helps the no-graph setup.
- Bash was disabled in every setup.

## Running it

1. Put a clone of your repo at `repos/none`, `repos/sg` and `repos/cg`.
2. Index `repos/sg` with `spannercg index` and `repos/cg` with `codegraph init && codegraph index`.
3. Install codegraph with `npm install --prefix tools/cg @colbymchenry/codegraph`.
4. Write `questions.json` (see `questions.example.json`).
5. Run the benchmark: `node run.mjs 3 sonnet` (or `BENCH_OUT=results-opus node run.mjs 3 opus none,cg`).
6. Summarize with `node summarize.mjs`, then grade blind with `node judge.mjs`. Prefix both with `BENCH_OUT=<folder>` when the run used one.

Questions and answers describe the benchmarked code, so keep them out of public repos.
