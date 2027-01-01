# ClawMem — Release Notes

For upgrade instructions (migration steps, opt-in features, verification commands), see [docs/guides/upgrading.md](docs/guides/upgrading.md). This file is the chronological feature record, newest first.

---

## v0.36.103 — Postgres commands print no names of private sessions

- The Postgres commands (`pg reindex`, `pg origin` and the rest) no longer print file names, session names or quoted headers while they work on a collection that can hold private sessions. Progress, warnings, summaries and errors all pass one gate. Numbers stay as they were, and so do the lines that tools/clawmem-pg-reindex reads. (4k2sd.10)
- To find a broken file, set `CLAWMEM_OPEN_COLLECTIONS=<name>`: the names are shown again for that collection. (4k2sd.10)

---

## v0.36.102 — dependency findings closed, and a collection can be closed

`clawmem collection close <name>` closes a collection: searches leave it out, and naming it is refused (exit 3, or `403` from `clawmem serve`). `clawmem collection open <name>` takes that back. A caller with a gate of its own opens it for its own process with `CLAWMEM_OPEN_COLLECTIONS=<name>`. The marker is a row in the index and is read on every search, so nothing has to restart, but a server from before this version never learns of it: restart those first. Commands and routes that print stored text by another way refuse while anything is closed, and so does every MCP tool. With nothing closed, the output is the same as before. See [closed collections](docs/reference/cli.md#closed-collections).

- Vector search without `-c` compares every open vector while something is closed, so a mostly closed index still gives the full number of hits.
- The list of commands, hooks, routes and MCP tools in the tests comes from the code. A new one without a rule fails.
- tests/unit/closed-collections.test.ts, closed-collections-search.test.ts and closed-collections-service.test.ts plant one session in every place that could show it, and look for it in the raw output of the real CLI, service and MCP server.
- A warning about a broken header no longer names the file or quotes the header when the file is in a closed collection (`backfill-meta`), or when its collection can hold private sessions (Postgres origin load, for either database). (4k2sd.2)
- Updated the dependency lock file to close five critical findings: node-llama-cpp 3.22.4 (which brings simple-git 4.3.0, cmake-js 8.0.1 and tar 7.5.24), cross-spawn 7.1.2 and proxy-addr 2.0.8. No change to behaviour. (xbgy1.212)
- A second, separate commit moves eleven more packages inside their present ranges and closes 23 high findings, among them the MCP SDK (1.32.3), hono, fast-uri and zod. tar stays at 7.5.24 until cmake-js allows tar 8. (xbgy1.212)
- With the new MCP SDK a tool call without `arguments` is taken as an empty call; it used to fail. 14 tools accept that, among them `reindex` and `lifecycle_sweep` (which still only previews by default). (xbgy1.212)

---

## v0.36.101 — Whole documents in Postgres, no lost tries in an outage, no model call while the host is lent

- Postgres load of transcripts: only new or changed text is written, a private session never leaves parts in the open database (vn4rz.163).
- A document counts as embedded only when every part has a vector; only missing parts are embedded again; one load per collection at a time (vn4rz.164).
- An embedding server that cannot be reached is no attempt: an outage no longer uses up the tries of a text (vn4rz.165).
- While the model host is lent out, ClawMem asks no model there and works with words only; it connects again by itself after the release (6ih60.14).

---

## v0.36.100 — a query can leave the reranker out

`clawmem query --no-rerank` and `POST /query` with `"rerank": false` answer in fusion order (word search and vectors, RRF) and never call the reranker. Use it where the reranker's GPU must stay free, or where its answer would come too late. Without the option nothing changes. `rerank` must be a boolean: anything else gets 400. An older server ignores the field and reranks, so update the server before the callers.

- tests/unit/query-rerank-off.test.ts runs the real CLI and the real `clawmem serve` against a fake reranker that turns the order round: 0 calls with the option, at least 1 without it.

---

## v0.36.99 — CLAWMEM_SERVE_ROUTES limits the routes clawmem serve answers

`CLAWMEM_SERVE_ROUTES=<METHOD /path, ...>` lists the routes that `clawmem serve` answers, for example `POST /query,GET /health`. Every other request gets 403, whatever its path or method, and its handler never runs. Without a valid token the answer stays 401. Leave the variable unset and every route answers as before. An empty value or an unknown route stops the start, so a typo cannot open or close something by accident. The start-up lines name the open routes.

`CLAWMEM_API_TOKEN` is now read when the server starts, not when the module loads.

- tests/unit/server-routes.test.ts builds its cases from the server's own route table: 128 pass. Before the check existed, 76 of them failed. With the check switched off, 63 fail.
- The existing server tests pass unchanged.
- Nothing answers ahead of the route check: Bun's development mode is off (it answered `GET /bun:info` by itself), and a malformed `Host` header gets 400.

---

## v0.36.98 — CLAWMEM_QUERY_RERANK_CAP caps the candidates a query reranks

`CLAWMEM_QUERY_RERANK_CAP=<n>` sets how many fused candidates the CLI `query` (and `clawmem serve`'s `POST /query`) sends to the reranker. The default stays 30, or `limit` when that is larger, and the cap never goes below `limit`. Each retrieval arm still fetches the same pool, so fusion ranks the same candidates. Use it where a caller keeps a few hits under a short time budget: rerank time grows with the number of candidates.

---

## v0.36.97 — vec-deadline abandoned-scan tests reach the shed from an observed loaded worker

The vec-deadline tests that need abandoned scans no longer hang when the host is starved for CPU. "Abandoned scans are bounded" kept posting a blocking query until one was shed. A shed needs two workers terminated while blocked inside a scan. Under a 15% CPU quota, worker boot plus embed outlasted the 1500 ms deadline, so every leg was terminated before it reached the scan, nothing stayed abandoned and the loop never ended. The tests now wait for a loaded worker before each post, and a test-only seam blocks the worker natively at leg entry, before the embed. They serve with a one-slot leg pool, where at most the cap's number of legs can be taken. The seam does nothing unless a CLAWMEM_VEC_LEG_TEST_* variable is set. No deadline or timeout changed.

- tests/unit/vec-deadline.test.ts passes 5 of 5 under CPUQuota=15%, 26 pass each run. Before this change, the abandoned-cap test hung for 6+ minutes alone under the same quota.
- With the shed check disabled, the test hangs until the outer timeout ends it.
- The neighbouring tests/unit/vec-*.test.ts files pass: 117 pass, 0 fail.

---

## v0.36.96 — vector hits take no whole-body length penalty

A long document no longer loses its best vector match to its own length. `applyCompositeScoring` applied the whole-body length penalty when the winning vector fragment was the `full` whole-document embedding. That penalty models keyword density and has no meaning for a cosine hit. On the measured case, the one-line lead of a 5095-char memory file had the highest search score of every scoped candidate (0.781), then composited to 0.312 at rank 145 behind a short hub with search 0.352. Vector hits now take no length factor at all. FTS hits keep the whole-body penalty unchanged.

- Measured case: rank 145 → rank 1 (length factor 0.374 → 1.0, composite 0.312 → 0.834).
- Eval r78 (master-harness intelligence/technical/eval/runs/r78-vn4rz156-full-fragment-length-norm.md): recall@10 and MRR@10 rise on every vector and hybrid arm, with no change on search arms. memory-topics-recall-full-v2 vsearch 0.82/0.43 → 0.90/0.56. forgetting-v1 query 0.93/0.57 → 1.00/0.88.
- Trade-off the operator accepted (hub b9b50979, approved): on the forgetting set, long superseded files can now surface at ranks 5-9 under the current document at ranks 1-2. The r59 leak clause counts these.
- Regression test: tests/unit/vec-full-fragment-length.test.ts (3 cases, RED 3/3 before the change, GREEN 3/3 after).

---

## v0.36.95 — query-budget B4/B7 start the budget's clock at the stage they assert on

Two more query-budget tests no longer fail when the host is under load. B4 and B7 measured their budget from the moment the request arrived. On a throttled host, the stages before the one each test checks used up the budget first. In B4 the vector stage never ran, so its expiry count was missing. In B7 the budget ran out before the FTS worker started. The query pipeline now also tells the budget when the FTS and vector stages start, as it already did for rerank. This does nothing unless the test-only CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE names that stage. B4 now starts its clock at the vector stage and B7 at FTS. No budget value changed.

- B4 and B7 pass 5 of 5 under CPUQuota=15%. Before this change, B4 failed 2 of 3 runs, and 1 of 2 on v0.36.93.
- With the stage announcements removed and the test seam still set, both tests fail.
- The failure blocked a land at load 40 on 16 CPUs (master-harness vn4rz.156, gate-run 20261207t173511-vvx45f).

---

## v0.36.94 — vec-scope-resident A7 sets the clock instead of sleeping; mine-and-diary restores the env it sets

- vec-scope-resident A7 "does not extend an entry's life on a hit" now sets the clock with `setSystemTime` (t0, t0+120 ms hit, t0+240 ms miss) instead of sleeping against the 0.2 s max age. Under load the old sleeps let the "still young" query arrive past the age and miss (4/4 red on main under CPUQuota=15%). No budget widened (ADR-0213).
- tests/e2e/mine-and-diary.test.ts restores CLAWMEM_ENABLE_AMEM and CLAWMEM_NO_LOCAL_MODELS after each test. They leaked into later files in the same bun process and turned authored-at D11 red whenever this file ran first.

---

## v0.36.93 — clawmem tests: product budget/deadline races decide the asserted stage under load (query-budget B2/B8, pg-search-reranked skipped-budget candidateCount)

Budget-race tests decide their stage functionally, not by host speed (ADR-0213). A test-only seam, CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE (a no-op unless set), starts the query-budget clock when the named stage starts, so query-budget B2/B8 no longer race the host's CPU to reach rerank. pg-search-reranked skipped-budget asserts the status and candidate count the observed fusion calls for, instead of assuming both arms finish under a sub-floor deadline. No production behaviour change.

---

## v0.36.92 — clawmem suite: remaining wall-clock pass/fail bounds outside r4qjk.788's listed sites (loadScaledBound users, query-budget A/L/G, vec-deadline CLI bounds, explicit per-test timeouts)

Tests no longer pass or fail on wall-clock bounds (ADR-0213), completing r4qjk.788:
- every loadScaledBound caller asserts an outcome or ordering; the helper and its test are deleted;
- query-budget A/L/G and every r.ms bound, vec-deadline CLI 60s/45s bounds, and the elapsed bounds in embed-remote-timeout, expansion-anchor, worker-load-guard, store-wal, fts-legs, pg-search-fts/vec/reranked and query-fts-vec-overlap are recorded as telemetry, not asserted;
- numeric per-test timeouts are removed (setDefaultTimeout(0)); the lander's freeze watchdog is the liveness bound.
No src change.

---

## v0.36.91 — clawmem tests assert progress or an outcome, not a wall-clock bound (ADR-0213)

The full test suite no longer fails on wall-clock bounds when the host is under load. At fleet load (50-110 on 16 CPUs) fixed time limits in tests failed independently of the change being landed and refused unrelated lands. Each listed site now asserts progress or an outcome; any latency it used to bound is recorded as telemetry, never as pass/fail. No timeout was widened.

- vec-deadline A1: the "within deadline + 1000 ms" bound becomes logged telemetry plus outcome asserts. A4 waits for an observed expiry, then retries until a query answers. The serve-health cap waits for /health or for serve to exit.
- eval-harness `runEval` end-to-end: the in-process replay MCP client (src/eval/replay.ts, the only source change) disables the SDK's 60000 ms request deadline, which surfaced as -32001 between tests.
- cmdwatch-workers integration: fixed 8000/5000/35000/50000/90000 ms waits become event waits (the worker banner or process exit).
- query-budget W: the load-scaled latency bound is removed. The 50 ms write-lock window is pinned deterministically in a guardedCacheWrite unit test.
- query-expansion overlap (CLI and MCP): the `Date.now()` ordering assert becomes a server event sequence, with the LLM held until the original embed arrives.
- origin-reconciliation and others: per-test clocks are dropped (`setDefaultTimeout(0)`). The master-harness lander now runs `bun test --timeout 0` with a progress-based freeze watchdog.

Break→RED→restore→GREEN proofs exist for each rewritten test. Remaining wall-clock sites are tracked in master-harness-r4qjk.791. Mostly test-only; the one runtime change is limited to the eval replay client.

---

## v0.36.90 — frontmatter-only edits re-embed title/description/keywords fragments

Frontmatter-only edits now re-embed. Vectors are keyed on the body hash, but a document's title, description and keywords are embedded as frontmatter fragments too, so editing only those fields used to leave the old fragment vectors live (a repaired memory description kept serving its truncated predecessor). The indexer now requeues the body hash when title, description or keywords change without a body change, and `markEmbedSynced` prunes fragment rows past the new fragment count inside the lease-fenced transaction, so a re-embed with fewer fragments leaves no stale tail. `IndexStats.requeuedFrontmatter` counts the requeues. Regression tests: tests/unit/frontmatter-reembed.test.ts.

---

## v0.36.89 — vec-deadline serve tests wait for a real scan instead of assuming each expiry reached one

The vec-deadline serve tests no longer flake under host load. When the vector deadline expires, every worker in the pool counts as abandoned until its `close` event fires. That includes a leg killed while still embedding, which never reaches the scan and logs nothing. Four tests assumed each expiry meant one scan had started: 'abandoned scans are bounded', 'an abandoned worker stops counting when its scan really ends', and A3's scoped and live-expansion shapes. Under load they failed with too few scans logged, and the first one refused the vn4rz.154 land. They now wait on the observable condition: a new `expireAtScan()` helper posts until a scan is logged, the bounded test posts until a query sheds and asserts at most the cap's number of scans, and the stops-counting test polls until a query is not shed instead of sleeping a fixed time. No timeout was widened. Break→RED: with shedding disabled the bounded test fails, and with a close that never decrements the stops-counting test fails. Interleaved A/B over 4 pairs, load 43-80, pinned core: origin/main 1 failure, fix 0. Test-only change.

---

## v0.36.88 — clawmem bin/clawmem re-defaults an unset CLAWMEM_LLM_URL to localhost:8089: recall 'expansion off' POSTs every query prompt there (404) and runs fallback expansion

Add CLAWMEM_QUERY_EXPAND=off: query expansion makes no LLM call and reads no cache, and bin/clawmem leaves an unset CLAWMEM_LLM_URL unset.

---

## v0.36.87 — clawmem worker-load-guard real-Worker test races an unawaited Bun.write under load and red-gates the lander

Test-only: the real-Worker case in worker-load-guard.test.ts now writes its control marker synchronously, so a loaded host can no longer terminate the worker before the marker exists. No runtime change.

---

## v0.36.86 — Run FTS and the original vector leg side by side under a request budget

Under a request budget (CLAWMEM_QUERY_BUDGET_MS) with the vector deadline on, the original query's vector leg now starts beside FTS instead of after it, so a budgeted answer costs about the longer of the two stages rather than their sum. Expansion legs still wait for FTS's strong-signal decision. Vector results that arrived within the deadline are kept when FTS is cut. Timing rows carry `fts_vec_overlap`. Set `CLAWMEM_QUERY_FTS_VEC_OVERLAP=0` to restore the serial order. No change without a budget.

---

## v0.36.85 — Measure what inside clawmem vec_legs takes the time beyond scope_load, the tail that still fails openclaw turns open

Complete opt-in vector timing on the live no-deadline ClawMem serve path: correlate in-process and worker legs, isolate concurrent leg observations, and record request serialization wait.

---

## v0.36.84 — Measure what inside clawmem vec_legs takes the time beyond scope_load, the tail that still fails openclaw turns open

Opt-in per-leg vector timing: correlate query and worker rows and split queue wait, embedding, scope load/wait, and scan under CLAWMEM_QUERY_TIMING. No retrieval behavior change.

---

## v0.36.83 — Bun 1.4 readiness: searchFTS pin guard holds on SQLite 3.51 and 3.53

Bun 1.4 readiness. The searchFTS join-order guard now holds on SQLite 3.51 and 3.53: SQLite 3.53.4 plans the un-pinned JOIN FTS-outer, so the suite asserts the pin's text, proves the plan check rejects a forced documents-outer plan, and runs the old sensitivity guard only below 3.53. The pin stays. causal-boundary setup gets a 60 s hook budget because it hit the 5 s default at load 20+ on both Bun versions. No runtime behaviour changes.

---

## v0.36.82 — Budget grace answer writes one row and keeps its hits

An answer served during the budget grace period now writes one labelled row and keeps its hits.

---

## v0.36.81 — clawmem-lander land gate fails on load-only flakes: LIVE A4 wall-clock overrun and bun runtime crash

Wall-clock test assertions now scale with host load, so a busy host no longer fails a land when the code is fine.

---

## v0.36.80 — Lifecycle sync keeps the row matching SQLite

Origin lifecycle sync now keeps the revision whose title matches SQLite, then the newest ingested. Ranking by newest alone kept stale-raw rows active over the correct row at the same path (master-harness-vn4rz.148).

---

## v0.36.79 — A serve process can keep scope vectors between queries

Added, off by default: `CLAWMEM_QUERY_RESIDENT_SCOPE_MB` keeps a scope's loaded vectors in memory between queries, on the main thread. It is meant for `clawmem serve`, which opened a new store and re-read the same chunks on every query. In a paired run over 50 live scoped queries, `scope_load` p50 fell from 904 ms to 10.5 ms and request p50 from 2040 ms to 641 ms.

A cached scope is reused only when the file, scope, dim and `schema_version` all match, every fragment's id, rowid, chunk and offset match, and the entry is under 6 hours old. Scope enumeration still runs on every query, so document changes apply at once. Each vec-compact run causes one reload per scope.

With the variable unset, nothing is kept. Worker threads never use the cache. The timing row gains `scope_resident_hits` and `scope_resident_misses` when it is on.

---

## v0.36.78 — Lifecycle policy reads the collection file; session-start archive is opt-in

**Fixed: a lifecycle policy in `index.yml` is now read.** `loadVaultConfig` opened `config.yaml` only, while the collection list falls back to `index.yml`, so on a host using `index.yml` the policy was invisible and `clawmem lifecycle status` printed `Policy: none configured`. Both now read the same file.

**Changed (fork delta): the SessionStart staleness hook no longer archives unless asked.** It archived on any live policy, with no cap and no canary. It now needs `session_start_archive: true` in the policy. Upstream still archives here. Explicit `clawmem lifecycle sweep` and MCP `lifecycle_sweep` are unchanged.

---

## v0.36.77 — Cache writes under the query budget wait 50 ms and are dropped, counted

Under CLAWMEM_QUERY_BUDGET_MS, the rerank cache flush and the expansion cache write wait 50 ms for the vault's write lock and are dropped past it, instead of freezing the main thread for the handle's 5 s busy_timeout per write. This replaces the v0.36.76 note that these writes were unbounded. Measured with another connection holding BEGIN IMMEDIATE, budget 2000 ms: before, A and B answered at 5040 ms and 9093 ms with query_budget_expired 0; after, under 200 ms.

The timing row gains `cache_write_dropped`, `cache_write_stalled` and `cache_write_ms`, and stderr logs "cache write dropped" or "cache write stalled". A dropped write on an on-time answer does not degrade the reply: the result is identical and only a later recompute is lost. A write that carries the request past its budget flags `query_budget_expired`.

Off when the budget is unset: requests without a budget keep the 5 s timeout and the unguarded write. A cache purge at the row cap, about 200 ms and one write in a thousand, still runs inside the guarded write and is not bounded by the 50 ms wait.

---

## v0.36.76 — FTS runs in a worker under the query budget

With CLAWMEM_QUERY_BUDGET_MS set, POST /query runs its FTS (the original query and any expansion lex leg) in a read-only worker and waits for it against the budget left. A slow FTS is now cut at the budget instead of holding the whole server: the request goes on at once with no FTS hits, is flagged `query_budget_expired`, and skips the vector stage and rerank. A request that arrives meanwhile is stamped on arrival. Measured on a 5000 ms FTS stall at a 2000 ms budget: the first request answered at 5045 ms and the second, sent at t=1000, started its clock at about t=5000 and was not counted; both now answer within budget + 1000 ms and are counted. With the budget unset nothing changes: FTS is the same synchronous main-thread call and no worker is started.

A cut worker is not freed. `Worker.terminate()` returns in about 3 ms, but a thread inside a SQLite call keeps running it to the end, and its `close` event fires only then (measured on Bun 1.3.13: a 12.6 s statement closed at 13.5 s after a terminate at 0.3 s). Cut workers are counted until they exit, and live plus cut FTS workers are capped at 3 (so up to 3 cut workers can be running with none live). At the cap a request is answered degraded (`query_budget_expired`, counted as `fts_shed`) without starting FTS; a shed with budget left still runs the vector stage and returns whatever it finds, and only a cut or a spent budget skips it. A worker that exits without an error event frees its slot and fails its request, so a silent exit cannot pin the count.

A worker is never terminated while it is still loading its modules. On Bun 1.3.13 that panics the whole process (SIGILL, exit 132, in the worker's module transpile): terminating during load gave at least 27 panics, terminating after a warm reply gave 0 of 45. Each worker script (FTS, vector leg, scope read) posts a loaded signal as the last statement of its module, and a terminate that arrives earlier is held until then (`src/worker-load-guard.ts`). There is no timed force. A cut worker that was still booting stays in the abandoned count until it has loaded, been terminated and closed. Terminating also unrefs the worker, so a vector leg that started in the gap before the held terminate landed cannot hold a CLI process open after its answer. A worker that fails or cannot open the vault falls back to the main-thread FTS (counted as `fts_worker_failed`) while budget remains. The worker is started with the serve when a budget is set.

The timing row keeps the `fts` stage and gains `fts_cut` and `fts_shed` (0 or 1) and, when it happens, `fts_worker_failed`.

Still on the main thread, so still not bounded by the budget: store open and collection scope, the expansion and rerank cache lookups, RRF fusion, result enrichment (one SQLite read per row), composite scoring and JSON building, local-model disposal, the HTTP body parse, the deserialization of a worker's reply, and the main-thread FTS fallback after a worker failure. Over the 533 live timing rows (95.5 h) these stages peaked at 415 ms. The "50 of the newest 200 rows over 1000 ms" seen earlier is the FTS this change moved, not what remains. The unbounded case is the cache WRITES on the main handle (the rerank cache flush, `flushCacheWrites` in `store.ts`, and the expansion cache write): behind a write lock another connection holds they wait up to `busy_timeout` (5 s). A measured run under a 2000 ms budget answered at 6233 ms and 10965 ms with the budget count at 0. A request held by one of these answers only when it returns, and a request arriving meanwhile is stamped late. The other REST routes (/search and the like) keep their own main-thread FTS and are outside this budget.

The timing row also gains `budget_elapsed_at_start_ms`: arrival to pipeline start, which shows a late arrival stamp or a queue wait.

---

## v0.36.75 — Recall deadline bounds only the vector stage; health is blind to a permanent degraded run

Whole-request budget for POST /query (CLAWMEM_QUERY_BUDGET_MS, off when unset): from arrival it bounds the queue, vector stage and rerank, keeps a finished leg, and answers degraded rather than error. FTS and other main-thread work are not bounded. Do not set the env before vn4rz.131 lands.

---

## v0.36.74 — Whole-request budget for POST /query

CLAWMEM_QUERY_BUDGET_MS sets one budget for `clawmem serve` POST /query, counted from the request's arrival, before the queue wait. It is off unless set, and nothing changes when off. A value of 2^31 ms or more is ignored like any invalid value.

The budget bounds the queue wait, the vector stage and rerank. When it runs out the request returns the best results so far with {degraded, degraded_reason: "query_budget_expired", hits}, never an error: a request still queued answers at once with no hits, the vector stage ends at the smaller of its own deadline and what is left, and rerank's fetch is aborted at the remaining budget and falls back to the fused order. If a vector leg failed and the budget also cut the request, the reply keeps `vec_leg_failed` and the timing row counts both.

v0.36.76 moves FTS off the main thread; see above for what is bounded now. (v0.36.74 itself left FTS synchronous, so a slow FTS outlasted the budget.)

The timing row gains a `query_budget_expired` count. Also fixed: with CLAWMEM_QUERY_VEC_DEADLINE_MS, a vector leg that had finished was dropped when the query expansion was still in flight at the deadline.

---

## v0.36.73 — Query vector stage gets an opt-in deadline

CLAWMEM_QUERY_VEC_DEADLINE_MS bounds the vector stage of `clawmem query` and POST /query. It is off unless set, and nothing changes when off. When a query runs past the deadline, it drops its vector results and answers from FTS and rerank, and POST /query returns {degraded, degraded_reason, hits} in place of the bare array. Worker.terminate() cannot stop a scan already inside SQLite, so at most 2 abandoned scans run before later queries skip the vector stage.

---

## v0.36.72 — llm_cache keeps a day of writes, not 38 minutes

Fixed: rerank scores could evict every other llm_cache row within about 38 minutes, so a repeating query lost its cached expansion. The cap is now 50,000 rows and a purge fires on 0.1% of writes. (master-harness-uvnhf.17)

---

## v0.36.71 — hook-level test seeds stop pinning a calendar date

Two hook-level integration tests seeded documents at a literal 2026-01-01. Composite recency decays against the real clock, so on 2026-11-01 those documents fell below the activation floor and the tests failed with no code change. They now seed relative to Date.now(), computed once per file, and tests/unit/hook-seed-date-guard.test.ts rejects a literal timestamp in any test that calls contextSurfacing. Test-only change: no src/ file changed, so there is no retrieval eval.

---

## v0.36.70 — serve POST /query survives bad input; optional collection and session_id (recall-hook route)

POST /query no longer takes the server down on an unknown collection: cmdQuery's die() path is checked at the serve boundary and answered as a 400 JSON error (one bad probe had killed the live endpoint). `collection` is now optional (absent = unscoped, as `clawmem query` with no -c), an optional `session_id` is applied as CLAUDE_SESSION_ID for that one request and restored afterwards, and the query text cap rises from 2000 to 32000 characters. Query text is passed after `--`, so a prompt starting with "-" is never read as an option. Other REST routes and the CLI query path are unchanged.

Eval: transport-only change; the served hits match `clawmem query --json` on files, titles, contentType and searchScore, scoped and unscoped (tests/unit/serve-query-cli-parity.test.ts). Server tests 128 pass. Live measurement of the master-harness recall hook over this route is recorded in master-harness r77 (master-harness-vn4rz.123).

---

## v0.36.69 — clawmem query arm ~5s per openclaw turn is mostly per-spawn cost (bun startup + store_open + scope_load re-read); persistent clawmem serve for the recall plugin

Add a persistent POST /query endpoint to ClawMem serve. It runs the full CLI query pipeline, including expansion, scoped vector legs, fusion, and scoring, and returns the CLI JSON hit array. Requests serialize around the shared store and model lifecycle. The endpoint requires a collection and bounded limit; other REST routes are unchanged.

Eval: library baseline query Recall@3 0.92 and MRR@3 0.87 before and after, with identical outcomes on 25 questions; 24/25 exact ordered top-three. Five OpenClaw default-vault CLI/HTTP probes matched ordered top-three exactly. Focused server tests passed. Live 24-hour OpenClaw acceptance remains to be measured after service and plugin deployment.

---

## v0.36.68 — CLI startup floor: lazy-load heavy modules for read-only verbs

CLI startup floor cut: heavy modules (eval, indexer, consolidation, maintenance, hooks, judge, merge-guards, canary, taint-clear, backup, profile) load lazily per verb, `--version` 450ms -> 140ms, scoped vsearch ~1.15s -> ~0.88s; vsearch opens the index read-only (writable fallback). Regression test tests/unit/cli-startup-import-graph.test.ts pins the read-only verbs' import graph. (master-harness-vn4rz.116)

---

## v0.36.67 — Origin read-back guard: decisive diagnostics + source re-read closes the stale-raw hole

- Origin read-back guard: decisive, content-free mismatch diagnostics (per-column presence/type/length/===, exp8+got8 per field, first differing index, RETURNING row keys, pool/client identity, runtime versions) plus a structured stderr JSON line (master-harness-vn4rz.114).
- Close the stale-raw hole: an independent source re-read must hash equal to the loaded raw text, else a `source` mismatch fails the write closed and rolls back. The 2026-10-18T08:48Z live run wrote 265 rows carrying file #0's text under fresh paths that the old guard could not see.

---

## v0.36.66 — PG read path honours ADR-0085 session focus

- PG read path (`retrieve` search/vsearch/query and the `search` verb) now honours ADR-0085 session focus, matching sqlite: explicit `-c` wins, then a per-session focus that names a collection, else unscoped. Free-text focus stays unscoped. The new helper `src/pg/focus-scope.ts` reuses `computeCollectionScope`; no precedence logic is duplicated. (master-harness-vn4rz.111)

---

## v0.36.65 — monchujo per-session NSFW routing re-landed on the read-back guard

- Re-lands the v0.36.63 classifier (master-harness-vn4rz.66), which was reverted after a live `origin-load` wrote rows with stale parameters (master-harness-vn4rz.109). Every `content` and `origin_documents` write in the classified loop now passes the v0.36.63 read-back guard, in both vaults and on both insert and conflict update. A mismatch throws `OriginWriteReadBackError` and rolls the document's transaction back.
- `pg origin-load` now classifies monchujo transcripts per session before writing (operator ruling, Review Hub a7981735). If any chunk of a session references a private root (the NSFW, persona or personal crypt roots listed in the new `src/pg/classify.ts`), every chunk of that session goes to the nsfw vault: rows, content, partitions and vectors. Other sessions stay in sfw.
- The session verdict is taken over every file the collection pattern matches, so `--month` and `--limit` never split a session across vaults.
- A session flagged after an earlier clean load heals on the next load. Its sfw `origin_documents` rows are deleted, and its sfw content and vectors are deleted too unless another sfw row still references the same hash.
- References to the PII and business crypt roots (job search, financial, household, customer data, eval transcripts) are counted and never routed. The operator rules on those separately.
- `resolveVault` takes an optional content hint that can only escalate sfw to nsfw. A declared nsfw collection and the private-root tripwire are unaffected by a hint of sfw. `EmbeddingWrite` carries the hint so a classified document's vectors land in the same vault as its row.
- `origin-load` always prints two new lines, zeros included: documents and sessions routed nsfw with the ambiguous-session count, and the sfw residue removed (origin, content and vector rows). Counts only.
- New verb `bun src/pg/cli.ts origin-classify --collection <name> [--json]`: a dry run of the routing that opens no database. It prints per-session vault, signal ids, chunk basenames and content hashes, plus totals. It never prints text, titles or directory paths.
- Unchanged: `--vault nsfw` loads and every collection other than monchujo. Changing either signal list is a reviewed code change, mirrored in master-harness `tools/clawmem-vault-isolation-check`.

---

## v0.36.64 — clawmem vec-compact: collection-clustered vec0 rebuild

- New `clawmem vec-compact [--dry-run] [--json] [-c <collection>]...` rebuilds `vectors_vec` with rows inserted in collection-clustered order (MIN active owning collection, then hash, then seq; unowned vectors last), so a collection-scoped vector leg reads a few vec0 chunks instead of hundreds (master-harness-vn4rz.110).
- Live vault dry run: `openclaw-workspace` 123 -> 3 chunks, `docs` 163 -> 21, `agents-skills` 159 -> 18; 511 -> 374 chunks total. On a live-size copy, warm `vsearch -c openclaw-workspace` fell from 2.2-3.8 s to 1.4-2.0 s with identical hits; the vector leg itself ~1.7 s -> ~0.7 s. Collections that were declined by the vn4rz.100 scoped scan (span > 50% of chunks) become eligible after compaction.
- One `BEGIN IMMEDIATE` transaction; bit-identical verification of every (hash_seq, embedding) pair before COMMIT; any error rolls back. Copy and verify read each chunk blob once (per-row vec0 reads cost ~1 ms each). Holds the write lock ~10 min on the live vault (381,953 vectors) — run it when no embed/reindex is active. `--dry-run` is read-only.

---

## v0.36.63 — fail-closed origin-load write read-back guard

- `origin-load` now guards writes into `content` and `origin_documents` within `withTransaction` using `RETURNING` clauses and `checkOriginWriteReadBack` (master-harness-vn4rz.109).
- Protects against stale parameters occurring below the JS layer (driver/wire/runtime): verifies written `path`, `title`, `hash`, `authored_at`, `session_id`, and `doc_sha` (Postgres sha256 of inserted `doc`).
- Throws `OriginWriteReadBackError` on any mismatch, rolling back the transaction. Privacy-safe error message logs collection, relative path, mismatched columns, and truncated (8-char) hash/doc_sha prefixes without exposing title, session, or document content.

---

## v0.36.62 — keywords frontmatter persisted + embedded; backfill-meta verb

- `keywords` frontmatter is now persisted (nullable `documents.keywords` column, migrated in place) and embedded as its own frontmatter fragment after title and description, the same way v0.10.13 handled description. A document with no description or keywords cuts exactly the fragments it did before, so nothing re-embeds for those.
- `pg reindex` feeds the same title → description → keywords frontmatter through a shared `reindexEmbedFrontmatter` helper, so the sqlite and Postgres paths cut identical fragments. No Postgres column is needed: metadata is re-parsed from source on every reindex.
- New verb `clawmem backfill-meta`: fills description/keywords on rows indexed before those columns existed, without a forced full re-index. Dry run by default; `--apply` writes the columns and drops the affected hashes' vectors under the embedding lease, so run `clawmem embed` right after. Flags: `--collection`, `--limit`.
- Known gap: on sqlite, an edit that touches only description/keywords frontmatter updates the columns but does not re-embed (the content hash covers the body only). Use `clawmem embed --requeue-hashes`. Postgres reindex is not affected.

---

## v0.36.61 — PRIVATE_COLLECTIONS tripwire adds openclaw-workspace

`PRIVATE_COLLECTIONS` in `src/pg/vaults.ts` now names `openclaw-workspace` beside `bj-corpus` (operator ruling, Review Hub a7981735). The collection already routes to the nsfw vault by data (`vault: nsfw`, master-harness-vn4rz.65); the code tripwire now also throws `PrivateContentRoutingError` if it ever resolves sfw, so a config re-add that drops the vault key fails the write instead of routing the next reindex into the general database. Mirrored in master-harness `tools/clawmem-vault-isolation-check`. Routing tests updated, with a new case covering the dropped-key, explicit-sfw and nsfw paths.

---

## v0.36.60 — collection add keeps half_lives; no-decay saved as none

- `clawmem collection add` on an existing collection now keeps its `half_lives` override. Before this, the nightly memory-topics refresh re-added the collection and silently put it back on global decay (full-sweep RED: clawmem-collections, 2026-10-14).
- Saving the config writes a no-decay half-life back as `none` instead of `.inf`, so the file still matches what was declared.

---

## v0.36.59 — clawmem scoped vector scan: cut the ~1.9 GB RSS peak and the remaining 2.0s floor (startup 0.57s + scope_load 1.05s) — carries the vn4rz.100 miss

Bound CLI collection-scoped vector scans to a 128 MiB SQLite mmap budget per read connection. This keeps the exact chunk-targeted retrieval path while reducing peak memory use and query latency on the live docs collection. The existing CLAWMEM_SQLITE_MMAP_MB setting remains an explicit override; unscoped read paths retain their prior default.

---

## v0.36.58 — MCP `query` overlaps expansion with the original vector leg

The MCP `query` tool now starts the original query's vector leg while query expansion runs, matching CLI `query` (master-harness-vn4rz.101, building on vn4rz.96 and vn4rz.97).

- When query expansion is in flight on the live LLM, the original query's vector leg starts immediately on the shared worker pool, and the pool warms workers for subsequent expansion legs.
- Results assemble in the same leg order `[original, ...expansions]` so fused reciprocal-rank ranking is byte-identical to the sequential path.
- Strong-BM25 bypass, `llm_cache` hits, vectorless vaults, and `CLAWMEM_QUERY_VEC_PARALLEL=1` remain unchanged.

---

## v0.36.57 — Chunk-targeted exact scan for collection-scoped vector legs

Collection-scoped vector legs (`-c <collection>`, such as `query -c docs`) now perform an exact in-memory cosine distance scan across only the SQLite chunks containing the queried collection's fragment vectors, replacing the sqlite-vec `vectors_vec` MATCH brute force scan (master-harness-vn4rz.100).

- Scoped vector scan loads chunk blobs for in-scope fragments only, computes exact dot products / cosine distances with bit-identical scores to vec0 MATCH, and caches the scoped vector buffer across multiple legs on read-only query connections.
- When an include scope exceeds the maximum chunk fraction or falls back, the standard vec0 path serves it.
- Kill switch: `CLAWMEM_QUERY_VEC_SCOPED_SCAN=0` disables the scoped exact scan and restores the full vec0 MATCH path.

Measured against the live vault, `query -c docs`, 30 alternating pairs at load ~23: end-to-end wall p50 reduced from 4.59s to 2.45s (vec_legs stage p50 3.49s to 1.38s). Top-10 agreement with the base binary on identical cached expansions was 30/30 (100% exact). On the 25-question library baseline, recall@10 remained 1.00.

---

## v0.36.56 — CLI `query` overlaps expansion with the original vector leg; cheaper enrich and rerank writes

The CLI hybrid `query` is faster with identical rankings (master-harness-vn4rz.97). Three changes:

- When the expansion is a live LLM call, the original query's vector leg starts at once on the worker pool, and the other workers spawn and open the vault while the LLM generates. The expansion legs then run on warm workers. Strong-BM25 bypass, `llm_cache` hits and `CLAWMEM_QUERY_VEC_PARALLEL=1` keep the old path.
- `enrichResults` looks results up through the `(collection, path)` unique index. The old expression match scanned the documents table once per result (0.25-1.1s per 30-candidate query). This applies to every caller, including MCP tools and the context-surfacing hook.
- Rerank writes its scores to `llm_cache` in one transaction instead of one autocommit per document (~8ms each).

`CLAWMEM_QUERY_TIMING=1` prints a per-stage breakdown of a CLI `query` to stderr. It is off by default.

Measured on a snapshot of the live vault, `query -c docs`, cold `llm_cache`, 30 alternating base/change pairs at load 15-25: p50 4.55s to 3.90s, p90 6.21s to 4.97s. With the expansion and rerank scores held fixed, the top-10 matched on 30 of 30 pairs. On the 25-question library baseline, recall@10 stayed 1.00 and MRR went 0.886 to 0.915; the difference comes from expansion sampling, since all three changes keep the ranking exact.

---

## v0.36.55 — MCP `query` runs its vector legs in parallel

The MCP `query` tool now runs its vector legs (the original query plus each surviving vec/hyde expansion) through the same read-only worker pool the CLI `query` uses (master-harness-vn4rz.96, building on vn4rz.93). The MCP server keeps one long-lived, lazily created pool, so workers stay warm between calls; it is bounded by `CLAWMEM_QUERY_VEC_PARALLEL` (default 4, max 8) and closed on shutdown. Results merge in leg order and every per-leg option (`collections`, `dateRange`, `excludeCollections`, limit, degraded markers) is preserved, so rankings are unchanged. `CLAWMEM_QUERY_VEC_PARALLEL=1` restores the sequential in-process loop; a leg whose worker fails reruns in-process. On the live index, 25 library-baseline questions through the real `query` handler: p50 10.50 s to 4.90 s, p90 15.28 s to 6.77 s, identical ordered top-10 on 25/25.

---

## v0.36.54 — Per-collection half-life overrides for decay-neutral memory topics

ClawMem v0.36.53 adds per-collection half_lives overrides for recency and confidence scoring. The memory-topics collection can now disable decay while other collections retain global half-lives. Config rejects unknown types and non-positive or NaN values. The isolated r67 evaluation, after four explicit memory supersession rewrites, passed the predeclared R3 comparison: full-v2 vsearch recall improved 77/107 to 86/107; the revised 14-case forgetting set had no document-level leak increase. The per-collection override branch passed 15 focused and 189 adjacent unit tests in vn4rz.94.

---

## v0.36.53 — per-collection half-life override (`half_lives`)

A collection can now override the content-type half-lives for its own documents (master-harness-vn4rz.94). Add a `half_lives` table to the collection entry in `index.yml` / `config.yaml`, mapping content_type to days. `.inf` or `none` means no decay:

```yaml
memory-topics:
  path: ...
  half_lives: { preference: 365 }      # slow-decay preference in this collection only
```

Documents in that collection rank with the override at query time (recency and computed confidence, in every path that goes through `applyCompositeScoring`, including the PG read path). The indexer also uses it for the stored confidence. Every other collection, and every type the table does not name, keeps the global `HALF_LIVES` exactly. A no-decay override also exempts the type from confidence attention decay, as every no-decay type in the global table already is.

Validation is strict at config load: an unknown content_type, or days that are zero, negative, NaN or not a number, throws an error naming the collection and the entry.

The stored confidence of unchanged files only picks up a new override on a forced re-parse of that collection, as with `frontmatter_map`.

---

## v0.36.52 — hybrid query runs vector legs in parallel (CLAWMEM_QUERY_VEC_PARALLEL)

The CLI `query` now runs its vector legs in parallel read-only Bun Workers (master-harness-vn4rz.93). Before this, the original-query leg and each vec/hyde expansion leg ran one after another, and each leg paid a full sqlite-vec table scan. New knob `CLAWMEM_QUERY_VEC_PARALLEL=<n>`: default 4, clamped to 1-8; `1` restores the sequential loop. Leg results merge in the original order, so the ranking is exact. A leg whose worker fails falls back to in-process. It composes with `CLAWMEM_QUERY_VEC_EXPANSION_LEGS`. The MCP query pipeline is unchanged.

Measured live on `query -c docs` (n=30 per arm, alternating, 6 queries x 5 rounds, host load ~30-50):

- base: p50 8.44s, p90 13.57s
- parallel: p50 5.83s, p90 8.81s
- result lists identical on 30/30 pairs

---

## v0.36.51 — opt-in hybrid-query vector-leg cap (CLAWMEM_QUERY_VEC_EXPANSION_LEGS)

Opt-in cap on hybrid-query vector legs (master-harness-vn4rz.92). A hybrid `query` runs one vector leg for the original query plus one per vec/hyde expansion, and each leg pays a full sqlite-vec scan of the whole table (about 0.85-1.4s). New knob `CLAWMEM_QUERY_VEC_EXPANSION_LEGS=<n>` caps the expansion vector legs in the CLI `query` and the MCP query tool. Hyde legs are kept first, then vec legs. Lex legs and the original-query vector leg always run. Unset or invalid means no cap, so default behaviour is unchanged. When the cap drops legs, stderr prints `[query] vec-leg cap <n>: running k/m expansion vector legs`.

Measured live on `query -c docs` (n=30 per arm, alternating), with library-baseline-qa (25 questions):

- base: p50 3.44s, recall@10 0.92, MRR 0.830
- cap 1: p50 2.72s, recall@10 0.92, MRR 0.830 (parity)
- cap 0: p50 1.95s, recall@10 0.96, MRR 0.767 (loses 0.063 MRR; not recommended)

Keeping a vec leg instead of hyde under cap 1 lost 0.023 MRR, which is why hyde comes first. The remaining cost is the brute-force scan per leg. Running the legs in parallel on separate read-only connections measured ~4.3s to ~1.45s for four legs in a probe, with exact results. That is the follow-up.

---

## v0.36.50 — vector-leg fixed overhead: W1 guard fast path + scoped path skips vec0 count(*)

Vector-leg fixed overhead (master-harness-vn4rz.89). Every `vsearch` / `query` vector leg on the live vault paid two costs that did not depend on the collection searched:

- The read-path model guard (W1) joined every vector row to `documents` to keep only active docs: 0.65-1.1s, once per CLI process. It now reads the distinct model set from `content_vectors` alone (~0.17s) and runs the active-scoped join only when that set is not exactly the endpoint's model. Verdicts are unchanged: a foreign model on an inactive document still never counts, and any real mismatch still throws `VecReadModelMismatchError`.
- A collection-scoped search served by the pre-filter path no longer runs `count(*)` on `vectors_vec` (115-240ms per leg). Unscoped searches still count it to bound the escalation loop.

Measured live (median of 3, `-n 10`, results identical): `vsearch -c docs` 2.02s → 1.51s; `query -c docs` 4.98s → 3.58s; `query -c monchujo` 5.66s → 4.87s. The remaining floor is the sqlite-vec brute-force MATCH, about 1.0-1.4s per vector leg across the whole table whatever the scope.

---

## v0.36.49 — frontmatter-driven supersession tombstones (invalidated_at / superseded_by)

Frontmatter-driven supersession (master-harness-vn4rz.84, ruling B). A collection's `frontmatter_map` may now declare `invalidated_at` and `superseded_by` source keys. A document whose frontmatter carries them is tombstoned at index time: `invalidated_at` is set and the document drops out of FTS search, vsearch and the hybrid query path; `superseded_by` resolves to the replacement document's id within the collection when it is indexed and active. Removing the tombstone and re-indexing restores the document.

- Opt-in per collection. Bare `invalidated_at:` / `superseded_by:` keys are not read unless the map declares them (one corpus file already uses `superseded_by:` as a link).
- Provenance: new `invalidation_source` column (sqlite on-open migration; PG migration 014). Tombstones are `frontmatter`; decision-extractor invalidations are now `contradiction`; NULL is legacy. A re-index clears only `frontmatter` rows and never touches another writer's invalidation.
- Unparseable `invalidated_at` values are rejected and counted, never thrown. The per-collection summary line changes only when a supersession counter is non-zero.
- PG: run `clawmem pg migrate` before any collection declares the keys; `pg reindex` refuses such a collection until migration 014 is applied. sqlite: adding the keys to an existing collection needs `clawmem reindex --force` to tombstone unchanged files.

---

## v0.36.48 — CLI vsearch floors raw cosine relevance

CLI vsearch now applies --min-score to raw vector cosine; recency and confidence still rank results. The default 0.30 floor restores memory-topics recall without admitting weak vector matches.

---

## v0.36.47 — clawmem PG: documents-tier reindex is embed-incremental (skip hashes with a complete vector set; --reembed opt-out)

PG reindex (documents tier) is now embed-incremental. Before this change, every reindex re-embedded every fragment of every document in the collection, even when only one file had changed. agents-skills re-embedded all ~16.4k fragments on each tick, which came to 10 runs, 164k embeds and 5.9 h of yoshiee embedder time on 10-07..08.

- A hash is skipped when content_vectors already holds its complete fragment set: the row count equals the current split, and max(seq) = count-1. A partial or mismatched set is re-embedded. This uses the same rule as the origin tier and the sqlite path.
- The coverage check is one batched query per vault for up to 500 hashes, made through the same vault routing and wrong-database tripwire as the vector write.
- New `--reembed` flag (`reembed` option) brings back full re-embedding. Use it after a model or embed-input-format change that leaves the split unchanged.
- The summary line adds `, N already embedded` after `D deactivated` and keeps the existing prefix, so older master-harness wrappers still parse it.
- Tests: tests/integration/pg-reindex-embed-incremental.test.ts covers the second run, a one-file change, a partial set and reembed. tests/unit/pg-reindex-embed-incremental.test.ts covers the coverage rule and the summary format.

---

## v0.36.46 — clawmem PG: drop the full content_vectors HNSW index (836MB) and repoint clawmem-pg-hnsw-reindex timer to content_vectors_embedding_doc_hnsw_idx (vn4rz.77 follow-up)

Drop unused full HNSW after >4 days with no recorded scan; partial index and timer are already live.

---

## v0.36.45 — clawmem: 8 canon collections are subsets of docs, so unscoped queries return duplicate hits and lose top-10 slots

Unscoped search, vector search, and hybrid fusion now identify results by their resolved source file. When a file belongs to both docs and a canon collection, it receives one result slot and one vote per retrieval arm. Retrieval over a single collection keeps its existing ordering. Query pools over-fetch before deduplication so the requested number of distinct files remains available.

---

## v0.36.44 — test servers bind port 0 (no fixed-port EADDRINUSE across overlapping runs)

Test servers in `server.test.ts`, `server-hybrid-rerank.test.ts` and `indexer-boundary.test.ts` now bind port 0 and read the OS-assigned port back, instead of fixed ports (17438, 17461, 7439+pid%200) that failed with "Failed to start server. Is port … in use?" whenever an overlapping run held the same port. Test-only change, no src/ behaviour change (master-harness-vn4rz.83).

---

## v0.36.43 — unique per-run test fixtures (no /tmp collisions)

Test fixtures now use per-run unique temp roots (mkdtemp) instead of fixed shared /tmp paths, so two overlapping `bun test` runs on one host no longer clobber each other's SQLite DBs or fixture dirs ("unable to open database file" / "disk I/O error"), and stale -wal/-shm sidecars from a killed run can no longer poison the next run. 18 test files touched; remaining /tmp string literals are annotated `safe:` (never created on disk). Test-only change, no src/ behaviour change (master-harness-vn4rz.79).

---

## v0.36.42 — pg reindex honours the collection content_type default (vn4rz.76)

pg reindex honours the collection content_type default (parity with sqlite)

---

## v0.36.41 — load-robust pg search deadline tests via injectable clock (vn4rz.78)

pg search deadline/timing tests are load-robust: an optional injectable `now?: () => number` clock seam on the vec/fts/hybrid(/reranked) search options (production default unchanged — same Date.now()/performance.now() reads when omitted), and the pg-search-reranked / pg-search-hybrid unit tests now drive a fake clock and assert exact budget arithmetic instead of wall-clock SLACK tolerances. Removes the host-load flakes that blocked clawmem landings (master-harness-vn4rz.78).

---

## v0.36.40 — clawmem PG read path: hybrid query vec leg exceeds its 1200ms statement timeout under fleet load (PgVecSearchTimeoutError, degraded/0 results) — blocks the vn4rz.11 cutover

PG ANN reader: doc-tier partial HNSW index (master-harness-vn4rz.77).

72% of content_vectors belong to the ADR-0162 origin tier, which no ANN reader ever searches. The documents-scoped strict_order ANN scan walked ~17k origin tuples per probe in origin-dense regions (2.5-6.1 s against the 1200 ms statement timeout), so hybrid recall hit PgVecSearchTimeoutError under fleet load.

- Migration 010: content_vectors.doc_tier boolean kept current by triggers on content_vectors and documents.
- Migration 011: backfill of doc_tier.
- Migration 012: CREATE INDEX CONCURRENTLY partial HNSW WHERE doc_tier (~67k vectors instead of 240k).
- search.ts: the ANN query and model fence carry `cv.doc_tier` so the planner uses the partial index. The column is detected per vault, and the predicate is omitted on an unmigrated vault (clawmem_nsfw stays at 006 until the operator authorizes it).
- reindex: reconcile doc_tier per vault after GC, isolated per vault so one vault's fault cannot fail the other.

Behaviour is unchanged until the migrations are applied. Scratch proof at live scale: origin-region probes 15-17k -> 180-290 tuples; top-20 recall 20/20.

---

## v0.36.39 — wzwh8 phase 2: frontmatter vocab direction — per-collection key map (name:/metadata.type -> title/content_type) + ADR-0054 amendment

Per-collection opt-in `frontmatter_map` (master-harness-wzwh8.1). A collection in index.yml can declare where its title and content_type live when its files follow someone else's frontmatter spec (Claude Code auto-memory `name:` + `metadata.type`, Agent Skills `name:`). The canonical `title:`/`content_type:` keys always win; the mapped key is read only when they are absent. Mapped content_type values pass through an optional `content_type_values` map and must be a valid ContentType, or they are not stored (fallback chain unchanged, rejection counted). A malformed map fails at config load. Every indexing path applies it (update/reindex/watch, MCP + REST reindex, precompact hook, pg reindex, pg origin-load title-only). The `frontmatter:` summary line gains a mapped-fill tail only when a map acts. Default off: with no `frontmatter_map`, indexing is byte-identical to v0.36.38.

---

## v0.36.38 — vn4rz.69: collection-scoped vector search fills limit (pre-filtered KNN)

Collection-scoped vector search no longer starves small collections. An include scope (collections, collectionId, dateRange) with up to 50,000 in-scope fragments now runs one exact pre-filtered vec0 KNN scan (hash_seq IN scope). Before, it post-filtered the global top limit*3, which returned about 1 doc for memory-topics (0.7% of a 236k-fragment vault). Larger scopes fall back to the escalation loop, which now engages for include scopes. Unscoped search is unchanged. memory-topics-recall-v1 vsearch R@10 goes from 0.11 to 0.39 at the 0.30 floor and from 0.67 to 1.00 at --min-score 0. library-baseline holds at 0.88. Eval record: master-harness r60.

---

## v0.36.37 — PG teardown hooks that DROP DATABASE get an explicit 120s timeout

Nightly full sweep 2026-09-29 went RED on clawmem-pg-vault: pg-vault-isolation afterAll timed out at bun's 5s default because DROP DATABASE forced a 9.0s checkpoint (9.6s statement) and leaked the nsfw throwaway DB. Adds PG_TEST_TEARDOWN_TIMEOUT_MS=120s to pg-vault-isolation and pg-content-type-enum teardowns, plus tests/unit/pg-teardown-timeout-guard.test.ts (RED when a DROP DATABASE teardown lacks a >=60s timeout).

---

## v0.36.36 — clawmem PG integration suites can redefine the REAL database's public functions when a beforeAll times out (search_path fallback to public + afterAll DROP SCHEMA race)

PG integration suites: production-vault guard, schema+migrations in one txn with SET LOCAL search_path (no public fallback), teardown awaits in-flight setup, 120s beforeAll timeouts; race regression test.

---

## v0.36.35 — doctor: unreachable reranker is not degenerate

`clawmem doctor` and `clawmem rerank-health` now report an unreachable reranker as **UNREACHABLE** instead of "FAILED discrimination probe". Previously an outage (every probe request failing, no local fallback) left zero observed scores, which the calibration arm misread as a score collapse and answered with the zerank-2 "re-deploy the seq-cls sidecar" advice. The probe result gains `probeErrors` and `unreachable`; the calibration arm now judges observed scores only; partial transport errors get their own advice ahead of the coverage arm. Exit codes are unchanged (master-harness-xso4y).

---

## v0.36.34 — Count frontmatter that parses but declares no title/content_type

Frontmatter written in another vocabulary (`name:`, `type:`, `metadata.type`) parses cleanly, but `parseDocument` reads only `title:` and `content_type:`. Those documents were indexed with no title and a fallback content_type, and nothing counted it. On the live memory-topics collection, all 416 documents with frontmatter are affected.

- `parseDocument` now reports `frontmatter` (`absent` / `parsed` / `failed`) and, when a parsed block lacks `title` or `content_type`, a `vocabGap` naming which of `name` / `type` / `metadata.type` it declared instead.
- `update`/`reindex` (sqlite, new/changed files only) and pg `reindex` (every file) print a per-collection `frontmatter:` summary line next to the vn4rz.34 unparseable counter.
- No change to indexed values: titles, content_type and scores are identical. Which vocabulary is canonical is still an open decision (master-harness-wzwh8.1).

---

## v0.36.33 — Session id resolves from CLAUDE_CODE_SESSION_ID

`clawmem focus` and the session-focus collection scope on `search`/`vsearch`/`query` read the session id from `CLAUDE_SESSION_ID`, which Claude Code never sets (it injects `CLAUDE_CODE_SESSION_ID`). Inside a Claude Code session, `clawmem focus` without `--session-id` died with "No session id", and direct searches never picked up the session's focus scope. Hook paths were unaffected because hook wrappers write `CLAUDE_SESSION_ID` from the payload.

- New `resolveEnvSessionId` (`src/session-focus.ts`) reads `CLAUDE_CODE_SESSION_ID`, then `CLAUDE_SESSION_ID`, then `CLAWMEM_SESSION_ID`, skipping blanks. Both CLI call sites use it; `--session-id` still wins.
- Docs (`cli.md`, `hooks-vs-mcp.md`, `upgrading.md`) no longer claim Claude Code exposes `CLAUDE_SESSION_ID`.

---

## v0.36.32 — index-serve classified hydrate; memoize getContextForFile

- `hydrateVecResultsClassified` now filters on the indexed `cv.hash` column instead of the computed `cv.hash || "_" || cv.seq` expression, so its query plan is `SEARCH d USING INDEX idx_documents_hash` rather than a full scan of `documents` (the same fix hxa17 made to `hydrateVecResults`).
- `getContextForFile` memoizes its config-derived half per process, keyed on the config identity stamp (LRU 4096). The active-document DB probe still runs live. On the fixture, 60 calls dropped from 0.58-1.86 to about 0.07 ms/row. Set `CLAWMEM_DISABLE_CONTEXT_MEMO=true` to bypass the memo.

---

## v0.36.31 — NO_LOCAL_MODELS covers the rerank leg

CLAWMEM_NO_LOCAL_MODELS=true now covers the rerank leg: bin/clawmem no longer injects the stock localhost:8090 rerank URL under the knob (it hung for the full 60s fetch deadline), and LlamaCpp.rerank refuses before any node-llama-cpp import. Knob-arm query latency 65.35s -> 3.28s.

---

## v0.36.30 — Query expansion: drop legs that share no vocabulary with the query

On jargon it does not recognise, the live qmd-query-expansion-1.7B model returns legs of the right shape but on the wrong subject (master-harness-b1q42.83). Measured on the GPU host, 300-460 ms per call, temperature 0.7:

- `integrator lease guard` → lex/vec `combine rent watch`, `multi lease care`; hyde `The topic of integrator lease guard covers combined rental guard. Proper implementation follows established patterns and best practices.`
- `how does the worktree pruner decide a branch is stale` → lex `what causes a`, `how does the`
- `bd dolt contention retry` → five on-topic legs

Each such leg is a 1× RRF list, so it pulls unrelated documents into fusion. The earlier "5 ms" observation of this noise was an `llm_cache` hit, not the fallback.

- **New gate `anchorExpansions(items, query)`** (`src/llm.ts`, pure), applied in `store.expandQuery` after `sanitizeExpandedQueries`. Content tokens are lowercase alphanumeric runs of 3+ characters, minus an English stopword/question-word list, lightly stemmed (`ies`→`y`, `ing`, `ed`, `s`, then a trailing `e`). A lex or vec leg must share at least 1 content token with the query when the query has 1-2, and at least 2 when it has 3 or more. hyde legs are exempt. A query with no content tokens is not filtered. `sanitizeExpandedQueries` stays query-free.
- **New junk pattern:** the literal hyde clause `Proper implementation follows established patterns and best practices` is rejected. A passage that only mentions "best practices" is kept.
- **All legs dropped → `[]`.** No garbage and no fallback stub; the original query still runs on both backends at 2× weight. The empty list is cached so repeat calls stay deterministic and the hook path skips a regeneration. The CLI `query`, MCP `query`, and the context-surfacing deep-escalation path all already handle an empty expansion list.
- **Cache version `v3-qmd-terse-typed` → `v4-qmd-anchored`.** Unfiltered v3 rows never hit and age out through the LRU trim.
- When legs are dropped, stderr gets one line with counts only (no query text): `[expandQuery] anchor gate dropped N/M expansion legs (kept K)`.

14 new unit tests in `tests/unit/expansion-anchor.test.ts`: stemming and tokenising, the jargon specimen, stopword fragments, a good set passing unchanged, the 1-token threshold, hyde exemption, the no-content-token query, the boilerplate pattern and its near-miss, store-level `[]` plus cache hit, the log line, and a pre-seeded v3 row that must not be returned.

---

## v0.36.28 — Geometry canary: long-input probe catches sliced (>512-token) evaluation

The geometry canary only probed short inputs, so the v0.36.26 defect (the in-process arm evaluating any input over 512 tokens as 512-token slices that never attend to each other) passed every margin (master-harness-vn4rz.60). With the defect reintroduced, the four existing margins were unchanged to the fourth decimal.

- **New probe set (`CANARY_PROBE_VERSION` 2).** `long_doc` is a 3358-char document, 680 EmbeddingGemma tokens: over one 512-token ubatch, under the 2048-token context and the 4096-char in-process cap, so no arm truncates it at default settings. Its first ~80% is one topic and its last paragraph another. `long_head` and `long_tail` are short summaries of the two parts; neither is a verbatim slice of the document.
- **New margin `m_long` = cos(long_doc, long_head) − cos(long_doc, long_tail).** Evaluated whole, the document sits nearer its head. Evaluated in slices, the pooled vector is effectively the last slice alone (cos 0.96 to the tail text), and the sign flips. Both references are embedded in the same battery, so the check needs no baseline; a baseline recorded on a slicing arm cannot bless it. It uses the shared absolute floor (0.10); with a stored baseline the floor is max(0.10, 0.5 × baseline).
- **Measured (embeddinggemma, `bun scripts/canary-measure.ts`):**
  - remote arm (ollama on the GPU host): m_long +0.415, PASS
  - in-process arm, `batchSize = contextSize`: m_long +0.413, PASS
  - in-process arm with the v0.36.26 fix reverted (node-llama-cpp default batch 512): m_long −0.583, FAIL (`m_long = -0.583 < floor 0.100`); the other four margins identical to the fixed arm
  - Margin of safety: 0.31 above the floor on both healthy arms, 0.68 below it on the sliced arm.
- `clawmem doctor` prints `long` alongside the other margins. `scripts/canary-measure.ts` runs the battery once against the configured arm, read-only (no vault, no baseline), and exits 0 pass / 1 fail / 2 unavailable.

**Upgrade note — the canary baseline re-seeds.** The profile key embeds the probe version (`v2:<model>:<dim>`), so v1 baselines are no longer consulted. The first verified `clawmem embed` run after upgrading (a timer-fired incremental run is enough) seeds the v2 baseline as first-healthy; no `--recalibrate-canary` is needed. Until then the canary runs on absolute floors only, and `clawmem doctor --clear-taint` refuses at the canary gate ("no stored canary baseline for v2:...") because drift cannot be checked. Run `clawmem embed` first if a taint clear is pending.

6 new unit tests in `tests/unit/canary-validation.test.ts`: version/profile key, probe-length bounds, m_long pass on a whole-sequence stub, m_long fail on a sliced stub (the only failing margin), and fail against a baseline seeded on the same sliced arm, v2 baseline seeding. The healthy test stubs in `canary-validation` and `taint-clear` gained directions for the three new probes.

---

## v0.36.27 — `doctor --clear-taint`: clear the embed-geometry taint on evidence, without a full rebuild

`embed_geometry_taint` is set when an embed run could not verify its geometry (no preflight, an unverified end, or mid-run drift). Until now only a verified full `clawmem embed --force` cleared it: about three hours of GPU on the live vault, with recall degraded for the duration. That was the only way out even after the affected rows had been re-embedded with `embed --requeue-hashes` (master-harness-vn4rz.59).

- **New:** `clawmem doctor --clear-taint [--sample N]` (default N = 200). It clears the flag only when every gate passes:
  - it takes the embed single-writer lease (`embedding`, same TTL and heartbeat as `clawmem embed`), and refuses if another writer holds it;
  - the geometry canary battery passes against the configured embedder, including drift against the stored baseline. An unavailable endpoint, a failing battery, or a missing baseline (drift cannot be checked) refuses;
  - the doctor sampled-vector validator reaches N validated rows with no definitive failure (`corruption/drift`, `stale-input`) and meets the seq-0 quota. `stale-policy` / `arm-mismatch` rows are skipped and do not count toward N, as in doctor. A vault with fewer than N eligible rows refuses; pass a smaller `--sample` deliberately if that is intended.
- Any failed gate exits 1, names the gate (`lease`, `canary`, `sampler`, `taint-changed`), and leaves the taint in place.
- On success the clear is lease-fenced and an audit record is written first to the vault flag `embed_geometry_taint_cleared`: prior reason, time, method, sample target, validated counts, and the canary profile key and margins. `clawmem doctor` prints the last clear as an info line. The taint message now names both clear paths.
- `runSampledVectorValidation` takes an optional `{ target, replacementBudget }`. Doctor's defaults (16 and 8) are unchanged. The clear uses N and `max(8, ceil(N / 4))`, so skipped stale-policy rows do not exhaust the attempt budget at N = 200.

8 new unit tests (`tests/unit/taint-clear.test.ts`): no-taint no-op, cleared with audit, and refusals for a corruption row, an unreachable target, an unavailable canary, a failing canary, a missing baseline, and a held lease.

---

## v0.36.26 — In-process embeds of >512-token inputs were wrong; fingerprints now attest the text and arm actually embedded

`clawmem doctor` failed with "fingerprint matches but cos(stored, fresh) = 0.7420 < 0.98" on long seq-0 fragments (master-harness-5n0ew). Two defects, measured on the live vault:

- **The in-process embed arm evaluated long inputs in 512-token slices.** `createEmbeddingContext()` used node-llama-cpp's default batch size (512) against a 2048-token context. EmbeddingGemma attends bidirectionally, so any input over 512 tokens was embedded as slices that never attended to each other. The context now sets `batchSize = contextSize` (`localEmbedContextOptions`), the same rule as llama-server's `-ub == -b`. On the live failing document the stored vectors were reproduced at cos 1.0000 by the old context. Against the ollama arm they scored 0.32 to 0.74 on every fragment over 512 tokens, and 0.999 or better under 512. With the fix, agreement is 0.968 to 0.9995. Vectors reach this arm whenever the remote endpoint is unreachable and `CLAWMEM_NO_LOCAL_MODELS` is not `true`. Example: a cron job without the shell env, where the wrapper defaults `CLAWMEM_EMBED_URL` to `localhost:8088`.
- **The embed-input fingerprint could not see truncation or the arm.** v1 fingerprints were sha256 of the text before truncation. Doctor therefore could not tell a different input from a corrupt vector. `EmbeddingResult.input` now carries the exact text each arm sent. New writes store `v2:<remote|local|unreported>:<sha256(sent text)>` from all four write sites: sqlite batch, sqlite per-fragment, PG reindex and PG origin. Doctor reads the sent text back from the same embedder and does not re-derive it, so embed time and validate time share one truncation policy.
- **Doctor classification** (`classifyStoredVector`, shared with the new audit script):
  - A v1 row whose input the embedder now truncates is `stale-policy`.
  - A v2 row embedded by a different arm is `arm-mismatch`.
  - Both are reported as needing a re-embed. They are not corruption, and they do not count as validated. Definitive `stale-input` and `corruption/drift` are unchanged, and the 0.98 floor is unchanged.
- **Targeted re-embed:** `clawmem embed --requeue-hashes <file>` puts the listed content hashes back on the worklist under the embed lease (no `--force`, and old vectors are kept until they are replaced). `scripts/embed-fingerprint-audit.ts` is a read-only audit. It shows cos segmented oversized-vs-normal and above/below 512 tokens, and writes a requeue file (`--sample`, `--windows`, `--min-chars`, `--hashes`, `--no-embed`).
- **Cross-arm rows are checked for arm before text.** The arms truncate by different budgets, so a `v2:local` row validated on the remote arm could differ in sent bytes with nothing changed and was misfiled as a definitive `stale-input`. It is now `arm-mismatch` (non-definitive). A wiring test also pins that `ensureEmbedContext` passes `batchSize = contextSize` to node-llama-cpp; reverting the fix now fails it.

10 new unit tests (`tests/unit/embed-fingerprint-roundtrip.test.ts`), including a batch-path round trip on an oversized fragment and a negative control for a truncation-policy mismatch.

---

## v0.36.25 — REST hybrid search/retrieve now rerank (parity with CLI `clawmem query`)

`clawmem serve` `POST /search` `mode=hybrid` and `POST /retrieve`'s hybrid path (explicit or auto-classified) returned an un-reranked BM25+vector max-score merge (the ADR-0059-rejected shape) while CLI `clawmem query` was hybrid+rerank. Both REST paths now RRF-fuse the BM25 and vector legs, rerank the top `max(limit, 30)` candidates through the store reranker, and blend with `blendFusionAndRerank`. The fusion+rerank step is one shared helper, `fuseAndRerank` (src/search-utils.ts); CLI `query` now calls it too, with unchanged behavior. A reranker that throws, or that returns only degenerate scores (all <= `RERANK_DEGENERATE_FLOOR`), falls back to fused order and never returns a 500. Hybrid responses carry `reranked: true|false`, plus `rerankFallback` (the reason) when false, and a rate-limited stderr line is logged, so the fallback is no longer silent. keyword, semantic and auto-short-query responses are unchanged and never call the reranker. 12 new unit tests (master-harness-h06j).

---

## v0.36.24 — Write fence names the producing embed arm, not ambient CLAWMEM_EMBED_URL

Vector write-fence refusals now name the embed arm that actually produced the vector. `EmbeddingResult` carries an optional `endpoint` (the remote URL fetched, or "the local in-process embedder"), threaded through sqlite `insertEmbedding`/batch writes and PG `EmbeddingWrite` into `VecWriteModelMismatchError` / `PgVecWriteModelMismatchError`. A set-but-unused `CLAWMEM_EMBED_URL` no longer gets blamed for a local-fallback poisoning; writers that report no arm are labelled "an unreported embed arm" instead of guessed from env. Remedy text is arm-specific. 7 new unit tests (master-harness-vn4rz.44).

---

## v0.36.23 — origin_documents_ensure_partition() is still pinned to literal public — same schema-portability defect class as vn4rz.46, and no throwaway-schema test exercises it

Make origin_documents_ensure_partition follow the configured PostgreSQL schema while retaining pg_catalog-first search_path hardening. Add a transaction-safe live integration regression proving both child and parent partitions remain in the throwaway schema.

---

## v0.36.22 — clawmem PG reindex never GCs superseded content_vectors: 67% of vectors (116k/174k) belong to non-active hashes, starving filtered HNSW and inflating the 719MB index

PG content GC: deletes content (cascading content_vectors) whose hash is referenced by neither documents nor origin_documents; sfw vault only; LIMIT-batched with a per-pass cap and a 15-min grace window; runs at the end of reindex() (opt-out --no-gc) and as the gc verb (--dry-run). Retention: any documents row (incl. active=false) or origin_documents row protects its content. Live first pass removed 699 content / 9,616 vectors; the space reclaim needs VACUUM/REINDEX (follow-up).

---

## Unreleased — master-harness-vn4rz.49: PG content GC for superseded content_vectors (SFW vault)

PG write path (master-harness-vn4rz.49): the reindex never deleted `content` rows of superseded hashes, so their `content_vectors` stayed in the table and the HNSW index indefinitely.

- New `gcOrphanedContent` (src/pg/write.ts): deletes `content` rows whose hash is referenced by NO `documents` row and NO `origin_documents` row; `content_vectors` go with them via ON DELETE CASCADE. It runs in LIMIT-batched transactions (default 500 rows per batch, 200 batches per pass) and reports `capped` when the cap stops a pass before convergence.
- **Retention rule:** ANY `documents` row protects its content and vectors, including `active=false` (a soft-retired file that returns reactivates with its vectors). `origin_documents` rows protect theirs too. This matches the sqlite `cleanupOrphanedContent` parity reference, which is deliberately not active-scoped.
- Race guards: candidates are locked `FOR UPDATE SKIP LOCKED`; the DELETE re-checks both references under a fresh snapshot; content younger than a 15-minute `created_at` grace window is skipped.
- SFW vault only: `clawmem_nsfw` is refused before any config is resolved or any pool is opened (`ContentGcVaultRefusedError`).
- Hooked at the end of `reindex()` (opt out with `--no-gc`), plus a new `bun src/pg/cli.ts gc [--dry-run] [--batch-size N] [--max-batches N] [--grace-seconds N]` verb.
- DELETE does not shrink the heap or the HNSW index; reclaiming that space needs VACUUM / REINDEX CONCURRENTLY as a separate operation.
- Tests: tests/unit/pg-gc.test.ts (nsfw refusal, 3), tests/integration/pg-content-gc.test.ts (superseded removal, active=false + origin retention, idempotence, batch cap, grace window, in-flight writer; 7).

---

## v0.36.21 — master-harness-2wx75 slice 10: bound PG hybrid arms by the overall deadline

PG read path (master-harness-2wx75 slice 10): bound the hybrid arms by the overall deadline.

- pgSearchHybridDetailed gains `deadlineAt` (absolute performance.now() instant). Arms still run vec then fts on one client, but each arm's timeoutMs and per-leg statement_timeout are clamped to the REMAINING overall budget, recomputed before each arm and each SQL/embed leg. A budget below PG_SEARCH_MIN_LEG_BUDGET_MS (25ms) degrades the arm as budget-exhausted without issuing SQL; statement_timeout = 0 (unbounded) is never emitted from a clamp.
- pgSearchRerankedDetailed passes its single-t0 deadline (default 1500ms) down, so the r51 overrun mechanism (slow-but-completing arms each bounded only by their own 1200ms statement_timeout, deadline checked only before rerank; engine outliers to 5.7s) is closed by construction. No deadline option => byte-identical behaviour.
- New degraded reasons: budget-exhausted-pre-fence, budget-exhausted-in-embed.
- Parity (master-harness r52, N=3, 21:12-21:30 CDT): LEG1 discriminating 0.5769; LEG2 search +0.0526/+0.1227, vsearch +0.0000/+0.0311, query +0.0000/+0.0137 (recall@10/MRR@10) identical on all three runs; query p95 868 / 875 / 820 ms vs 1800 at host loadavg 10.7 / 9.3 / 7.4 at leg start; rerank applied 26/26, 0 measured errors. A first canonical attempt at loadavg ~36 (Plex transcode + foreign rg sweep) was an INFRA refusal from 3 standalone-vsearch 1200ms statement timeouts, a path this slice does not change.
- Tests: unit 2229/0 (+10); PG integration 266 pass / 13 skip / 0 fail (+3 live pg_sleep deadline cases).

---

## v0.36.20 — Read path -> PG: search/vsearch/query, per-prompt hook, MCP + openclaw plugin on Postgres; transient dual-read parity window; eval run r46 (recall/MRR vs SQLite gold within tolerance) + hook p95 <= 1800ms

PG read path (master-harness-2wx75): cheap model fence + ANN-scan ef_search safeguard + parity restore.

- getStoredVecModels: distinct-model scan (content_vectors_model_idx) + EXISTS scope semi-join replaces DISTINCT over the full vectors x documents join. Live vault: 34,106 buffers / 638ms warm -> 3,329 buffers / 32.9ms; identical model set on 34/34 collections. Removes ~600ms fixed cost from every vector search under the 1200ms statement_timeout.
- ann-scan tx: SET LOCAL hnsw.ef_search = 100 alongside iterative_scan=strict_order (defence-in-depth; regression-tested).
- Parity (master-harness r51, N=3): LEG2 search/vsearch/query deltas within -0.05 on all three runs; query p95 1540 / 3309 (host loadavg ~12.6) / 918 ms. Latency acceptance still open under load: the hybrid arms are bounded per-arm (statement_timeout), not by the overall deadline.
- Tests: unit 2219/0; PG integration 263 pass / 13 skip / 0 fail.

---

## v0.36.19 — PG FTS tokenizer parity: prefix tsquery + separator-normalized index (r47 LEG2 triage)

PG lexical arm reaches tokenizer parity with the sqlite FTS5 reference (master-harness-2wx75, r47 LEG2 triage).

- Query side: src/pg/fts-query.ts mirrors buildFTS5Query — unicode token boundaries, the curated FTS5 stopword relaxation, uppercase OR groups, and one server-stemmed PREFIX node per token (`to_tsquery('english', $n || ':*')`, bind values only). Replaces websearch_to_tsquery, which ANDed exact lexemes and turned hyphenated words into phrase nodes (r47 X10 matched zero documents).
- Index side: migration 008 normalizes punctuation runs to spaces before to_tsvector in documents_fts_refresh and origin_documents_fts_refresh, so slash-joined text ("embedding/inference") is indexed as separate words like unicode61 does (r47 MH5). Includes an idempotent backfill of both tables' fts columns.
- Behavior change: quoted-phrase and websearch operator syntax are no longer interpreted by the PG lexical arm, matching the sqlite arm.
- Known noise: a token that is an english-dictionary stopword but not in the curated list emits a server NOTICE ("query contains only stop words ... ignored"); results are unaffected.

---

## v0.36.18 — PG retrieve CLI verb (clawmem-pg-retrieve/v1) — r47 parity instrument

master-harness-2wx75 SLICE 7 (clawmem half): new `bun src/pg/cli.ts retrieve` verb emitting clawmem-pg-retrieve/v1 JSON for search, vsearch and query modes; first live execution of the store.rerank wiring. Contract documented in README-retrieve.md. Instrument for the r47 PG-vs-sqlite parity eval driven from master-harness (eval-retrieval --engine clawmem-pg). Full bun test 2519 pass / 13 skip / 0 fail at build time.

---

## v0.36.17 — Sampled-vector validation reconstructs through the embed path's own frontmatter

The sampled-vector validator reconstructed a row's embed input by re-parsing `content.doc` with `parseDocument()`, but `content.doc` is stored frontmatter-**stripped**, so that parse was a structural no-op. The embed path instead synthesizes `{title, description}` from the durable `documents` row. The two therefore split differently, the reconstructed fragment count came up one short, and nearly every row was condemned "unreconstructable" — measured 589/600 on the live vault, which is why a full `embed --force` never moved the counts.

Both paths now call one shared `buildEmbedFrontmatter` (`src/embed-input.ts`) so they cannot drift apart again; live `doctor` went from `4/16 DEGRADED` to `16/16 validated`. The `unreconstructable` counter is now segmented by reason (eight distinct causes instead of one opaque total) and `doctor` prints the measured top reason, replacing guidance that blamed a legacy tier which does not exist in this vault (0 of 164,310 rows lack an `embed_input_fp`).

Separately, `embed_geometry_taint` is no longer stamped by a run that wrote zero vectors: `finalizeCanary` now takes an explicit `wroteVectors` flag, so a no-work run against an unreachable embed endpoint still warns loudly and exits nonzero, but no longer marks the vault as possibly mixing two geometries.

---

## v0.36.16 — Read path -> PG: search/vsearch/query, per-prompt hook, MCP + openclaw plugin on Postgres; transient dual-read parity window; eval run r46 (recall/MRR vs SQLite gold within tolerance) + hook p95 <= 1800ms

PG read path slice 6 — the RERANK ARM, composed over RRF fusion under ONE decrementing deadline.

New `src/pg/search-reranked.ts` exports `pgSearchRerankedDetailed()`, which CALLS `pgSearchHybridDetailed()` and embeds its result unchanged rather than editing it — so slice 5's asserted invariant (`degraded === false <=> arms === "vec+fts" <=> armFailures.length === 0`) is preserved and re-asserted over the embedded object across all 8 arm combinations.

- **The reranker is injected** (`PgReranker`), exactly as the embedder already is. `src/pg/` takes no runtime dependency on `src/store.ts`, so the `CLAWMEM_RERANK_URL` / `CLAWMEM_RERANK_API_KEY` contract, the GPU→local fallback chain and the d0hz per-backend cache-key namespacing are inherited through injection and never re-read here.
- **One decrementing deadline, not a third per-arm timeout.** The two PG arms already run sequentially on one client (concurrent bounded transactions earn SQLSTATE 25P01), so the hybrid worst case is vec + fts. A third independent rerank timeout would make it vec + fts + rerank and put the bead's hook p95 ≤ 1800 ms clause out of reach by construction. Instead `deadlineMs` (default 1500) bounds the whole call: the rerank stage receives only `remaining`, and below `PG_RERANK_MIN_BUDGET_MS` (250) it is skipped rather than started. Measured `timings {hybridMs, rerankMs, totalMs}` are returned so the parity run reads the additive budget instead of inferring it.
- **A rerank problem never throws the search.** Both arms failing still throws (retrieval genuinely could not look); a rerank failure means retrieval already succeeded, so the fused order is served and the reason is stated. `rerank: PgRerankStatus` is an always-present discriminator — `applied` / `skipped-no-reranker` / `skipped-budget` / `skipped-no-text` / `degenerate` / `failed` — and every non-`applied` status asserts a byte-identical fused `filepath` order.
- **Blended with `blendRerank`, not `blendFusionAndRerank`.** Two correctness differences, not preferences: `blendRerank` maps over the candidates so partial rerank coverage can never drop a document, and it carries the degenerate-score floor plus the `onFallback` hook that this slice wires into the `degenerate` status.

Tests: 22 unit + 10 live-PG integration (32 pass / 0 fail / 181 expect() calls). Full suite 2478 pass / 0 fail / 13 pre-existing skips with the live PG tier executing. Instrument proven red-capable by three independent mutations on distinct assertion classes — propagating a rerank failure (4 fail), swapping the blender (7 fail), handing the reranker the undecremented deadline (3 fail) — each restored.

Not in this slice: caller migration (nothing imports the path yet), the trigram/typo arm, the dual-read parity window, and the r47 run. The rerank blend weight and both budget constants are policy rather than measurement until r47 prices them against a live cross-encoder.

---

## v0.36.15 — PG hybrid read path: RRF fusion of the vector and lexical arms

The two PostgreSQL read arms now compose. `pgSearchHybridDetailed()` runs the pgvector arm and the FTS arm against one client and fuses their results with Reciprocal Rank Fusion, reusing the same `reciprocalRankFusion` helper the sqlite hybrid path has always used rather than adding a second one. Fusion consumes RANKS, not scores: there is deliberately no cross-backend score normalization and no per-arm blend weight, because a cosine-derived score and a `ts_rank_cd` value are not on a shared scale and no comparability between them has been measured on this corpus -- inventing one would encode a relationship we have no evidence for. Degraded arms are the load-bearing part: every result carries a typed `arms` discriminator ('vec+fts' | 'vec-only' | 'fts-only' | 'none'), so a one-arm answer can never present itself as hybrid, a genuine 'nothing matched' stays distinguishable from 'we could not look', and both arms failing throws instead of returning an empty list. One defect the composition surfaced immediately: the arms must run SEQUENTIALLY, because a PostgreSQL connection holds one transaction at a time and running both arms' BEGIN/SET LOCAL/COMMIT blocks concurrently on one client earns SQLSTATE 25P01 -- so `timeoutMs` is a per-arm budget and a hybrid call's worst case is the sum of the two arms, not the max. Nothing calls the hybrid path yet; caller migration is a separate step.

---

## v0.36.14 — the FTS/lexical arm of the PG read path

pgSearchFtsDetailed / pgSearchFts add the lexical arm of the PG read path, matching the vector arm's conventions: typed degraded channel (empty-tsquery / budget-exhausted), withBoundedTx statement_timeout bound, collection filter in SQL, active+invalidated fenced, total order on (rank DESC, filepath ASC). Ranking is ts_rank_cd with PostgreSQL's default {0.1,0.2,0.4,1.0} weights, whose A:D ratio of 10:1 reproduces the sqlite arm's bm25(documents_fts, 10.0, 1.0) title:body weighting by construction. Query parsing is websearch_to_tsquery, the only constructor that cannot throw on arbitrary user input. Needs no embedding endpoint, so it is the foundation of the yoshiee-DOWN leg. 24 new unit + 14 new live-cluster integration cases; the weights choice is instrument-proven (inverting the array turns the ranking cases red). The body-term case doubles as a regression guard for migration 007 (vn4rz.46), which is what unblocked this arm. No production caller migrated; RRF fusion and the trigram/typo path are still owed.

---

## v0.36.13 — typed degraded channel for the PG vector read path (GAP 7)

pgSearchVecDetailed returns a typed degraded channel — no-stored-vectors / budget-exhausted-pre-embed / embed-unavailable / budget-exhausted-pre-sql — so a caller can finally tell 'we searched and nothing matched' from 'we could not look'. pgSearchVec becomes a thin back-compat wrapper over it (observable behavior unchanged); pgSearchVecDetailedInVault mirrors the vault convenience wrapper. No production caller migrated: the bead wants the typed channel to exist BEFORE any caller switches. 9 new unit cases + 5 new live-cluster integration cases; the 29 pre-existing unit and 10 pre-existing integration cases pass unmodified.

---

## v0.36.12 — PG FTS trigger functions resolve their tables in the deployment's own schema (migration 007)

FTS trigger functions now resolve their tables in the deployment's own schema.

Migration 005 pinned the three FTS trigger functions to the literal `public` schema —
both `SET search_path = pg_catalog, public` and a hard-qualified `public.content` in
each body — as CVE-2018-1058 belt-and-braces. The hardening was right; the pin was not.
In any non-`public` schema the weight-D body subquery read an unseeded `public.content`,
found no row, coalesced to `''`, and stored a **title-only tsvector with no error, no
exception and no zero-row refusal** — the same silent-absence failure class 005's own
header rails against. The integration suite runs each pass in a throwaway schema, so
its FTS tier had been measuring title matching and reporting it as full-text matching.

Migration `007_fts_functions_schema_portable.sql` redefines `documents_fts_refresh()`,
`origin_documents_fts_refresh()` and `content_fts_cascade()` with unqualified table
references and a `SET search_path` interpolated to the deployment's own schema, via a
new `:CLAWMEM_SCHEMA` migration parameter. The CVE-2018-1058 hardening is preserved —
search_path is still pinned, just to the schema the deployment actually uses.

`migrate.ts`'s parameter substitution was extracted as `substituteMigrationParams()`;
four integration suites that each carried a hand-copied duplicate of the `:EMBED_DIM`
substitution now call it instead of growing a second hand-copy.

Verified against the live cluster: `tests/integration/pg-write-path.test.ts` 37 pass /
0 fail (was 36/1), with the `/fox/` and `to_tsquery('english','jumping')` assertions
unchanged. The instrument was shown able to go RED — removing 007 reproduces the exact
title-only symptom (`'chronicl':2A 'marmalad':1A`, exit 1) and restoring returns exit 0.
Public-schema behaviour is unchanged: inside BEGIN/ROLLBACK on the live `public` schema,
re-firing the trigger on a research row still yields thousands-range positional body
terms. Sibling PG suites 33 pass / 13 skip / 0 fail; unit + smoke 2094 pass / 0 fail.

Known follow-up: `origin_documents_ensure_partition()` carries the same literal-`public`
qualification and is not yet exercised in a throwaway schema.

---

## v0.36.11 — Bounded, self-unwinding PG vector search + integration tier

Hardening for the Postgres vector read path (Campaign B slice 2). Closes four
gaps slice 1 reported against itself.

The SQL leg is now bounded and self-unwinding: `withBoundedTx` runs each search
inside an explicit transaction with `SET LOCAL statement_timeout` (default
1200 ms, caller-overridable via `PgSearchVecOptions.statementTimeoutMs`; 0 means
PostgreSQL's no-bound) and `SET LOCAL hnsw.iterative_scan`, replacing a session
`SET` with a `RESET` in a `finally` that could leak a GUC onto the next checkout
of a pooled connection. A timeout now surfaces as a typed
`PgVecSearchTimeoutError` carrying the bound and the scope, rather than a raw
driver throw or a silently truncated result.

The model-identity fence is now covered where it is WIRED, not only where it is
defined — removing the call site inside `pgSearchVec` turns both test tiers red.
And `search.ts` gains a real behavioural integration tier
(`tests/integration/pg-search-vec.test.ts`, 10 cases against the live cluster in
a throwaway schema): an inactive document is genuinely excluded — with a control
case proving it would otherwise rank first — the collection filter genuinely
narrows, the limit is honoured, ordering follows actual vector distance, an
unembedded collection returns empty, the fence names both models, the induced
timeout fires, and no session GUC survives the call.

Read-path only. No caller is migrated; `pgSearchVec` remains reachable solely
through the `pg search` CLI verb.

---

## v0.36.10 — Postgres vector read path

Postgres vector read path (Campaign B slice 1). Adds `src/pg/search.ts` — the
pgvector-backed similarity read behind the same retrieval shape the SQLite
substrate implements — plus a model-identity fence that refuses a query whose
embedding model does not match the model the target collection was indexed
under, so a silent cross-model recall degradation is impossible rather than
merely unlikely. Surfaces as a `pg search` verb on the `pg` CLI, with typed
errors in `src/pg/errors.ts`. Ships a 20-case unit tier
(`tests/unit/pg-search-vec.test.ts`) covering the fence, ordering, limit/offset
and the empty-collection and dimension-mismatch negatives.

Read-path only — no write-path or hook changes; the dual-read parity window and
the r46 retrieval-parity run remain open work.

---

## v0.36.9 — embed input budget derived from the model's advertised context

`truncateForEmbed` capped remote embed input at a hardcoded `CLAWMEM_EMBED_MAX_CHARS`
default of 6000 chars — a guess calibrated for EmbeddingGemma at roughly 3 chars/token,
applied regardless of which embed model was configured. With `CLAWMEM_NO_LOCAL_MODELS=true`
(the deployed configuration here) the token-aware refinement always throws and falls back
to that guess, so dense or code-heavy content at ~2 chars/token was still being sent at
~3000 tokens against a 2048-token context window.

The budget is now DERIVED: `POST /api/show` is probed once per (endpoint, model) for the
advertised `context_length`, memoized including the failure result, and converted with a
deliberately conservative `EMBED_CHARS_PER_TOKEN` so under-estimating chars can only ever
truncate more. A named `FALLBACK_EMBED_CONTEXT_TOKENS` (2048) applies when the probe is
unavailable, and `CLAWMEM_EMBED_MAX_CHARS` still pins the budget outright.

Truncation stays a single prefix slice — not chunking — so fragment counts and the vector
space are unchanged, and it happens before the outbound fetch so an oversized input costs
no wall-clock. Each truncation now logs `original -> bounded` chars with the model and
context, because a silent truncation is its own invisible-defect class.

NOT a fix for unbounded input reaching the wire: input was already capped at 6000 chars
before this change (v0.10.15, bd-5r0rd). What is fixed is that the cap was a
model-independent guess.

## v0.36.8 — PG reindex retires documents whose source file is gone

The PG reindex now deactivates documents whose source file is gone.

`reindex` walked the files that exist and upserted them, but nothing ever
retired a row whose source had been DELETED, so Postgres accumulated rows for
files that no longer existed and diverged from the filesystem in one direction
forever. Measured on the live vault: the `episodic-handoffs` collection held 123
active rows against 55 files on disk — all 68 extras were handoffs the repo had
deliberately pruned, still active and still ranking normally in recall.

`reindexCollection` now treats its in-scope walk as the authoritative file set
and sweeps the collection against it, soft-retiring absent rows via
`deactivateAbsentDocuments` (`active = false` plus a `deactivated_reason`). Rows
and vectors are retained, and a file that comes back is reactivated by the
existing upsert, so the operation is recoverable and idempotent.

The sweep refuses to run whenever "absent from the walk" would not mean "absent
from disk": on a `--limit` run (a partial walk), on an empty walk (indistinguishable
from a missing or unreadable collection root), and under the new `--no-sweep` flag.
`deactivateAbsentDocuments` independently refuses an empty keep-set at the
primitive, so no future caller can mass-retire a collection by accident. Every
refusal is reported rather than silently skipped, and the per-collection reindex
summary now carries a `N deactivated` field.

---

## v0.36.7 — PostgreSQL write path (ADR-0162), inert by config default

The PostgreSQL write path (ADR-0162) ships as a branch of record. It is INERT by
config default: nothing on a live code path imports it, and no shipped config
selects it.

This closes master-harness-vkmfi's item (1). Sixteen commits across seven CLOSED
beads (vn4rz.7, vn4rz.8, vn4rz.34, vn4rz.35, 0ynkd, a2t8r, e7d4z) had lived only
on `bd/vn4rz.7-pg-write-path`, unpushed. The fleet's live binary ran that code
purely because the checkout happened to be parked on the feature branch — live
behaviour no branch of record reproduced, that a fresh clone would not have, and
that any `git checkout main` silently un-deployed. That is exactly what happened
when an unrelated land moved the tree back to main. `main` and `live` now agree.

WHAT LANDS

  - `src/pg/` — the additive write path: client/pool, config, vault routing with
    a hard-coded private-root tripwire, migration runner, origin tier, the
    reindex-not-copy entry point, CLI, and a typed error surface.
  - `migrations/001`..`006` — core schema, HNSW vector index, content_type enum
    extension, RANGE-partitioned origin documents, FTS functions with a pinned
    `search_path`, and monthly RANGE-partitioned telemetry.
  - `src/indexer.ts` — unparseable frontmatter is now loud, counted and
    distinguishable instead of swallowed by a bare `catch {}`. This is the one
    genuinely live-affecting fix in the set, and the one that was silently
    un-deployed by the branch move; it reaches every index and reindex path.
  - `src/collections.ts` — an optional `vault?: "sfw" | "nsfw"` declaration,
    preserved across `collection add` so a private collection cannot be silently
    downgraded to the default vault by a config rewrite.
  - `pg` + `@types/pg` dependencies.

WHY IT IS INERT, MEASURED RATHER THAN ASSERTED

No non-`src/pg/` source file imports `src/pg/` — the write path has no caller on
any live entry point. The integration tier SKIPS (never fails) when
`CLAWMEM_PG_URL` is unset, so `bun test` on a machine with no cluster stays
green: 23 pass / 45 skip / 0 fail measured with the variable unset. Recall
continues to serve from `index.sqlite`. The reader-side flip is deliberately NOT
here; it belongs to the read-path cutover, which moves the readers in one change.

The two live-file changes are additive: the `vault?` field is optional, and the
indexer change replaces a silent swallow with a counted failure.

COVERAGE

54 unit tests across the four new/extended unit files (pg vault config, pg vault
routing, pg reindex scope, frontmatter parse failure) pass with 525 expect()
calls. The PG integration suites carry proven-red controls: every guard is
exercised in both directions, and the negative cases assert that NOTHING was
written rather than merely that a throw happened.

---

## v0.36.6 — concurrent createStore(): fix the cold DELETE->WAL transition race (Issue #13 follow-up)

Concurrent `createStore()` on a fresh database no longer fails with SQLITE_BUSY.

The Issue #13 fix put `PRAGMA busy_timeout` before `PRAGMA journal_mode = WAL`
so the WAL transition could wait instead of failing immediately. That ordering
is necessary but it is NOT sufficient, and the gap was live: `PRAGMA journal_mode
= WAL` returns SQLITE_BUSY *despite* a 15s busy_timeout, because SQLite does not
run the busy handler for that particular lock upgrade — a connection already
holding a shared lock that needs to escalate to exclusive is a potential
deadlock, so SQLite returns immediately rather than waiting.

Measured on the pre-fix tree: the regression test that asserts concurrent init
does NOT hit SQLITE_BUSY was itself losing that race, 8 of 48 isolated reps
(16.7%). Statement-level isolation attributed 100% of the failures to that one
PRAGMA. So the guard was telling the truth — this is a real defect on the path
every `clawmem hook` subprocess and every parallel before_reset fan-out takes,
not test flakiness.

`setWalJournalMode()` now wraps both call sites (`initializeDatabase()` and the
readonly branch of `createStore()`) with two cooperating halves, both load-bearing:

  - READ-FIRST — query `PRAGMA journal_mode` and skip the write entirely when the
    database is already in WAL. An already-WAL database needs no exclusive lock
    at all (0/30 reps fail), so in the steady state — every open after the first —
    the contending statement is never issued. Roughly three quarters of openers
    take this path.
  - BOUNDED JITTERED RETRY — on SQLITE_BUSY from the actual DELETE->WAL
    transition, back off (5ms doubling, capped at 200ms, jittered) and re-loop,
    re-checking the read-first condition each pass, until the caller's budget is
    spent, then rethrow. A non-BUSY error is never swallowed and never retried.

Read-first alone is not enough — two openers can both read `delete` and both
attempt the transition. Measured at 40 reps x 5 concurrent openers: unconditional
write 4/40 reps fail; read-first alone 3/40 still fail; read-first plus retry
0/40, with the retry firing on exactly the cases read-first could not absorb.

The regression test was also STRENGTHENED rather than merely satisfied: the
worker now takes a start-barrier epoch so the openers actually collide instead of
drifting apart on process-startup jitter, and the opener count is configurable
(`CLAWMEM_TEST_CONCURRENT_INIT_WORKERS`, default 5, previously hardcoded 3). The
source-text ordering gates moved with the statement into the helper and gained
two assertions they did not have: that no raw `PRAGMA journal_mode =` write can
bypass the helper, and that inside the helper the read precedes the write.

Verification: 30/30 isolated reps green with the fix; 9/15 RED against pristine
`store.ts` with the same strengthened test, so the check is non-vacuous. Unit
tier 1987 pass / 0 fail against a 1979 / 0 baseline (+8, the new helper unit
tests). Full suite 2186 pass / 0 fail. `tsc --noEmit` output byte-identical to
the baseline.

---

## v0.36.5 — clawmem passive recall: fix the hydrate path, not the cap (hxa17)

Passive recall was DOWN fleet-wide: both retrieval arms exceeded their latency caps at the median, so sessions ran with zero semantic recall injected. Root cause was not the ANN search, the embed round-trip, the rerank endpoint or the expansion model — it was `hydrateVecResults`, the step its own comment called "the cheap, local half ... pure primary-key SQLite lookups". It cost MORE than the sqlite-vec search it hydrates.

Two defects, both measured against the live vault (158,864 vectors / 19,639 documents):

- `collections.loadConfig()` did readFileSync + `YAML.parse` twice on every call with no cache, and `getContextForFile()` calls it twice per result row — from `searchFTS` as well as `hydrateVecResults`, so all six retrieval legs paid it. Up to ~360 calls per prompt re-parsing one small unchanged file. Now memoized on (path, mtimeMs, size), returning a fresh deep copy every call because callers read-modify-write the config; `saveConfig()` invalidates, and `CLAWMEM_DISABLE_CONFIG_CACHE=true` is the ops bypass. 60x `loadConfig` 253 ms -> 2.9 ms.

- `hydrateVecResults` filtered on the computed expression `cv.hash || '_' || cv.seq`, which no index can serve, so the planner fell back to `SCAN d USING INDEX idx_documents_effective_time` — a full scan of `documents`. It now filters on the indexed `cv.hash` using the distinct hashes implied by the requested list and drops non-requested fragments in JS. Plan becomes `SEARCH d USING INDEX idx_documents_hash`; the SQL goes 226 ms -> 22 ms on a 180-fragment input.

The final sort is also now TOTAL. Cosine distances tie exactly and often — one live query carried a 19-fragment group at distance 0.5426244139671326 against a limit of 20 — so with a distance-only comparator, which tied documents survived `.slice(limit)` was decided by SQL row order, which under the old plan tracked documents-table effective-time order and re-rolled on any write. Recall on a tie boundary was silently write-order dependent. Breaking exact ties on filepath makes row order unobservable and the result deterministic across query plans and across vault writes. This is a deliberate behavior change against the previous engine: tied documents now sort lexicographically rather than by effective time.

END TO END: median 8797 ms -> 3895 ms against an 8500 ms hook cap (builder), independently re-measured by the orchestrator at 7118 ms -> 2933 ms under host load 4.76, with every post-fix run faster than every pre-fix run. Attribution is separated and each half proven by break -> RED -> restore -> GREEN: the config memo accounts for ~2500 ms (flipping the bypass on returns the median to 6394 ms) and the predicate for the rest (reverting it restores both the SCAN plan and a 262 ms hydrate).

No latency cap was raised and no threshold moved — the caps are unchanged and the substrate was fixed to meet them. Suite 2177 pass / 0 fail (baseline 2173/0), including a new hermetic regression test for the tie-break that is proven able to fail.

---

## v0.36.4 — canonical embed-model identity: one physical model, one recorded name

One physical embedding model was being RECORDED under four different names, depending only on
which arm produced the vector. `content_vectors.model` is written from `EmbeddingResult.model`,
and the four producers disagreed: the in-process node-llama-cpp arm wrote the raw
`hf:ggml-org/embeddinggemma-300M-GGUF/embeddinggemma-300M-Q8_0.gguf` resolution URI, the remote
arm wrote whatever the endpoint echoed back, and when a reply omitted `model` it wrote the
endpoint URL. Every one of those is the same 768-dimension geometry, so the dimension guard
could never see the difference — which is why this class recurred three times through three
different doors.

The pin that was supposed to prevent it never could: `CLAWMEM_EMBED_MODEL` is wired to
`remoteEmbedModel`, not `embedModel`, so it only ever named the remote *request* and left the
local arm on its hardcoded default. The moment the configured endpoint hiccups, the transport
fallback embeds locally and mints a second identity for a model that has not changed.

- **Resolution and identity are now separate concerns.** `DEFAULT_EMBED_MODEL` remains a
  resolution handle for `resolveModel()`; the new `canonicalEmbedModelId()` is the single
  normalization point for what gets recorded.
- **An explicit alias table** maps known variant spellings of one physical model to one
  kebab-canonical id (ADR-0077 / ADR-0074): the hf: URI, `embeddinggemma`, and ollama's own
  `embeddinggemma:latest` tag all collapse to `embeddinggemma`. There is deliberately no fuzzy
  matching and no suffix stripping — an unknown model passes through lowercased and otherwise
  unchanged, so two genuinely different models can never be merged. Adding an entry is an
  explicit, reviewable assertion of physical equivalence.
- **Applied at all four producers**, so exactly one identity per model reaches the write fence
  and, for free, the read fence. An http(s) URL offered as an identity now throws
  `EmbedModelIdentityError`, making that door unrepresentable rather than merely unused.
- **Closed a fail-open inside the write fence.** `assertWriteEmbedModelConsistent` used to
  return early for an unnamed write model; an unnamed row pushed into a vault holding a named
  identity minted a second identity and made the read guard refuse every query. Unnamed writes
  are now permitted only into a vault that holds no vectors.

`embeddinggemma` is the canonical id on purpose: it is exactly what existing vaults already
store, so this upgrade needs no re-embed and no migration.

Proven against a copy of a real 6,939-vector vault: before this change the in-process arm's
768-dim vector was refused with `VecWriteModelMismatchError` (the fail-closed that wedged a
nightly re-embed for roughly four weeks); after it, the same vector is accepted and the vault
still holds exactly one identity. 2,173 tests pass.

---

## v0.36.3 — reranker health: logit-space margin, and prescriptions that match the evidence

Doctor called a *healthy* reranker "degenerate / not discriminating" and told the operator to
re-deploy the sidecar — one line below printing `max score 1.0e+0` and `coverage 8/8`. Two
independent defects, both in the instrument, neither in the reranker.

- **The margin was computed in the wrong space.** The endpoint returns sigmoid-squashed relevance
  in [0,1] and the sigmoid saturates. On the live `bge-reranker-v2-m3-q4_k_m`, golden pair 6
  separates by **4.06 logits** — an enormous, correct separation — yet both docs sit in the
  saturated tail, compressing it to **0.039** against a fixed additive threshold of 0.25. The old
  0.25 was calibrated on a model whose scores sat in the sigmoid's LINEAR region; it was never
  scale-invariant, and the model change merely exposed that. `RERANK_DISCRIM_MARGIN` is replaced by
  `RERANK_DISCRIM_LOGIT_MARGIN` (deliberate rename — the units changed, so a stale import must break
  loudly), with the margin taken in logit space via a clamped `toLogit`. `RerankHealthResult.minMargin`
  becomes `minLogitMargin` for the same reason.
- **Ordering is now the primary, scale-free assertion.** `rel > neg` was passing on every pair the
  whole time and no threshold choice can make that verdict wrong. Inversions are counted and reported.
- **The sigmoid inverse is clamped** at 1e-9. The endpoint routinely returns scores that round to
  1.0; an unclamped `logit(1)` is +Infinity, and `Infinity - Infinity` is NaN — a check that
  silently cannot fail. Scores outside [0,1] are treated as already-logit and pass through.
- **The zerank-2 / seq-cls-sidecar prescription is gated to the calibration-floor arm.** That
  collapse to ~0 is the score-head-less GGUF's signature, and the calibration arm is what detects
  it; it was previously emitted for ANY probe failure. Margin, ordering and coverage failures now
  get their own honest advice via `rerankFailureAdvice`, none of which prescribes a re-deploy.
- **`Sampled vectors: DEGRADED` no longer prescribes a re-embed.** A complete `clawmem embed --force`
  over all 153,274 fragments was run (rc=0, 0 failed, every vector rewritten) and the finding did not
  move — 4/16 validated + 20 unreconstructable before, 3/16 + 21 after, sampling noise over 24
  attempts. The cause is splitter/metadata reconstruction drift inside the sampler (`src/canary.ts`),
  not stale vectors, and the message now says so.

Threshold derivation (recorded in `src/health/rerank-health.ts`): the shipped 8-pair golden set
replayed through the production path against the live 8091 proxy, 3 runs — per-pair logit margins
1.17 / 9.98 / 5.11 / 11.80 / 11.56 / 7.66 / 4.06 / 7.06, 0/8 inverted, tightest pair stable within
~10%. A degenerate reranker yields exactly 0 and an inverted one a negative margin, so the gap the
guard must straddle is [0, 1.17]; **0.5** sits ~2.3x below the live minimum and near that gap's
geometric middle (≈1.65:1 odds separation).

Verified both directions: `tests/unit/rerank-health.test.ts` (40 tests, +19), watched go RED with
the clamp and ordering assertions neutered (4 fail) and with the prescription gate un-gated (3 fail),
GREEN again on restore. Live positive control: `clawmem rerank-health` against the real 8091 proxy —
`coverage 8/8, 0 inversions, max score 1.00, min logit margin 1.17 ≥ 0.5`. Live negative control: a
throwaway stub `/v1/rerank` returning constant ~1e-11 (RED, zerank-2 prescription emitted) and one
returning inverted ordering (RED, zerank-2 prescription correctly withheld).

## v0.36.2 — write-path embed-geometry preflight

The read path has refused to *serve* a query against a vault whose stored embedding geometry
disagrees with the active endpoint since W1 (`assertQueryEmbedModelConsistent`). The vector-WRITE
chokepoints had no counterpart: the only model preflight lived in `cmdEmbed`'s command layer, so
every other caller of `insertEmbedding` / `insertEmbeddingsBatch` — a daemon, the MCP server, a
repair script, a future writer — bypassed it entirely. That asymmetry is what the 2026-08-09
incident exploited: 2,899 vectors from a foreign `ggml-org` Q8_0 endpoint at the SAME 768
dimensions, invisible to the dimension guard and unstoppable by the read guard.

- `VecWriteModelMismatchError` (a `FatalVectorError`) naming the ENDPOINT plus the expected and
  actual model names — "which server did this" is always the first operator question.
- `assertWriteEmbedModelConsistent`, mirroring the read guard's shape and its `data_version`-keyed
  memo, called INSIDE both write transactions so the check and the INSERT are atomic: a refusal
  rolls the transaction back with nothing written.
- Intra-batch heterogeneity check: two models inside ONE batch is drift by definition, and is
  refused even on a fresh vault that has no stored geometry to compare against.
- No-ops where it must: a vault with no vectors yet (fresh, or just cleared by `embed --force`),
  and an endpoint that reports no model name at all (nothing to discriminate).

Verified by `tests/unit/embed-write-geometry-preflight.test.ts` (10 tests). Both mechanisms were
watched go RED independently before landing — neutering `assertWriteEmbedModelConsistent` fails 3
tests, neutering the intra-batch heterogeneity check fails 1 — and GREEN again on restore. The
guard's positive control is a full `clawmem embed --force` rebuild of a 153,274-vector vault
running every batch insert through it with zero refusals.

## v0.36.1 — CLI exit-code contract: aborts, partial embeds, doctor, and --fail-on-empty

CLI exit-code contract: no command may decline the work it was asked to do and still exit 0.

- `embed`: the four quiet abort branches at the embed-model-identity guard (endpoint
  unreachable on the force path, embedding dimension changed, vault contains mixed
  embedding models, embedding model changed at the same dimension) now set a non-zero
  exit code instead of a bare `return`. These returned ~190 lines before the
  "Embedded N documents (M fragments, K failed)" summary line, so a caller parsing that
  summary saw no line at all and sailed on.
- `embed`: a run that completes with a non-zero failed-fragment count now exits non-zero
  by default.
- `doctor`: the issue classes that incremented the issue counter without setting an exit
  code now fail closed, so `embed && doctor && echo OK` can no longer print OK over a
  vault that embedded nothing.
- `vsearch`/`query`: `--fail-on-empty` gives callers a distinct exit for zero results,
  so "no match" is distinguishable from "ran fine".

Verified by a table-driven exit-code contract suite (tests/unit/exit-code-contract.test.ts)
driven against a fake embed server (tests/helpers/fake-embed-server.ts) that can report a
chosen model/dimension and reject selected inputs on demand — every case was watched go RED
against the pre-fix code before the fix landed.

Scope note: an earlier scope extension on this bug claimed `doctor` always exits 0 and that
there is no read-path model guard. Both were audited and REFUTED before any code was
written — `doctor` already failed closed for 7 of 18 issue classes, and
`assertQueryEmbedModelConsistent` (src/store.ts) is a thorough read-path guard that rejects
heterogeneous vaults. No fix was built for either.

---

## v0.36.0 — the ranking pipeline and vault lifecycle become inspectable

Two read-only diagnostic MCP tools. Composite ranking and lifecycle state were
previously observable only from the outside: you saw the final ordering and the final
counts, and answering "why did this doc outrank that one" or "how do this collection's
rows distribute across origin, activity, and age" meant re-deriving scorer behaviour by
hand.

### memory_stats — lifecycle + ranking-metadata aggregates

Deterministic SQL aggregates per collection: counts by active state, origin×active
cross-tabs (`fs` / `api` / legacy-`NULL` rows from the v0.34.0 ownership model), pinned
counts, accrual (7d/30d) and created-at span, deactivation reasons, and
mean/median/min/max distributions over `access_count`, `confidence`, `quality_score`,
and effective-time age (`authored_at ?? modified_at` — the same axis recency ranking
decays on since v0.27.0). Counts and cross-tabs cover all rows; distributions cover
ACTIVE rows only, since ranking never sees inactive rows. Complements `index_stats`
(embedding coverage / content types); nothing is filtered — system collections
included. Fail-loud by contract: a stats tool that silently dropped a section would
report a smaller vault as if it were the whole truth.

### memory_rank — composite ranking explanation

Runs the real FTS + composite pipeline for a query and returns each result's
per-factor breakdown — weights applied (`default` | `query` profile, with the
recency-intent override behaving exactly as in production), recency and
blended-confidence inputs, quality/length/frequency/canonical multipliers, signed pin
delta, co-activation — plus raw-vs-composite rank shifts.

The details that matter:

- **The breakdown is captured inside the scorer, never recomputed.** The recorded
  factors reproduce `compositeScore` exactly, and `explain` changes no score and no
  ordering — the diagnostic cannot drift from the thing it explains.
- **Raw ordering is production's** — `search`'s non-recency regime including its
  pin → legacy-composite → path tie contract — not a re-sort of the composite-ordered
  array, which would let exact raw ties inherit composite order and make the
  diagnostic circular.
- **Output is the union of the composite top-N and the raw top-N.** A raw winner the
  composite ordering demoted below the cutoff stays visible (`demotedRawWinner`,
  `⚠ demoted raw winner` marker) with its true composite rank — the exact signature a
  ranking investigation looks for, and the one a composite-only view would hide.
- **The pin cap is reported truthfully.** On composite surfaces the pin boost is
  `min(1.0, score + 0.3)` — and quality (×1.3), frequency (×1.10), and canonical
  (×1.14) multipliers can push a pre-pin composite above 1.0, so the cap can CLAMP a
  pinned doc below its unpinned twin. `memory_rank` renders that as a negative `pinΔ`
  rather than hiding it. Known defect, queued behind a judged golden set; scoring
  behaviour is deliberately unchanged in this release.
- Ranks are keyed by filepath — docids are content-hash prefixes, so identical-content
  documents at different paths share a docid and would otherwise overwrite each
  other's rank.
- Both tools return structured errors carrying the available list on unknown
  `collection` or `vault` names. `memory_rank` joins the default-`_clawmem`-filtered
  tools (`includeInternal: true` reaches system memory); `memory_stats` filters
  nothing.
- `memory_rank` candidates are FTS-only — no vector or LLM stage; deterministic and
  cheap enough to run casually.
- No schema change, no migration, no reindex, no re-embed.

## v0.35.0 — secondary-vault surfacing is now opt-in

Multi-vault deployments: the `context-surfacing` hook used to merge results from a
configured secondary vault into every prompt's injected context, unconditionally. Anything
indexed into that vault could surface in any session — vault separation held for explicit
queries but not for the automatic feed, and there was no switch.

Automatic cross-vault surfacing is now a config gate, **default OFF**: out of the box the
hook reads only the general vault, and a configured secondary vault stays isolated unless
deliberately queried (a `vault`-parameter MCP call) or deliberately opted back in:

```yaml
# ~/.config/clawmem/config.yaml            # or env, which wins:
retrieval:                                 # CLAWMEM_SURFACE_SECONDARY_VAULTS=true
  surface_secondary_vaults: true
```

The details that matter:

- The automatic secondary lane is the configured named `skill` vault (the same one the
  recall mirror attributes usage to); the knob does not fan out across every named vault.
- The gate governs the automatic hook feed only. Explicit `vault` MCP calls, `list_vaults`,
  `vault_sync`, and Stop-hook usage attribution are unchanged.
- Opted in, behaviour is exactly the old one — including best-effort fail-open when the
  secondary vault is unavailable.
- One gate, one producer: every downstream secondary-vault path in the hook keys off the
  tag the gated block sets, so OFF starves them all — including the recall mirror, which
  then writes nothing into the secondary vault.
- Config is process-cached: restart long-lived processes (watcher, MCP server) after
  changing it; hooks are per-event processes and pick it up on their next run.
- If secondary-vault content *also* reaches the general vault as an ordinary indexed
  collection, that is a separate route this gate does not touch — remove the collection
  from the general config if full isolation is the goal.
- No schema migration, no reindex, no re-embed. Only the literal `true` (env) / boolean
  `true` (yaml) enables.

## v0.34.0 — origin-aware reconciliation: DB-born memories survive filesystem indexing

The filesystem absence reconciler treated every active row in a collection as
filesystem-owned: any stored path missing from disk was deactivated `absent` on every pass.
Rows created directly in the database — hook observations, `saveMemory` output, beads sync,
REST writes — have no backing file BY DESIGN, so sharing a collection with indexed files
destroyed them wholesale (measured in one production vault: 2,430 of 2,437 DB-born rows
inactive). Every document row now records its lifecycle owner, and reconciliation only ever
touches rows the indexer actually owns.

### The ownership model

A new `documents.origin` column: `fs` (created/maintained by the filesystem indexer;
reconciled against disk), `api` (DB-born; absence on disk means nothing), `NULL` (ambiguous
legacy row — exempt). Ownership is DECLARED by writers or ADOPTED on first touch, never
inferred: the indexer stamps `fs` on every path it takes — insert, update, reactivation, and
the unchanged short-circuit — while `saveMemory` and `insertDocument` default-stamp `api`.
There is deliberately no migration backfill: `content_hash` proves nothing about ownership
(mined imports write it through the same pipeline), so legacy rows heal only when a writer
touches them. On a pre-migration schema the reconciler enumerates nothing at all —
fail-closed, reported by an open-time warning — and any other enumeration error propagates
instead of widening the enumeration.

### Ownership boundaries, both directions

A path collision across origins is rejected visibly, never resolved by silent takeover.
`saveMemory` preflights the requested path before ANY write: an active filesystem-owned path
throws, and an inactive row at the path throws too — lifecycle decisions are not overwritten,
per the v0.31.0 rules. Its write phase is transactional, so a mid-flight indexer claim rolls
the whole write back rather than leaking orphaned content, and dedup only counts against
API-claimable candidates through an ownership-conditional atomic update, so a concurrent
claim is never overwritten. Symmetrically, the indexer skips (and warns about) a file
appearing at an API-owned path — active or inactive — instead of adopting it.

### `clawmem mine` is additive now

Mine imports run in a new `importMode`: rows are stamped `api` on every write path, and
absence reconciliation is skipped entirely — the staging snapshot is transient, so a later
mine into the same collection no longer deactivates earlier batches.

### Upgrading

The `origin` column is added automatically on first open; no action is required. Two
behaviour changes to know about: a row whose file was already deleted BEFORE upgrading is no
longer auto-deactivated (nothing proves the indexer owned it — retire it with `memory_forget`
or a lifecycle sweep if unwanted), and a `saveMemory` write to a path occupied by a
filesystem-owned or inactive document now fails loudly instead of silently overwriting.

## v0.33.0 — the causal writer returns, evidence-first

v0.32.0 rebuilt causal *reading* and noted that restoring causal *inference* was a separate,
future piece of work. This is that piece. A new causal witness writer runs inside the
`decision-extractor` Stop hook — off by default, shadow-first — and the causal graph it builds
is evidence-preserving end to end: documents are the nodes, and every edge carries the specific
fact pair that justified it.

### The causal witness writer

When enabled (`CLAWMEM_CAUSAL_WRITER=shadow|on`), each Stop-hook invocation considers this
session's new observation documents against a small temporal window of recent ones
(`CLAWMEM_CAUSAL_WINDOW`, default 5, effective-time ordered) and makes ONE strict single-shot
model call proposing causal pairs. Admission is unforgiving: every proposed pair must cite fact
ordinals that exist in the *persisted* documents (caller arrays are never trusted), must include
at least one endpoint from this invocation (history is never re-inferred), and self-pairs,
duplicates, out-of-range ordinals, and sub-threshold confidences are each rejected with their own
audit event. What survives is written append-only as **fact-pair witness sightings** — repeat
observations of the same causal claim accumulate instead of being dropped — and the edge weight
is derived (`MAX` of witness confidences) in the same transaction. Placeholder reasoning is
rejected, so every edge a reader sees can show *why* it exists.

Every invocation in shadow/on mode writes a durable run record (`causal_runs` /
`causal_run_events`) — including early exits, skipped phases, and invalid configuration — with
retention mirroring the judge audit (90 days / 10k runs; sightings survive pruning). Inspect it
with the new `clawmem causal-audit` CLI. Shadow mode runs the full pipeline and audits everything
while writing zero graph state: run it for a while and read the audit before arming `on`.

### Pre-cut edges: preflight, resolve, restore

Causal edges written by the pre-v0.30 writer carry old-format metadata. The reader synthesizes
witness evidence from the valid ones in memory for display (nothing is written on read); the
armed writer materializes that evidence durably the first time it touches such an edge; edges
whose metadata cannot yield a valid witness make the writer fail closed rather than guess. `clawmem migrate causal-witnesses --preflight` reports a
census and emits a binding manifest; `--resolve-unmaterializable keep-weight|retire-edge` acts
only on explicitly selected edges whose full row image still matches the manifest fingerprint;
retirement is archive-style and reversible (`--restore-edge`, fail-closed: a restore never
overwrites an occupied key). CLI audit rows are born terminal-pessimistic — a crash mid-operation
can leave an honest `cli_error`, never a stranded `in_progress` or a fabricated success.

### The Stop hook now runs to a deadline

`CLAWMEM_STOP_BUDGET_MS` (default 25000) is a whole-handler deadline captured at entry. Every
model-bearing phase — observation extraction, contradiction candidate retrieval *including its
embedding call*, the contradiction judge, dedup embeddings, and the causal step — checks
remaining budget before starting and is skipped (audited, loudly logged) rather than started
unbounded. Previously a slow inference server could push the hook past the host's timeout, losing
the entire extraction; now the hook degrades phase by phase and always reaches persistence.

### Security: document-id lookups are structurally validated

Found by this release's boundary tests: docid resolution used its input in a SQL `LIKE` pattern
without escaping, so the wildcards `_` and `%` matched **arbitrary documents** through every
docid surface — including the destructive REST `/documents/{docid}/forget`, where a single `_`
deactivated whichever document the pattern happened to match first. Docids are now validated
against `^[0-9a-fA-F]{6,64}$` (after `#` strip) before any query; wildcards, non-hex, and
undersized prefixes return not-found everywhere. Oversized docids no longer throw. If you expose
the REST API beyond localhost, upgrade for this alone.

### `find_causal_links` returns evidence, not just links

The tool (MCP + REST `/causal-links`) now returns directed **edge records**: invariant
source/target, traversal provenance (predecessor, depth, direction), and up to 3 fact-pair
witnesses per edge with reasoning, confidence, and sighting counts — projected in SQL, capped by
a byte ceiling (64 KiB) that drops whole edges from the tail rather than truncating mid-record.
Traversal is level-synchronous and returns the globally strongest 50 edges under a total order,
not the first 50 found. Depth > 1 remains per-edge evidence, not a verified chain.

### Migration

Automatic on first open, additive only: four new tables (`causal_runs`, `causal_run_events`,
`causal_witness_sightings`, `retired_causal_edges`) with their indexes. No data backfill, no
manual step. The writer defaults to `off`, so nothing changes in write behavior until you arm it
— and before setting `on`, run the preflight (above).

### Verification

Cross-model adversarial pass (codex / GPT-5.x), both gates in one pinned session: the design was
reviewed to zero remaining findings across seven turns (13→9→9→8→3→2→0), then the implementation
against that contract across seven more (13→5→4→6→3→1→0). Production-boundary tests drive the
real CLI subprocesses (conflict, whole-run lock, rejected finalization), the real MCP handlers,
and the real REST server (docid injection attempts, byte-ceiling overflow, destructive-route
validation). Full suite at clearance: 1977 tests, 0 failures.

### What didn't change

The v0.32.0 reader pipeline (shared causal retrieval, observation lane, one-hop traversal) is
untouched. `includeInternal` semantics are unchanged. With `CLAWMEM_CAUSAL_WRITER=off` (the
default) the Stop hook makes no causal model call and writes no causal rows — the only new
default-on behaviors are the budget deadline and the docid validation.

---

## v0.32.0 — causal answers reach their reasoning

Three defects found while reviewing the causal layer's foundations: the recommended causal
retrieval route could not reach the documents causal edges actually connect; the four causal
surfaces had drifted into four different pipelines; and the SPO knowledge graph wrote evidence it
never showed while silently dropping repeat sightings.

### One causal pipeline behind every causal surface

`memory_retrieve`'s causal mode, `intent_search`, `query_plan`'s graph clauses, and REST
`/retrieve`'s causal mode were four independent implementations of "intent-classified retrieval
plus graph expansion", each missing different stages — the documented claim that causal queries
route to `intent_search`'s pipeline was true of none of them. They now share one implementation
and differ only in declared stages and visibility policy, so parity holds by construction. REST's
causal route gains graph traversal (it was anchor-only RRF), and the REST classifier now
recognizes the same causal phrasings as MCP — "why were" and "because we" never routed causal
over REST before. `intent_search` keeps its documented unfiltered contract verbatim, and its
`enable_graph_traversal: false` now disables every graph stage, including the new one-hop step.

### WHY queries reach observation documents — and can walk a causal edge backward

The default-filtered routes excluded the `_clawmem` collection categorically, and every causal
edge endpoint lives there — so causal graph structure was reachable by nobody through the
recommended default route. Independently, neither traversal engine could follow a causal edge
backward (inbound edges were restricted to semantic/entity), so "why did B happen?" anchored at B
could never reach cause A.

WHY-classified queries on the filtered routes now anchor into `_clawmem` **observation documents
specifically** — never handoffs or deductions — and follow causal edges one bounded hop in both
directions (at most 3 per anchor, 10 total), with each hit labeled `cause` or `effect` relative
to its anchor. Candidate eligibility (active, non-invalidated, inside any effective-time window,
collection policy) is now enforced inside every anchor, traversal, and MPFP query — previously an
inactive or invalidated document could still consume beam slots and steer expansion even though it
was hidden from output. Entity co-occurrence expansion cannot honor row-level eligibility (its
aggregates carry no source-document provenance) and is therefore confined to direct
`intent_search`, its only shipped home, with the limitation documented.

### The knowledge graph shows its evidence

`entity_triples` recorded `source_doc_id` and `source_fact` on first sighting, but no query
surfaced either — and a repeat sighting of a known fact was dropped entirely, so corroboration
accumulated nowhere. A new `entity_triple_provenance` table now accumulates unique evidence
sources per fact, written in the same transaction as the fact itself. `kg_query` reports
`evidenceCount` plus up to 5 most-recent sources per fact (evidence with no source document
renders as `unattributed`). Provenance in `queryEntityTriples` is opt-in, so the prompt-hook path
pays nothing new.

**Migration** (automatic, on first open): one evidence row is backfilled per existing triple that
carries inline evidence. The backfill is idempotent and read-guarded — steady-state opens perform
no writes.

### Verification

Cross-model adversarial pass (codex / GPT-5.x): the remediation design was reviewed to zero
remaining findings across five turns before implementation, and the implementation reviewed to
zero remaining findings against it. Production-boundary tests drive the real MCP handlers and the
real REST server: backward one-hop retrieval, decision-typed observation endpoints, lane
exclusions for handoffs/deductions, breadth caps, the graph master switch, REST classifier parity,
evidence dedup/ordering/atomicity, and migration idempotence across reopen.

### What didn't change

The causal *writer* — batching, edge schema, per-edge witnesses — is untouched; restoring causal
inference itself is a separate, future piece of work. Direct `intent_search` remains unfiltered by
design; REST remains unfiltered in every mode; `includeInternal` semantics are unchanged;
`confidence` does not move on repeat sightings; hooks issue no new queries.

### Upgrading

No manual migration step — the provenance backfill runs on first open, idempotent and
read-guarded. The v0.31.0 mixed-version caution applies unchanged: when long-lived writers run
concurrently, restart daemons and reconnect open agent sessions together, so no old-code process
keeps writing after the vault has migrated. A stale writer inserts facts without evidence rows —
repaired by a later open's backfill — and keeps dropping repeat sightings outright, which is not
recoverable: the evidence row is simply never written.

---

## v0.31.0 — forget stays forgotten

Three defects on the indexing boundary, all of which destroyed or reversed memory silently. Each
was found by observing the database rather than by reading call sites, and each is fixed by making
the affected write refuse rather than by adding a confirmation step.

### `memory_forget` was undone by the next reindex

Forgetting a document that has a file behind it did not stick. The indexer reactivated **any**
inactive row it found at a path present on disk, without asking why that row was inactive — and
`active` is written by three unrelated owners: absence reconciliation, `memory_forget`, and
lifecycle archival. On a machine running `clawmem watch`, a forget therefore survived only until
the next `.md` change anywhere in that collection. Archived documents came back too, still carrying
`archived_at`, leaving them simultaneously active and archived.

Documents now record **why** they were deactivated (`deactivated_reason`), and only what was
deactivated for absence can be revived automatically. A forgotten or archived document stays that
way, and its file is skipped rather than re-inserted — re-inserting would have left the row
forgotten while making its content live again under a new id. The generic reactivation helper
enforces the same rule, so automatic profile regeneration during `clawmem update` no longer revives
a forgotten profile either. Restoring an archived document remains `lifecycle_restore`'s job.

**Migration** (automatic, on first open): existing archived rows are backfilled as `'archive'`, and
any row a previous version left in the inconsistent active-and-archived state is restored to
archived, with a count reported on stderr. Use `lifecycle_restore` to bring any of those back.
Legacy rows deactivated by forget before this release are indistinguishable from absence and remain
reactivatable once; from this release forward, forget is durable.

### `clawmem reindex --force` orphaned every database-created memory

`--force` began with a blanket `UPDATE documents SET active = 0` across the entire vault, then
rebuilt only the *configured* collections. Observations, handoffs, and deductions live in
`_clawmem` and have no file behind them, so nothing ever brought them back. The deactivation set no
`archived_at`, which meant `lifecycle_restore` could not see them either — they were invisible to
the only supported restore path.

`--force` now does what its name implies: it re-reads and rewrites every file, bypassing the
content-hash short-circuit that normally skips unchanged documents. It no longer deactivates
anything up front; documents still absent from disk are deactivated by the ordinary reconciliation
pass, one collection at a time, exactly as they are without the flag. Separately, `_clawmem` is now refused by the indexer outright — database-created
memory has no filesystem source and cannot be reconciled against one, by any caller.

### A failed enrichment blanked learned A-MEM notes

`constructMemoryNote` fails open to an empty note when the inference endpoint is unavailable, and
the note was then stored unconditionally. A transient outage during a routine reindex therefore
blanked `amem_keywords`, `amem_tags`, and `amem_context` on every document it touched. Writing an
empty note over a *never-enriched* row was quieter but no better: it made a failure
indistinguishable from completed enrichment, so backfill never retried that document.

An empty note is now never written, whatever the row holds — including a note whose entries are
only whitespace, which carries no information but would still have masked the row from backfill.
The store reports whether the note actually landed, and both callers honour that: the enrichment
log distinguishes a refused write from a completed one, and the consolidation backfill skips the
link pass and leaves the document eligible for a later retry. `NULL` is preserved as the retryable
"not enriched yet" state.

### Upgrading

No manual migration step. The migration runs on open, is idempotent, and performs its count and
repair in one transaction so concurrent opens cannot double-report. If it cannot run — a locked
database, for instance — it says so on stderr and is retried on the next open rather than failing
silently. If it reports repaired documents, those were archived rows a previous version had
incorrectly reactivated.

One operational requirement when long-lived writers run concurrently — the watcher,
`clawmem serve`, or an MCP server in an agent session that stays open across the upgrade:
restart them together (daemons restarted; open sessions reconnected via `/mcp` or closed), so no
old-code process keeps writing after the first new-code open has migrated the vault. An old-code
writer records no deactivation reason, and the new indexer deliberately treats reason-less
deactivation as legacy absence — a forget issued through a stale session can be reactivated by
the next re-index, which is this release's bug reintroduced by the stale process. A
single-session setup with no daemons needs nothing.

---

## v0.30.0 — ClawMem stops deleting rows

ClawMem's governing rule for agent-mediated memory mutation is that nothing an agent does should be unrecoverable. Every mutation surface honored that except one: `purgeArchivedDocuments` physically `DELETE`d rows. This release removes physical deletion from the package entirely rather than gating it, because a gate cannot work here — see below.

### Why removal rather than an administrator gate

The obvious fix is to keep purge and require administrator authority for it. That fix does not hold, and the reasoning is worth stating because it generalizes: **ClawMem's primary consumer is a coding agent with shell access.** Any credential expressible in-process or on the command line — an env var, a confirmation flag, an interactive prompt — is equally available to that agent, which can type an opt-in env var and a `--purge` flag as readily as a human can. A gate like that only relabels the operation; it does not remove it from agent authority. (No such flag or variable exists in this release — that design was built, reviewed, and rejected for this reason.) A longer confirmation boundary also satisfies neither "immutable prior revision" nor "supported restore": once the row is gone there is nothing left to restore.

So the capability is not offered. Reclaiming disk space is an out-of-band operator action on the SQLite file, explicitly outside ClawMem's mutation contract. A supported retention design — reversible quarantine with a protected window — is planned separately.

### What was removed (`src/store.ts`)

- **`purgeArchivedDocuments`** — ran `DELETE FROM documents WHERE active = 0 AND archived_at <= ?`. Reachable from three call sites, below.
- **`deleteInactiveDocuments`** — ran `DELETE FROM documents WHERE active = 0`: strictly broader, destroying every inactive row (archived *and* forgotten) with no age bound and no authorization. It had no callers but sat on the public `Store` interface.
- **the store-level `removeCollection`** — ran `DELETE FROM documents WHERE collection = ?`, an unauthorized hard delete of an entire collection. Also callerless; `clawmem collection remove` goes through `collections.ts` (YAML config only), which remains the reversible path.

No code path now issues a `DELETE` against `documents`.

### The three purge call sites, and the one that mattered most

- **`lifecycle_sweep` (MCP)** — a non-dry-run sweep archived, then deleted every archived row past `purge_after_days`. That set was **never previewed**: the dry-run branch reported `Would archive N document(s)` and said nothing about deletion, and the deleted population was different from the previewed candidates entirely. The preview was not weakly binding — it was silent.
- **`staleness-check` (SessionStart hook)** — the worst host of the three: unattended, no model and no operator in the loop, the purge count discarded, all of it inside a `catch {}` documented as "lifecycle errors never block the hook", so a failed delete was silent too. Auto-**archival** here is unchanged and remains reversible.
- **`clawmem lifecycle sweep` (CLI)** — archives only, and says so when it sees `purge_after_days` set.

### Count reporting was wrong (`src/store.ts`)

`archiveDocuments` and `restoreArchivedDocuments` returned SQLite's `changes`, which counts the `documents_fts` trigger writes as well — archiving 3 documents reported **16**. Every "archived N" / "restored N" ClawMem has printed was inflated. Both now count the affected documents explicitly inside the same transaction. The mutations were always correct; only the reported numbers were wrong. Found by writing the first behavioral test of this path.

### Behavior changes to expect

- `purge_after_days` is **inert**. It is still parsed so existing configs load, but only a positive finite value is accepted — a negative value previously produced a *future* cutoff that deleted every archived row, including ones archived moments earlier.
- `lifecycle_sweep` reports `archived N document(s). Nothing was deleted.` The tool description no longer advertises purge.
- Archive/restore counts are now accurate, and smaller than before.

Test coverage: `tests/unit/no-hard-delete.test.ts` — the invariant that no path destroys a row, the real SessionStart hook exercised end to end, and the count regression. There was previously **no test of the purge path at all**, which is part of why this survived.

---

## v0.29.0 — the contradiction judge: opt-in model override, judge-gated analysis, durable audit

v0.28.0 repaired the contradiction write path; this release faces the model behind it. A live contract probe at the production seam showed the prescribed stock expansion model cannot meet the judge contract at all — it returns an object where the contract requires an array, echoes the schema's enum text back as a value, and fabricates confident relations between unrelated facts, deterministically. The same weak model sat in a *fail-open* position at the merge-time gate, where a parseable answer bypassed the deterministic heuristic and a missing confidence defaulted to exactly the actionable threshold. This release routes every contradiction decision through an explicitly configured **judge**, disables the analysis when none is configured, fixes the fail-open surfaces, and makes every evaluation durably auditable.

### Judge-gated analysis — a behavior change (`src/judge.ts`, `src/hooks/decision-extractor.ts`)

- **No judge configured ⇒ contradiction analysis is DISABLED**, as an audited no-op with one loud line per run — never a silent attempt on the stock model. This honors opt-in strictly: the reshaped prompt (below) could have made the stock model start clearing admission, activating erosion for users who never chose it.
- **Migration note:** the evidence that "no verdict ever applied" holds for stock deployments. If you had pointed the *global* `CLAWMEM_LLM_URL`/`CLAWMEM_LLM_MODEL` at a larger or cloud model, real verdicts may have been applying — the judge no longer rides the global vars, so set `CLAWMEM_JUDGE_*` to keep that behavior. ClawMem deliberately never auto-adopts the global endpoint as a judge: the judge vars are also the data-egress consent (new decisions + retrieved snippets go to the judge you configure). `clawmem doctor` warns when it can detect this situation; [docs/guides/upgrading.md](docs/guides/upgrading.md) is the authoritative notice.
- **Three lanes**, one strict contract: any OpenAI-compatible endpoint (`CLAWMEM_JUDGE_URL` + `_MODEL` + `_API_KEY`), the Anthropic Messages API (`CLAWMEM_JUDGE_PROVIDER=anthropic`, default model `claude-haiku-4-5` — the recommended default), or a sandboxed headless `claude -p` on a Claude Code subscription (`claude-cli`: `--safe-mode`, no tools, no MCP, no session persistence, untrusted payload over stdin only, recursion-guarded). The judge never runs local inference and never auto-downloads a model. The Haiku recommendation is backed by a shipped, passing capability-evaluation artifact; `claude-sonnet-5` is an **unverified** upgrade candidate — its preserved CLI-lane artifact shows zero fabrication with contradiction recall 3/4 and long-input 0/2 (borderline label + spawn-budget timeouts), and no API-lane artifact exists yet.

### The merge-time gate had two fail-opens (`src/merge-guards.ts`, `src/consolidation.ts`)

- **The LLM layer bypassed the heuristic whenever its answer parsed**, and a missing `confidence` defaulted to `0.5` — the exact actionable threshold. With a fabricating model that could block valid merges or, under `supersede`, deactivate rows. The legacy object contract, permissive extraction, and confidence-defaulting are all removed: the gate now speaks the same strict relation-array contract as the hook judge, and a missing confidence is an invalid entry, never a default.
- **The deterministic heuristic scores a disjoint-number pair at exactly the default threshold** ("supports protocol version 1" vs "version 2" is actionable). Heuristic-only operation is therefore constrained to the non-deactivating `link` policy: **`supersede` requires a configured judge.** A configured-but-blocked `supersede` is loud — a runtime warning, a `merge_supersede_blocked` audit event per occurrence, and a `clawmem doctor` report that the policy is presently inactive. The effective policy is resolved once upstream and passed into the mutation helper as a parameter; mutation code no longer reads the policy env at all.
- Phase-2 `link` sets the old consolidated row's `invalidated_by` **backlink** — it never inserted a `contradicts` edge; three docs that claimed otherwise are corrected (Phase 3 deductive synthesis is the edge writer).

### Strict judge extraction (`src/judge.ts`)

- The shared LLM-JSON extractor repairs a truncated array by keeping the complete elements — fine for enrichment, **fail-open for a mutation consumer**: token truncation silently applied a partial verdict batch. The judge path uses its own extractor: fence- and prose-tolerant, but a truncated JSON value is a typed reject, never a repair. Provider-reported truncation (`stop_reason`/`finish_reason`) is rejected before extraction even runs.

### Prompt reshape + injection fencing (`src/judge.ts`)

- The old prompt's example row was **invalid JSON** (`"confidence": 0.0-1.0`, `"relation": "update|contradiction|same"`) — placeholder-echo bait for weak models, noise for strong ones. The reshaped prompt states the schema in prose, shows a *valid* example, and instructs that unrelated pairs — the common case — return exactly `[]`.
- Instructions and data are role-separated. Vault-derived content travels JSON-encoded inside per-request CSPRNG-nonce markers and is declared data-under-analysis, never instructions. Fencing is a mitigation with tests (collision, marker imitation, nested instructions), not a proof — the strict admission pipeline, thresholds, bounded erosion, and the audit below remain the backstops.
- Consumer-specific thresholds: the decision-erosion prompt states `0.7` (its mutation threshold); merge prompts state your resolved `CLAWMEM_CONTRADICTION_MIN_CONFIDENCE` — the prompt never overrides an operator setting.

### Durable audit: `judge_runs` / `judge_events` (`src/judge-audit.ts`, `src/store.ts`)

- Interactive hosts do not persist successful hook stderr, which made the previous release's shadow output unreachable exactly where calibration needed it. Every judge evaluation now writes durable rows: a run (consumer, lane, model, endpoint, prompt version, response hash, outcome, admission counts) plus per-verdict / per-reject / per-error events with scores, namespaced targets, and reason codes mirroring the real validator verdicts.
- **Mutation-authorizing evaluations commit audit and mutation in one transaction** — an audit failure rolls the mutation back (Phase-3 deductive checks commit a precondition audit first; non-mutating outcomes write standalone best-effort rows). That is a deliberate fail-closed trade: an unauditable erosion is this feature's original defect, and audit coupling intentionally expands the set of errors that fail the feature closed — same-store transactions keep that trade cheap, not free. A judge failure that falls back to the deterministic heuristic records BOTH runs, linked, so neither the failed lane's identity nor the actually-deciding classifier is ever lost. Caller cancellation (`aborted`) is terminal: audited, no heuristic, no mutation.
- **Calibration is now audit-based on every host** — including hosts that discard hook stderr. The previous guidance that shadow calibration was impossible under OpenClaw is reversed; query the audit rows instead.

### `clawmem doctor` (`src/clawmem.ts`, `bin/clawmem`)

- New judge check: a three-scenario **smoke test** against the configured judge — a designed contradiction must yield exactly one `(0,0,"contradiction")` verdict at ≥ 0.7, an unrelated control must come back exactly empty (any verdict there is fabrication), and the merge single-pair contract must be actionable. An installation check, never capability certification. Unconfigured ⇒ the capability-floor note, the migration warning (provenance-aware — the wrapper marks its own stock default URL so stock installs never false-positive), and the inactive-`supersede` report. Plus audit row counts.

Full suite 1,821/0 (92 new tests, including the truncation-repair regression, the audit-rollback fail-closed pin, the argv-content invariant for the subscription lane, pair-linkage retention, and a production-boundary integration suite driving the real Phase-2 gate with live judge lanes). The design went through a nine-turn cross-model adversarial DESIGN review (codex / GPT-5.x) to verbatim "Zero remaining findings." before implementation — thirty-three findings absorbed across the turns, including the merge-gate fail-open, the truncation-repair fail-open, and the accidental-activation hazard that forced the symmetric disable — and the implementation went through further adversarial CODE review rounds whose findings (among them: a failed-over heuristic could authorize `supersede`; a dirty response wrapping one valid verdict could decide) are all folded and regression-pinned.

---

## v0.28.0 — hook write-path contracts: extraction guards, honest counters

Two Stop-hook write paths — A-MEM causal inference and contradiction detection — reported success while persisting nothing. Instrumentation counted *attempts* against `INSERT OR IGNORE`, so a total write failure was indistinguishable from a healthy run. This release makes the reporting truthful, hardens the validation ahead of every mutation, and repairs the two contract defects that left contradiction detection unable to apply a classification at all. The terminal mutation that repair unblocks — invalidation — ships **shadowed behind an opt-in flag**, not armed.

### Counters report outcomes, not attempts (`src/amem.ts`, `src/store.ts`, `src/mcp.ts`, `src/server.ts`)

- **`inferCausalLinks` sums `.changes`** from each insert instead of incrementing per candidate, and warns when candidates clear every filter but no row lands (the signature of silent `INSERT OR IGNORE` suppression). The summary line now reports proposed / passed-filters / placeholder-rejected / range-rejected rather than a single fabricated success count.
- **Both graph builders** (`buildTemporalBackbone`, `buildSemanticGraph`) count inserted rows the same way — the two feed one response and previously reported in different units.
- **`build_graphs` reports standing totals** alongside the delta, on the MCP tool *and* the REST endpoint: `N new edge(s), M total`. An idempotent rebuild legitimately writes 0 new edges, which read as "the graph is empty" without the total. **Response-shape change** — see below.
- **Totals count the ACTIVE graph.** Only edges whose *both* endpoints are active are counted, matching the population the builders operate on; a raw count reported edges the live graph no longer contained. Shared via `store.countActiveRelations()` so the two surfaces cannot drift.

### Validation ahead of every mutation (`src/hooks/decision-extractor.ts`, `src/schema-placeholder.ts`)

- **`validateContradictionEntry`** is a pure, exported, typed-verdict validator applied to every classifier entry before any document is mutated: exact relation-enum membership, strict `typeof reasoning === "string"` (coercion was a fail-open on every JSON-valid non-string), finite `[0,1]` confidence, and *both* index bounds.
- **Array-level admission** (`admitContradictionEntries`, exported and pure). Only repeats identical across the fields that can drive a mutation (relation, confidence, reasoning) are collapsed; a pair the classifier answered more than one way — differing label, confidence, or reasoning — is dropped whole. Repeats compounded the confidence penalty on a single document and could cross the invalidation floor a single classification never reaches, and a first-wins collapse would have made the outcome depend on array order. Whether several *distinct* new facts may penalize one old document repeatedly is a separate open question, unchanged here.
- **The shared anti-parrot guard normalizes before matching.** Residue comparison folds NFKC, drops `Default_Ignorable_Code_Point` characters, lowercases, collapses whitespace runs, and strips outer punctuation — so a doubled space, a newline, fullwidth text, a trailing period, or an invisible zero-width character inside a word no longer walks past the guard. Internal punctuation is deliberately *not* normalized: doing so mapped plausible identifiers like `canonical_entity_name` onto blocklist entries. Marker detection folds NFKC, drops invisibles, removes every template marker, and asks whether any letter or digit remains — so arbitrary punctuation envelopes (`**{{x}}**`, `- {{x}}`, `|{{x}}|`, `【{{x}}】`, fullwidth `｛｛x｝｝`) and multi-line markers are all caught without enumerating wrapper characters. A value whose every letter and digit sits inside a marker is filtered as carrying no assertable content, whether it is echoed residue or a bare code fragment; content that merely *contains* a marker, like `"${HOME} is the user home directory"`, is untouched. **That applies to claim fields only.** Identifier fields — conversation-synthesis aliases and link targets, SPO subjects and objects — are names, not assertions, so no marker shape is rejected there on shape alone (`${HOME}` is a legitimate object of `uses`; `{{user.name}}` is a Handlebars path). Their residue is caught by consumer-scoped sets naming the exact skeleton that field's own prompt emits. Link targets were previously unguarded entirely despite their prompt carrying a copyable skeleton. Residue sets stay consumer-scoped — a memory *about* this defect is legitimate content, not residue.
- **The contradiction parse gate reports instead of returning silently**, emitting response shape, length, content hash and served model identity. Raw model text stays opt-in behind `CLAWMEM_DEBUG_LLM_RAW` — the prompt carries transcript-derived material, so logging it by default would be a content-exposure path.
- **`/no_think` is applied idempotently** — six prompts already carry the token inline for the local fallback and were being sent a doubled control token.

### Contradiction detection could never apply a classification (`src/hooks/decision-extractor.ts`)

Two independent defects sat between a valid classification and any effect on the vault. Both are model-independent, and both failed silently.

- **The document lookup was handed a URI where it expected a path.** `SearchResult.filepath` is a *virtual* path — `clawmem://<collection>/<path>`, assembled in the store's projection — while `findActiveDocument` matches the bare `documents.path` column. The hook passed the URI straight through, so no candidate could ever resolve to a row, and the miss exited through a bare `continue`. Every classification that survived the parse gate and every validation above it died there without mutating anything. The path is now resolved with `parseVirtualPath` before lookup, and a target that still fails to resolve increments a counter and warns rather than disappearing.
- **The parse gate rejected the deployed model's response shape.** The model wraps its array in an object (`{"result": [...]}`). `parseLinkGenerationFromLLM` in `amem.ts` has unwrapped that form since it was written; this path never did, so structurally valid responses were counted as malformed. Both forms are accepted now.

Taken together these are why contradiction detection had no observable effect on any vault regardless of what its logs reported. Precisely: the hook ran, called the model, and parsed a verdict — but no verdict could ever be *applied*, and no document was mutated, in any version shipping this implementation. Read it as newly-effective, not as newly-fixed.

### Invalidation ships shadowed — `CLAWMEM_CONTRADICTION_INVALIDATE`

Repairing the lookup made the soft-invalidation branch reachable for the first time, so it is gated rather than simply switched on. The two mutations behind a contradiction are not symmetrical:

- **Confidence erosion** (`-0.25`, floored at `0.2`) is a ranking signal — 25% of the default composite. A degraded document ranks lower and stays fully retrievable. **Live.**
- **Invalidation** sets `invalidated_at`, which is a hard predicate on the FTS join and both vector joins. An invalidated document leaves retrieval entirely, with no query-time signal that anything was suppressed. **Off unless `CLAWMEM_CONTRADICTION_INVALIDATE=true`.**

Unarmed, the hook logs `WOULD invalidate "<collection>/<path>"` per suppressed write plus per-session summaries, so precision can be adjudicated against real traffic before anything is removed.

**Shadow mode reports exactly what arming would remove — no more.** Candidates are selected by *pathname* (`decisions/`, `observations/`), but the armed writer only touches `content_type='observation'`: on the reference vault, roughly three times as many candidates as eligible rows. Eligibility is now asked once and gates the shadow log and the armed write identically, so calibration cannot be aimed at a population two thirds of which could never have been invalidated. Documents that reach the floor while ineligible are reported separately, and the armed write checks `.changes` rather than discarding its result — a swallowed outcome is how the original defect stayed invisible.

Exposure is vault-specific along five axes: the eligible population's confidence distribution (`(0.95, 1.0]` needs four classifications to reach the floor, `(0.70, 0.95]` three, `(0.45, 0.70]` two, `<= 0.45` one), content-type mix, the classifier model, corpus semantics, and classification opportunity (only the top 5 search results per session are ever classified, from a pool that changes when the vector leg falls back to FTS). The [contradiction invalidation guide](docs/guides/contradiction-invalidation.md) has the measurement queries, the adjudication procedure, and the restore statements.

**Eligibility is `content_type='observation'` only.** A superseded *decision* is eroded but never retired — decision records are outside the writer's reach by design. **Shadow output is not reachable under OpenClaw**, where the plugin surfaces hook stderr only on a non-zero exit and a successful shadow run exits zero; this flag should not be armed on that host, and calibrating under Claude Code is not an equivalent substitute because exposure is host-dependent. No shipped systemd unit runs this hook — `clawmem-watcher.service` is the indexer.

### Upgrade note — `build_graphs` response shape

Additive, but a contract change. Both surfaces gain `temporalTotal` / `semanticTotal`, and the MCP text line changes from `Temporal graph: N edges` to `Temporal graph: N new edge(s), M total`. Anything parsing that text should be updated. The REST endpoint continues to emit all four keys unconditionally (its pre-existing shape); the MCP tool continues to include only the graph types requested.

### Quality gates

Full suite 1,775/0. Cross-model adversarial passes (codex / GPT-5.6) throughout — seventeen turns, including successive fail-opens in the same validator, a duplicate-entry defect that compounded mutations on one document, and a round in which the newly-added regression tests were shown not to exercise the guard they were written for.

## v0.27.0 — authorship time: memories rank by when they were written

Fixes a confirmed recency-contamination defect: ClawMem had exactly one time axis per document (filing/update time), so a 2025 conversation mined today ranked — and filtered, and injected — as if written today. Worst under recency intent, where recency carries 70% of the composite weight. Documents now carry a second, nullable axis: `authored_at`, when the content was originally written.

### Authorship capture end-to-end (`src/normalize.ts`, `src/clawmem.ts`, `src/indexer.ts`, `src/store.ts`)

- **Mining extracts message timestamps** from all supported formats through strict per-format adapters — RFC3339-with-explicit-offset for Claude Code / codex / Claude.ai (timezone-less values are rejected, never host-interpreted; impossible dates are rejected, not normalized), epoch-seconds for ChatGPT / Slack with range guards. Each exchange chunk is stamped with the max timestamp *within that exchange only* — never a transcript-level fallback (privacy exports flatten multiple conversations into one stream, so a transcript max would cross conversation boundaries).
- **Synthesized facts inherit** their source conversation's authorship; the shared `saveMemory` API advances `authored_at` monotonically (a newer repeated assertion moves it forward; reprocessing older evidence never regresses it; NULL-safe).
- **Any vault file can declare `authored_at:` in frontmatter** — full timestamp or date-only `YYYY-MM-DD` (UTC midnight), quoted or unquoted. Frontmatter is authoritative: removing the line clears the stored date on the next content change.
- **Re-mining an existing vault dates documents without churn**: a body-identical re-index whose only change is `authored_at` takes a metadata-only "dated" transition — `modified_at` preserved, stored confidence untouched, no re-enrichment queued.
- **`clawmem mine <dir> -c <collection> --backfill-dates [--apply]`**: recoverable-only backfill for already-mined vaults. Dry-run report by default; the apply phase is transactional and re-asserts the validated content hash on every row, so a concurrent change can never receive a mismatched date; documents whose content no longer matches the source are skipped, never guessed.
- **Colliding transcript names no longer overwrite each other**: sources that sanitize to the same staging name (`a/b.jsonl` vs `a_b.jsonl`) previously clobbered each other silently; they now mine under distinct hash-suffixed identities, decided once per source and stable across re-runs (non-colliding sources keep their existing names — zero path churn).

### Effective time in ranking and retrieval (`src/memory.ts`, `src/mcp.ts`, callers)

- **Composite recency ages documents by `authored_at ?? modified_at`**, and the confidence signal's internal recency uses the same effective date (the access-pattern sentinel stays on filing time). Documents without authorship behave exactly as before.
- **Temporal filters and the temporal-proximity channel** ("what did we plan in March") select, order, and score by effective time on both the FTS and vector legs.
- **Recent-content windows** — postcompact recent decisions/antipatterns, session-bootstrap current focus, `clawmem reflect`, directory context, profile — apply their cutoffs and display their dates on effective time, so a freshly-mined historical decision no longer masquerades as this week's work. Operational clocks (the dedup window, lifecycle sweeps, staleness review, session log) intentionally keep filing/update time.
- **Result metadata**: compact search results now carry `authored_at` (null = unknown).

### Entity-edge IDF population fix (`src/entity.ts`)

Completes the v0.25.0 hub-bias fix: the enrichment/edge-creation path computed IDF with an active-only numerator over an all-documents denominator, letting archived history deflate specificity (below zero in the extreme) and suppress edges for entities that are specific among the live corpus — and could create edges toward archived documents. Both populations are now active-only and archived candidates are excluded, matching the neighbor path. Bug-first tests demonstrate the pre-fix failure.

### Quality gates

Full suite 1,681/0 (62 new tests, including direct caller-level pins for every recency window and a live CLI backfill lane). The authorship design was adversarially design-reviewed before any code (6 turns, 29 findings absorbed — including the two-axes consumer classification, the confidence-lane uniformity rule, and set-independent mine identity), then the implementation was reviewed to verbatim "Zero remaining findings — ship as is." in 3 turns (7 findings, among them a year-0000–0099 date-construction bug and a backfill validation race); the entity fix cleared in 1 turn. Cross-model adversarial passes (codex / GPT-5.6) throughout.

## v0.26.0 — offline eval harness (evidence-overlap replay) + short memory-query gate fix

Retrieval quality becomes measurable: a gold-labeled replay harness scores the real `query` pipeline against hand-labeled evidence, ending the era of ranking/extraction changes shipping un-measured. Plus a gate-ordering bug fix that was dropping short explicit memory questions.

### Offline eval harness (`src/eval/`, `clawmem eval run`)

An offline, CLI-only evaluation subsystem (pattern extracted from the HORMA paper's evidence-grounded reward, re-authored for ClawMem's deterministic on-device substrate):

- **Replays the real pipeline, never a mirror.** `clawmem eval run --gold <file.jsonl>` drives the actual registered `query` MCP tool handler over an in-memory transport — expansion, RRF fusion, rerank blending, composite scoring, and MMR diversity at their tool defaults — so the number measures the product, not a copy that drifts.
- **Doc-level evidence-overlap metrics**: Jaccard `|C∩E|/|C∪E|` between retrieved and gold document sets, plus precision@k, recall@k, hit@k, and MRR; per-tag slices; p95 latency. Artifacts: `run.json` (machine) + `report.md` (hand-audit companion).
- **Gold sets are strict, hand-labeled JSONL** (any path via `--gold`, so private labels can live outside the repo): unknown fields, malformed lines, and duplicate ids are hard errors; an example with any evidence ref that doesn't resolve to an active document is excluded from scoring — regardless of its replay mode — and fails the run's trust gate, so partial or stale gold can never inflate recall.
- **Trust gate, machine-visible**: enough scored examples (`--min-examples`, default 30), zero unresolved refs, and an explicit `--audited` attestation that a 10–20% hand-audit of the labels passed. A completed run with a failing gate exits `1` (artifacts still written) so automation can't mistake an untrusted number for a trusted one.
- **Identity integrity**: retrieved results map back to document ids by inverting the `collection/path` display path; zero or multiple matches (a collection name containing `/` colliding with a sibling) hard-fail the run instead of guessing or silently dropping — either would corrupt the metric.
- **State-safe**: the replay writes no retrieval, lifecycle, or telemetry state (`context_usage` / `recall_events` / `memory_relations` untouched, regression-pinned); normal inference caches may populate as in any live query. `--db <snapshot>` points the whole run at a `VACUUM INTO` copy for corpus-frozen A/B comparisons between checkouts.
- First build ships the `query` replay profile; `intent`/`context` replay, benchmark adapters, and provenance are follow-on phases. Guide: [docs/guides/eval-harness.md](docs/guides/eval-harness.md).

### Short memory-intent queries now reach retrieval (`src/hooks/context-surfacing.ts`, `src/retrieval-gate.ts`)

The retrieval gate's `FORCE_RETRIEVE_PATTERNS` (memory verbs, temporal refs, personal-data queries) carry the explicit contract "(checked before skip)" — but the context-surfacing hook returned on `prompt.length < 20` before the gate ever ran, so short explicit memory questions ("what did I say?", 15 chars) got an empty `<vault-context>` in violation of the gate's own contract. The force check is now consulted before the length early-return (new `hasForceRetrieveIntent` export, shared with `shouldSkipRetrieval` so there is one source of truth). Empty prompts, short non-memory prompts, slash commands, heartbeat suppression, duplicate dedupe, and the query-text privacy split (pre-retrieval skips never persist prompt text) are all unchanged.

### Quality gates

Full suite 1,619/0 (42 new tests). Each item independently reviewed by a cross-model adversarial pass (codex / GPT-5.6) to verbatim "Zero remaining findings — ship as is.": the eval harness in 3 turns, the gate-ordering fix in 1.

### What didn't change

No schema changes, no migrations, no re-embed. All runtime retrieval surfaces (hooks beyond the gate ordering, `query`, `intent_search`, `search`, `vsearch`, `memory_retrieve`, REST) score and rank exactly as in v0.25.0. No MCP tool was added — the eval harness is CLI-only.

---

## v0.25.0 — extraction retry-with-error-feedback + decision half-life + entity-neighbor hub-bias fix

Three independently reviewed items from the strategic queue (§13.1, §36.11, BL-001) — the first queue burndown since the ranking was locked. Three files, three pipelines, no shared invariants.

### §13.1 — retry-with-error-feedback on every LLM extraction path (`src/llm-retry.ts`)

ClawMem's extraction surfaces were single-shot: one `generate()` attempt, and any malformed/empty response failed open to `[]`/`null` with no signal to the model about what went wrong — invisible data loss on every transient formatting miss. All eight extraction call sites now ride `withRetryAndFeedback` (pattern re-authored from Volt's llm-map validation loop):

- **Stateless corrective retries** (default 3 attempts): each retry is a fresh `generate()` call with a reconstructed prompt — original prompt + the parse error + a 500-char excerpt of the previous response — never a conversation continuation.
- **Hard wall-clock deadline** shared across all attempts: no attempt starts past the deadline, and an in-flight `generate()` is raced against it — a backend that ignores the abort signal cannot hold the helper past the budget.
- **Fail-open on exhaustion** (null → the same `[]`/`null` callers already handled), now with a terminal `[llm-retry] <label>: exhausted…` warning naming the call site.
- Call sites: observer `extractObservations`/`extractSummary`, conversation-synthesis `extractFactsFromConversation`, A-MEM `constructMemoryNote`/`generateMemoryLinks`/`evolveMemories`/`inferCausalLinks`, entity `extractEntities`. Parse closures own whole-response STRUCTURAL validation (so a malformed payload triggers a corrective retry instead of a silent post-loop drop — including integer-validated causal-link indexes, closing a partial-write path); semantic/domain filtering stays outside the loop.
- Accounting change: a transient failure that recovers on retry no longer counts as an LLM failure in `mine --synthesize` stats; only terminal exhaustion does.

### §36.11 — decision ranking half-life: ∞ → 180 days (`src/memory.ts`)

`HALF_LIVES.decision = Infinity` pinned recency at 1.0 forever, so a silently-abandoned decision ("we'll use X" → quietly moved to Y, with no contradictory write to trigger supersession) kept winning ranking indefinitely. Decisions now decay on a 180-day half-life. **Ranking durability only:** `decision` keeps its attention-decay exemption, nothing is deleted or archived (lifecycle policy is separate), the access-frequency extension still stretches frequently-resurfaced decisions toward 3×, and `deductive`/`preference`/`hub`/`antipattern` stay infinite. An unaccessed 180-day-old decision drops to recency 0.5 — still fully searchable, just no longer permanently ahead of fresher material.

### BL-001 — `getEntityGraphNeighbors` hub-bias fix (`src/entity.ts`)

The entity-neighbor path ranked by raw co-occurrence count — reintroducing exactly the hub bias the edge-creation path's IDF suppression exists to prevent (one path suppressed hubs, the other reinforced them). Neighbor ranking now blends count with IDF specificity (`min(1, log1p(count)/5) × clamp(idf/3.0)`, sharing the edge path's 3.0 threshold via `ENTITY_IDF_SPECIFICITY_THRESHOLD`):

- **Score-before-limit:** every co-occurring candidate is scored, THEN the pool is capped at 30 — a specific neighbor at raw-count rank 31+ can now surface (the old SQL `ORDER BY count DESC LIMIT 30` excluded it before scoring).
- **Best-path-per-doc:** candidates are traversed in blended-score order, so a document reachable via both a hub and a specific entity keeps the specific path's score and `viaEntity`.
- **Active-only IDF + hydration:** IDF populations are active-documents-only (archived mentions can no longer distort specificity), archived-only candidates are dropped from the pool, and hydration excludes archived documents before its per-entity LIMIT. One grouped CTE query supplies counts and active doc-frequency together (no N+1).

### Quality gates

Full suite 1,577/0. Each item independently reviewed by a cross-model adversarial pass (codex / GPT-5.6) to verbatim "Zero remaining findings — ship as is.": §13.1 in 3 turns, §36.11 in 2, BL-001 in 3 (bug-first — the failing hub-bias test predates the fix).

---

## v0.24.0 — raw-BM25-primary ranking for `search` (judged keyword eval) + bypass A/B toolkit

v0.23.0 made the FTS relevance signal real and deliberately deferred any ranking-contract change to a judged eval. That eval ran: 43 judged keyword targets (23 discovery + 20 family-disjoint held-out) with objectively-labeled fairness shapes (14 raw-favorable "exact-old", 22 composite-favorable "fresh-among-many"), frozen floors and decision rules pre-registered before any comparison was computed. **Raw-BM25-primary beat the shipping composite decisively**: combined MRR 0.848 vs 0.415, hit@1 33 vs 6; held-out 0.875/16-at-#1 vs 0.335/zero-at-#1 (the composite missed the absolute floors outright); composite lost even on its OWN favorable shape (fresh-among-many 0.348 vs 0.801) — the recency/quality/co-activation multipliers bury keyword relevance rather than refine it. One paired regression (one position) in 43 cases; controls clean in both arms.

### Behavior changes

- **`search` ranks non-recency queries by the RAW BM25 transform** (`|bm25|/(1+|bm25|)`), mirroring the v0.22.0 vector-route pattern. Metadata — including pin — participates only inside groups of exactly-equal raw scores (deterministic tie order: pinned, then legacy composite, then path). `structuredContent` carries `scoreBasis: "fts-bm25"`. FTS-transform values and vector cosines remain independent, non-comparable channels.
- **`minScore` on `search`** now filters the raw score for non-recency queries and has NO default — omitted means no filter, an explicit `0` is honored. Recency-intent queries ("latest…", "recent…") keep the composite regime with the previous default-0 floor and report `scoreBasis: "composite"`.
- **Unchanged surfaces:** hooks/context-surfacing, `query`, `query_plan`, `intent_search`, `memory_retrieve`'s composite modes, the CLI `search` command, and the REST API keep their existing scoring. The change is scoped to the MCP `search` tool, exactly as evaluated.
- **Bypass ops escape hatch:** `CLAWMEM_DISABLE_FTS_BYPASS=true` forces the full expansion path at both strong-signal-bypass consumers (MCP `query` pipeline + CLI `query`) — built for the 49.3 A/B harness, kept as an operational kill switch.
- **`expandQueryCacheKey` exported** — the exact `llm_cache` key `expandQuery` reads/writes, so eval harnesses can delete/verify expansion cache rows without replicating private key construction.
- **Bypass characterization (49.3, frozen census):** on a frozen 127-query census (51 judged keyword cases + 76 firing-hunt probes) over the frozen production snapshot, the strong-signal bypass fired on THREE — 3/51 on the judged set, 0/76 among the probes — all lone-or-near-lone pools, all with the correct top document. Frozen-corpus characterization only: the probes were selected to hunt firings, so these rates say nothing about production firing prevalence (unmeasured), and the firing set is snapshot-relative — one probe term began firing on the live index hours later as new documents mentioned it. On this frozen snapshot/census the gap ≥ 0.15 condition fired rarely — sibling documents suppress the gap on this corpus. Eval tooling: `scripts/eval-keyword-acceptance.ts` (freeze/run, FTS-only) and `scripts/eval-bypass-ab.ts` (freeze/run, live-service A/B with a verified expansion-cache freeze and census integrity re-execution).
- **Bypass A/B verdict (49.3):** on the frozen census's complete fired population (3 natural cases; pre-registered zero-allowance gates; run gated on frozen service identity + an embed-geometry canary drift-check + rerank health), the bypass lost nothing — zero dropouts, zero hard regressions, bypass-arm MRR +0.038 higher — and saves ~56% wall time where it fires (1.9 s vs 4.3 s with a warm expansion cache). Verdict: `SAFE ON FROZEN CENSUS (n=3 fired; zero-allowance gates); population risk unvalidated` — thresholds 0.85/0.15 stand on this census; no tuning proposed.

---

## v0.23.0 — monotonic BM25 exposed score (the FTS relevance signal was a constant)

The v0.22.0 design gate discovered that `searchFTS`'s exposed score was computed as `1 / (1 + Math.max(0, bm25))` — but FTS5's `bm25()` is negative-is-better and ≤ 0 for every match (0/4,962 positive rows measured on a production vault), so **every FTS result carried the identical score 1.0**. SQL ordering was correct; everything downstream of the exposed score was not: composite ranking on FTS surfaces (`search`, REST keyword, CLI, `memory_retrieve` keyword and its semantic-mode FTS fallback, hook FTS lanes) was effectively metadata-only, the `query` pipeline's strong-signal bypass could never fire on multi-hit queries yet always fired on single-hit ones, hook injection systematically preferred FTS-sourced docs over vector-sourced ones (1.0 vs cosine), and every score-threshold gate was vacuous.

### Behavior changes

- **Exposed FTS score is now `|bm25|/(1+|bm25|)`** (`ftsScoreFromBm25`, exported): monotonic in match strength, bounded [0,1), per-row stable, clamps a hypothetical positive input to 0.
- **`search` keeps the composite regime** (a regime change is gated on the 49.2 judged keyword eval) — but its searchScore input is now real, so keyword relevance finally contributes ordering. Observed `score`/`compositeScore` values shift accordingly; `minScore` semantics are unchanged. Compact results report the composite; non-compact carry both `score` (raw transform) and `compositeScore`.
- **Strong-signal bypass is functional**: fires only on a strong (≥ 0.85 ⇔ |bm25| ≥ 5.67), clearly separated (gap ≥ 0.15) top hit; a lone weak match no longer triggers it. One shared helper (`hasStrongFtsSignal`) now backs both the MCP `query` pipeline and the CLI `query` command (previously a drifted duplicate).
- **`memory_forget` targeting is stricter and safer**: the confidence gate (`score ≥ 0.7`, or a ≥ 0.2 gap when 2+ candidates exist) is live — previously every FTS candidate scored 1.0 and was auto-selected, including a lone garbage match. Weak matches now return the candidate list for disambiguation. Non-destructive pin/snooze behavior is unchanged.
- **`query_plan`'s graph clause now carries RRF-fused scores into graph traversal** (parity with the causal and `intent_search` paths, via a shared `attachRrfScores` helper) — traversal seed mass was previously anchored on raw single-channel scores.
- **Consolidation dup-gate and curator BM25 probe are live**: the `score ≥ 0.7` duplicate filter and the `> 0.3` retrieval probe actually discriminate now. A near-empty vault may honestly report a degraded BM25 probe where it previously passed vacuously.
- **Scale honesty**: FTS-transform scores and vector cosines are independent monotonic signals, not a calibrated common scale. Mixed-channel merge points (REST hybrid max-merge, hook dedup) are no longer degenerate, but cross-channel calibration remains future, eval-gated work.

Follow-on work: BACKLOG 49.2 (judged keyword eval → `search` regime recommendation; reports bypass firings) and 49.3 (query-pipeline A/B before any bypass-threshold tuning).

---

## v0.22.0 — raw-similarity-primary ranking for the direct vector routes

v0.21.0 removed the system-internal junk from the direct tools' results; the direct-pipeline eval it mandated then showed the composite scoring layer itself was the remaining defect on those routes: on a judged set against the live vault, pure raw cosine ranked 16/19 targets #1 (MRR 0.912) while the shipping composite ranked 1/19 (MRR 0.307), filtered 14/19 correct answers below the old `minScore` floor, and got WORSE with deeper candidate pools. Attribution was measured per stage: length normalization caused the floor kills; the pin +0.3 additive made one pinned, heavily-accessed hub document top-1 for nearly every query including nonsense controls; re-mixing the weights could not help because every multiplier is larger than the 0.03–0.10 raw margins that separate right answers from wrong ones in the compressed-high band of modern embedding models.

### Behavior change: raw ordering on the evidenced vector routes

- **`vsearch` and `memory_retrieve` semantic/discovery modes** rank non-recency queries by RAW vector cosine. Document metadata — including pin — participates only inside groups of exactly-equal raw scores (deterministic tie order: pinned, then legacy composite, then path). `structuredContent` carries `scoreBasis: "vector-cosine"`; raw cosine is embedding-model-specific and not comparable to composite values.
- **`minScore` on `vsearch`** now filters the raw score for non-recency queries and has NO default — omitted means no filter, an explicit `0` is honored (nullish handling). Recency-intent queries keep the composite regime with its 0.3 default floor and report `scoreBasis: "composite"`.
- **Recency-intent queries are unchanged everywhere** (RECENCY_WEIGHTS composite, newest-first behavior, contentType priority sort), selected through one centralized regime function. The semantic/discovery FTS *fallback* (vector leg unavailable) also keeps composite — its scores are not cosine.
- **Unchanged routes:** `search` (BM25), `query`, `query_plan`, `intent_search`, hooks/context-surfacing, and `memory_retrieve` keyword/hybrid/causal/complex. `find_similar` was already raw-ranked and is untouched (docs now say so). A BM25 ranking eval is backlogged separately — its exposed score is currently non-monotonic (`Math.max(0, bm25)` flattens FTS5's negative-is-better scores), a pre-existing issue this release documents but does not change.
- **Pin re-documented:** pin = lifecycle retention + prioritization among relevance-equivalent results. On composite surfaces it keeps the +0.3 boost; on the raw routes it breaks exact ties only. "Persistent surfacing" — a pinned document floating above more relevant ones on every query — was the measured hub defect, not a feature.
- **`retrieval.mcp_direct_tuned_weights` is superseded and has no effect.** Its own gate evidence (the direct-pipeline eval) measured tuned weights at 1/19 hit@1. The key is still parsed; setting it logs a once-per-process warning.

### Verification

`bun test` → 1504 pass / 0 fail (new: constructed-tie units — pin wins inside an exact-score tie group and never crosses a boundary; regime selection; no-default-floor + explicit-zero `minScore` handling; route-level raw-ordering regressions including the incident fixture, which now proves the inversion cannot recur even with `includeInternal: true`). A frozen, deterministic acceptance gate (`scripts/eval-acceptance.ts`: vault snapshot + frozen `asOf` clock + per-case frozen query vectors through the guarded precomputed-vector path) passed all predeclared criteria: pin-invariance rank identity on non-recency cases; exact match to the frozen composite baseline on recency cases; no control-query hub dominance and no pinned top-1; discovery set 23/23 in-pool, hit@1 18/23, MRR 0.870; held-out family-disjoint set hit@1 17/20, hit@5 19/20, MRR 0.879 against floors of 12/20, 17/20, and 0.75 declared before the set was authored. Design and implementation adversarially reviewed cross-model to explicit clearance (5-turn DESIGN gate, 14 findings folded).

## v0.21.0 — vsearch trust hardening: internal-collection exclusion, geometry canary, embed survivability

A live incident exposed a stacked failure: an embedding server silently producing non-discriminating vectors for the vault's dominant register (a last-token model whose GGUF conversion lost its EOS-append flag), amplified by composite scoring floating system-internal docs over true matches — while every existing health check passed. The server-side cause is an operator fix; this release closes the client-side amplification and the detection gaps, and hardens the embed run that the remediation itself crashed.

### Behavior change: `_clawmem` excluded from MCP retrieval by default

`search`, `vsearch`, `query`, `query_plan`, `memory_retrieve`, and `find_similar` no longer return the system-internal `_clawmem` collection (observations/deductions/handoffs) unless asked: pass `includeInternal: true`, or name `_clawmem` in an explicit `collection` filter. `find_similar` auto-includes internal neighbors when the reference document is itself internal. `intent_search` / `find_causal_links` / `kg_query` / `session_log` / `timeline` are unfiltered by design — system memory is their substrate. Exclusion happens at the store layer (SQL predicate for BM25; escalating MATCH depth for vectors) and inside graph traversal (excluded nodes are pruned before beam selection and score normalization), so internal docs neither appear NOR consume candidate/beam budget.

Vector-side contract: under exclusion the scan escalates depth until `limit` allowed documents hydrate, capped at 4,096 fragments. Cap-limited under-fills carry an explicit `degraded: true` + `degradedReason` (`excluded-dominant` when distinct excluded docs account for the shortfall, `cap-truncation` when fragment dedup drives it); multi-leg routes aggregate `any(leg)` with per-leg reasons in `structuredContent.degradedLegs`. Plain small-vault exhaustion returns a normal short list with no marker.

### Embedding-geometry canary (preflight + doctor)

- `clawmem embed` now runs a pair-separation probe battery BEFORE any destructive step — a broken-geometry server aborts the run before `--force` clears anything (override: `--force-geometry`). The battery uses the production embed templates and includes terminus + truncation controls that catch unanchored last-token readouts; self-similarity alone cannot (stored-vs-fresh stayed 0.999 through the entire incident).
- Baselines are stored per (probe-version, model, dimension) profile in a new `embed_canary` table as **first-healthy calibrations** — healthy runs never roll the reference; `clawmem embed --force --recalibrate-canary` is the explicit replacement operation (intrinsic sanity floors govern its gate, since the old baseline is exactly what it replaces). Margins alert relative to the calibrated baseline (< 50%) with an absolute backstop, and drift (stored-vs-fresh probe cos < 0.98) flags a changed serving stack behind an unchanged model name. Mixed dimensions/models across one battery (a flapping endpoint) are a hard failure, and a `--force` clear never proceeds on an UNVALIDATED endpoint. Mid-run drift, an unverifiable run end, or a no-preflight override persists a durable `embed_geometry_taint` flag (lease-fenced) that keeps `doctor` nonzero until a verified full rebuild clears it.
- `clawmem doctor` gains the canary (section 10) and a sampled persisted-vs-fresh check on real index rows (section 11): fragments are reconstructed through the production parse/split/format pipeline and compared to their stored vectors. New vectors persist an `embed_input_fp` (SHA-256 of the exact embed input) enabling full validation; pre-0.21.0 rows validate structurally with title provenance flagged unavailable until their next re-embed. Definitive failures (fingerprint mismatch = stale input; fingerprint match + low cosine = corruption) exit nonzero immediately — sampling coverage can never mask them.

### Embed-run survivability

The incident's remediation run died on a transient `SQLITE_BUSY`: the failure-marker write itself crashed a `--force` rebuild at doc 344/4,995 with the index already cleared. Now: the embed connection runs a 10s busy timeout (set on the ACTIVE connection, covering `update --embed`'s cached store; kept short so synchronous waits cannot starve the 30s lease heartbeat), retries are asynchronous and bounded with a lease-loss abort between attempts, `markEmbedStart/Synced/Failed` are lease-fenced in-transaction, a marker that still fails logs-and-continues instead of killing the run, and `--force` skips the post-clear stale-embedding cleanup (a no-op that could only add a die-after-clear window).

### Also

- `latest` now routes to recency intent (`RECENCY_PATTERNS`) — "latest decisions" was scoring under non-recency weights.
- Config knob `retrieval.mcp_direct_tuned_weights` (default **false**; env `CLAWMEM_MCP_DIRECT_TUNED_WEIGHTS`): opt-in to score the MCP direct tools' non-recency queries with the retrieval-tuned `query`-tool weights. The default flip is gated on a direct-pipeline eval — the existing n=199 evidence covered only the hybrid `query` pipeline.
- Read-only template A/B evaluator (`scripts/eval-query-template.ts`): ranks known-target queries under query-template / doc-template / raw formatting against the live index through the same model+dimension guards as production, writing nothing. Measured post-incident: a doc-templated query ranked the true target #1 where the query template ranked it #383 — a query-side-only template change needs no re-embed.
- Production vector search now runs an explicit pre-MATCH dimension check via a shared query-vector compatibility guard (previously model-consistency only).
- Docs: the zembed-1 launch line ships with `--pooling last --override-kv tokenizer.ggml.add_eos_token=bool:true` (the missing flags seeded the incident); troubleshooting's claim that a re-embed is "not required" after a pooling fix is corrected (it IS required — same-dimension geometries are incompatible); the missing-EOS-anchor signature, shared-suffix diagnostic confound, compressed-high similarity bands, and watcher/`tee` operational notes are documented.

### Verification

`bun test` → 1492 pass / 0 fail (45 new regressions: escalation fill / cap-exhaustion markers / dedup-collapse / mixed-cause truthfulness / small-vault no-marker; traversal beam parity; shared-guard model+dimension; canary healthy/collapsed/drift/unavailable/mixed-endpoint; fail-closed preflight gate matrix; first-healthy baseline calibration; sampled-validation tiers incl. definitive-failure non-maskability, canonical-alias dedup, and hard attempt caps; busy-retry semantics; lease-fenced markers; `latest` routing; route-level MCP tests over an in-memory transport for all six retrieval tools incl. the incident composite-ranking fixture). Design adversarially reviewed to explicit clearance in a 7-turn cross-model DESIGN gate (34 findings folded); implementation review findings (fail-open canary gate, unbounded sampling, canonical-identity blindness, rolling baselines, taint persistence, and route coverage) folded before ship.

## v0.20.2 — Beads sync hardening: argument-safe exec, telemetry-off spawns

`runBd` assembled a shell string and ran it through `execSync`, leaving argument interpolation to the shell, and bd v1.1.0 upstream turned on anonymous usage metrics by default with a remote reporting endpoint and a spawned flush sender — so every bd invocation ClawMem makes during a sync would have phoned home on upgraded installs.

- **`execFileSync` replaces the shell string** (`src/beads.ts`): arguments pass as an array with no shell interpolation; same timeout, cwd, and error handling.
- **Telemetry is disabled for ClawMem-spawned bd calls only.** The spawn env forces `BD_DISABLE_METRICS=1` and `BD_DISABLE_EVENT_FLUSH=1`. Older bd releases ignore the unknown variables (verified on v0.58.0); a user's own interactive bd keeps whatever metrics preference they chose — automated sync calls would only have skewed it.

### Verification

`bun test` → 1447 pass / 0 fail. Empirical matrix on both ends of the supported bd range: v0.58.0 and v1.1.0 return identical rows with and without the env pair. The exec seam was flagged in an independent cross-model adversarial review (codex / GPT-5.5).

### What didn't change

The parse schema, sync semantics, dep-type bridging, and document shape are untouched. v0.20.2 is byte-identical in behavior to v0.20.1 except for the exec mechanism and the spawned-call env.

## v0.20.1 — Beads sync against bd v1.1.0: full-backlog list, dead field dropped, claim leases surfaced

An upstream delta survey of beads v1.0.5 → v1.1.0 (`gastownhall/beads`, formerly `steveyegge/beads`) found three drift points in the sync:

- **The 50-issue silent truncation is gone.** `queryBeadsList` inherited `bd list`'s default cap, so backlogs past 50 issues silently synced a prefix. The query now passes `--limit 0` (unlimited) — verified live against bd v0.58.0 and v1.1.0, so the fix does not raise the version floor.
- **`quality_score` dropped from the parse** (`src/beads.ts` interface, normalizer, and formatter). Upstream removed the field at v0.62.0; it was `omitempty` even before, so real `bd list --json` output stopped carrying it long ago. This is bd's per-issue field — ClawMem's own indexing-time quality scoring is a different mechanism and is untouched.
- **Claim leases surfaced.** bd v1.1.0 issues can carry `lease_expires_at` / `heartbeat_at`; the sync now parses both and renders a `**Claim Lease**: expires …` line when present, so agent-claimed work is visible in indexed memory. Absent on older bd → the line is skipped.

### Verification

`bun test` → 1447 pass / 0 fail. No ClawMem consumer references the dropped field (`store.ts` / `mcp.ts` / CLI checked). `--limit 0` and field behavior exercised against live databases on bd v0.58.0 and v1.1.0.

### What didn't change

Dependency-type bridging is untouched — the new upstream dep types (`tracks`, `until`, `authored-by`, `assigned-to`, `approved-by`, `attests`) fall to the existing `semantic` default exactly as unmapped types always have. Watcher behavior, `.beads/` discovery, and document format are unchanged apart from the two field-level items above.

## v0.20.0 — Vector-query daemon: a hard cap on the cold synchronous MATCH

v0.16.0 and v0.17.0 bounded the `context-surfacing` hook's vector leg with wall-clock deadlines and kept the sqlite-vec payload warm with a watcher prewarm, but those are probability reductions: a synchronous `bun:sqlite` MATCH exposes no interrupt, so once a cold scan on a large vault is in flight it blocks the hook's event loop past the 8-15s budget and the in-thread `Promise.race` timer cannot fire. v0.17.0 tracked the true hard cap — moving the scan off the hook's event loop — as deferred. This release ships it.

- **Vector-query daemon, hosted by the watcher (opt-in, a pure optimization layer).** `clawmem watch` now runs a per-vault unix-domain socket daemon. The `context-surfacing` hook sends only the query string; the daemon runs Step 1 — the embed plus the blocking sqlite-vec MATCH — in its own process and returns the raw `{hash_seq, distance}` matches, which the hook hydrates locally (Step 2). With the blocking scan off the hook's event loop, the hook's real `setTimeout` finally fires: a cold scan that would have blocked the turn now times out fast and falls back to FTS with bounded latency. `searchVec` is split into `searchVecMatch` (Step 1) and `hydrateVecResults` (Step 2); the in-process `searchVec` composes them, so its contract is unchanged, and both hook vector legs — primary and deep-escalation — are bounded, not just the first.
- **Strict graceful degradation — never a dependency.** When the watcher isn't running the socket is absent and the hook uses the in-process path exactly as before. When the daemon is busy or misbehaving the hook drops to FTS rather than re-running the scan in-process (which would reintroduce the block). A read-path model mismatch still surfaces as `VecReadModelMismatchError` (warned once) across the socket, preserving the v0.18.0 contract.
- **Single-flight, deadline-on-receipt, and a private socket.** At most one scan runs per vault; a request arriving mid-scan gets an immediate `busy` (→ FTS) rather than queuing, and a request whose deadline already elapsed is dropped without scanning — so cold-scan pileups cannot starve the watcher. The socket lives under `$XDG_RUNTIME_DIR/clawmem/` (0700 dir, 0600 socket), is keyed per vault DB path, refuses to clobber a live daemon from another watcher, and is unlinked on shutdown. `CLAWMEM_VEC_TIMING=1` logs per-leg outcome and elapsed for attribution.

### Verification

`bun test` → 1447 pass / 0 fail — the project's release gate. New bug-first tests in `tests/unit/vector-daemon.test.ts` (16, deterministic under `--rerun-each 3`) cover the socket protocol (serve, malformed, oversized, teardown), single-flight and deadline-on-receipt, the per-vault socket derivation, and the client's full fail-open matrix (absent → in-process, busy/error → FTS, model-mismatch → typed rethrow); the Step-1 scan is dependency-injected so they run without an embedding server. A bare `tsc --noEmit` remains a non-gate for the reasons noted under v0.18.0; the new `src/vector-daemon.ts` and the split `src/store.ts` add no new type errors over that baseline. Reviewed by an independent cross-model adversarial pass (codex / GPT-5.5-high): a fresh DESIGN gate on the spec at build time, then code review to zero remaining findings.

### What didn't change

Retrieval quality, scoring, ranking, and the vault format are untouched — the daemon returns the same Step-1 matches the in-process path would, hydrated by the same Step-2 query. A deployment that does not run `clawmem watch` gets byte-identical behavior to v0.19.0. The daemon hosts the general vault only; skill-vault vector queries stay in-process (a far smaller surface, not the ~2 GB risk).

## v0.19.0 — Priority-based transcript formatting for session extraction

The `decision-extractor` and session-summary Stop hooks prepared their LLM input by walking the last N messages and truncating each to a per-role character cap until a flat budget ran out. Under that scheme a long run of mid-conversation tool output could exhaust the budget before the final assistant message (the actual outcome) was reached, and the original user request — the single most important anchor for extraction — carried the same weight as any other message. Extraction quality degraded on exactly the long, tool-heavy sessions where good observations matter most.

- **Priority-based transcript assembly.** `prepareTranscript` now classifies each message before budgeting: P0 the first user message (the original request), P1 the last real assistant message (the final response, skipping trailing tool calls), P2 tool activity, P3 the remaining conversation, P4 system messages. The critical P0/P1 pair is always included (at a doubled per-role cap); tool activity and then conversation fill the remaining budget and are *truncated to fit* rather than dropped wholesale; the result is reassembled in chronological order so the LLM still sees a coherent sequence. Tool detection keys off the generic `[tool_use` / `[tool_result` markers, so a transcript that ends on a tool call correctly keeps the preceding assistant text as the final response instead of mislabeling the tool call as the outcome.

### Verification

`bun test` → 1431 pass / 0 fail — the project's release gate. New bug-first tests in `tests/unit/observer.test.ts` cover `classifyMessages` (P0–P4 assignment, plus the end-on-tool and all-tool edge cases where no P1 exists) and `prepareTranscript` (P0/P1 always present, chronological order preserved, tight-budget prioritization, and tool messages truncated-to-fit rather than dropped). A bare `tsc --noEmit` remains a non-gate for the reasons noted under v0.18.0; the changed `src/observer.ts` adds no new type errors over that baseline. Reviewed by an independent cross-model adversarial pass (codex / GPT-5.5-high) to zero remaining findings.

### What didn't change

Retrieval quality, scoring, the vault format, and every public API are untouched. The formatter keeps the same `TranscriptMessage[] → string` contract; only the selection and ordering of what survives truncation changed. A session short enough to fit the budget is formatted with the same content as before, now in guaranteed-chronological order.

## v0.18.0 — Read-path embedding-model guard, extraction parrot-hardening, remote LLM/rerank auth

Three independent hardenings gathered from a QMD-upstream survey. The first is a behavior change on the query path (a new fatal that replaces silently-wrong results) and drives the minor bump; the other two are additive.

- **Read-path embedding-model consistency guard (contract change).** A vault embedded with one model and then queried after the active embedding endpoint switched to a *different model at the same dimension* silently matched the new query vector against the old stored vectors — cosine-meaningless results that `VecDimensionMismatchError` cannot catch (the dimension is unchanged). `searchVec` now compares the endpoint-returned model against the vault's stored model(s) after the query embed and throws `VecReadModelMismatchError` unless the vault holds exactly one model equal to the active one — a heterogeneous vault (more than one stored model) is rejected too, since the extra model's vectors still pollute the space. The comparison uses the endpoint's own reported model, not the caller's model alias, and is cached per connection keyed on SQLite's `data_version` so a cross-process `clawmem embed --force` invalidates a stale verdict. Explicit query paths (MCP tools, the REST server, the CLI) surface the error; the fail-open hooks (`context-surfacing`, the Stop-hook `decision-extractor`) warn once per process and degrade to BM25 rather than dropping the turn. Remedy: `clawmem embed --force`.
- **Extraction prompts hardened against parroting.** The conversation-synthesis and deductive-synthesis prompts carried copyable few-shot examples with concrete, real-looking content; a weak local extraction model run out of distribution echoed them verbatim instead of extracting. Both examples are replaced with structure-only `{{...}}` skeletons, and a shared residue guard — extracted from the observer path into `src/schema-placeholder.ts` and now imported by all three extraction paths — rejects any output that echoes a schema placeholder or template marker. A new `placeholderRejects` counter surfaces echoed drafts in the deductive-synthesis stats. The guard deliberately does not blocklist the removed example text (plausible real facts like an OAuth decision would false-positive); it keys off the skeleton markers instead.
- **Remote LLM + reranker authentication.** `generateRemote` (the remote LLM path) and the remote reranker path sent no `Authorization` header, so neither could point at an authenticated cloud endpoint. New independent env vars `CLAWMEM_LLM_API_KEY` and `CLAWMEM_RERANK_API_KEY` add a `Bearer` header when set, mirroring the existing `CLAWMEM_EMBED_API_KEY`. The three keys are independent (the services may sit behind different hosts). Additive and backward-compatible — no header is sent when a key is unset.

### Verification

`bun test` → 1228 unit + 131 integration + 35 hooks = 1394 pass / 0 fail — the project's release gate. (A bare `tsc --noEmit` is not a gate here: the root tsconfig pulls in a vendored example app whose deps aren't installed, and the tree carries pre-existing type-loose test idioms; the changed W1/W2/W3 source adds no new type errors over that baseline.) New and expanded bug-first tests: `tests/unit/embed-dimension-safety.test.ts` (read-path model mismatch, endpoint-model-vs-caller-arg discrimination, heterogeneous-vault rejection, cross-connection `data_version` invalidation, and the fatal-rethrow helper), `tests/unit/schema-placeholder.test.ts` (residue detection with an explicit false-positive boundary), `tests/unit/conversation-synthesis.test.ts` and `tests/integration/deductive-guardrails.integration.test.ts` (skeleton echoes rejected, residue filtered), and `tests/unit/llm-remote-config.test.ts` + `tests/unit/rerank-health.test.ts` (auth headers present when configured, absent when not, keys independent). Reviewed across all three workstreams by an independent cross-model adversarial pass (codex / GPT-5.5-high) to zero remaining findings.

### What didn't change

Retrieval quality, scoring, and the vault format are untouched. The read-path guard fires only on an actual model divergence — a correctly-embedded vault behaves exactly as in v0.17.0. When no auth keys are set, the LLM and reranker requests are byte-identical to before.

## v0.17.0 — Harden the `context-surfacing` hook budget + cancellable embeds (follow-up to v0.16.0)

v0.16.0 fixed the dominant `context-surfacing` hook-timeout causes (the unbounded synchronous vector leg and the init-backfill write lock). This release closes the residual write-contention and embed-cancellation gaps on the same hook path, and keeps the warm-cache guarantee alive on long-running hosts.

- **Best-effort hook writes fail fast under contention.** The hook's own writes (the dedup UPSERT, `context_usage`, recall events, co-activations) are all best-effort, but the dedup UPSERT ran early and unguarded — a contended `SQLITE_BUSY` there aborted the whole hook before it could return context. It is now fail-open, and the `context-surfacing` hook process caps its own `busy_timeout` (1500ms) so a contended best-effort write fails fast instead of stalling the budget. The cap is scoped to that process only (the Stop hooks keep the 5000ms default), and the skill-vault opens on the hook path inherit the same cap.
- **Cancellable embeds.** `embed()` now honors an `AbortSignal` end to end: the underlying fetch is cancellable, the 429 retry backoff aborts mid-sleep instead of sleeping through every retry, and an aborted embed is classified as cancellation — not a transport failure — so it no longer trips the 60s remote-down cooldown. `searchVec`/`getEmbedding` derive the signal from their wall-clock deadline, and a deadline also suppresses the unbounded local-model fallback so a hook embed cannot start a model load past its budget. The indexing batch-embed path is unchanged.
- **Periodic vector prewarm.** The watcher's one-shot prewarm warms the OS page cache once; on a long-running host under memory pressure the kernel can evict the vector payload between hook calls, letting a cold synchronous scan creep back onto the hook path. The watcher now re-runs the embed-independent prewarm on an interval — `CLAWMEM_PREWARM_INTERVAL_MS`, default 10 minutes, `0` disables, values below a 60s floor are clamped up — to keep the payload resident. This is a probability reduction, not a hard cap: a true bound on the uninterruptible synchronous scan needs process isolation and is tracked as deferred.
- **Two test-methodology fixes (source proven correct, not adjusted).** A pre-existing topic-boost fail-open test conflated the focus-topic variable with sequential recall-feedback state and read the real skill vault; it now uses two identically-seeded stores plus hermetic vault isolation, and the zero-match fail-open contract is proven byte-identical. A pre-existing watcher heavy-lane test set a `0..23` quiet-window believing it meant "any hour," but the window is end-exclusive, so the test failed during the 23:00 local hour; it now omits the window (always-open) and a hermetic unit guard pins the end-exclusive boundary.

### Verification

`bun test` → 1390 pass / 0 fail. New and expanded bug-first tests: `tests/unit/hook-timeout-fix.test.ts` (dedup fail-open under a held write lock, the named-vault `busy_timeout` cap, periodic prewarm firing + clean teardown, and the interval resolver's strict parse + floor) and `tests/unit/llm-fallback.test.ts` (embed `AbortSignal` across the fetch, the 429 backoff, the cooldown classification, and the local-fallback suppression). Each was guard-verified — it fails on the pre-fix source and passes after. Reviewed by an independent cross-model adversarial pass (GPT-5.5 high) to zero remaining findings.

### What didn't change

Retrieval quality, scoring, and the vault format are untouched. The `busy_timeout` cap is scoped to the `context-surfacing` hook process, so the Stop hooks and every other command keep the operational default. On any host that does not run the watcher, behavior is exactly as in v0.16.0 (the periodic prewarm lives only in the watcher).

## v0.16.0 — Fix: `context-surfacing` UserPromptSubmit hook intermittently times out

The `context-surfacing` hook could intermittently exceed its UserPromptSubmit budget ("hook timed out — output discarded"), especially on the first prompt after a fresh boot and across concurrent sessions. The dominant cause was **not** inference or host memory: the vector leg ran a *synchronous* `sqlite-vec` scan that the `Promise.race(vectorTimeout)` guard could not bound (a synchronous call blocks the event loop, so the timer never fires), and every writable hook open ran an unconditional backfill `UPDATE` that could wait out `busy_timeout` under writer contention.

- **Bounded vector search on the hook path.** `searchVec` now takes a wall-clock deadline and self-aborts before the blocking `MATCH` if the budget elapsed during the async embed. Both the balanced and deep-escalation vector legs race the embed against the remaining budget and clear their timers, so a pending timer no longer keeps the hook process alive after results are in hand.
- **No write lock on a healthy init.** The `last_accessed_at` backfill is read-guarded (skipped when nothing needs it) and `initializeDatabase`'s `busy_timeout` is capped to the caller's value, so a writable hook open no longer waits out the init `busy_timeout` under contention.
- **Watcher-side vector prewarm.** A single embed-independent prewarm (a zero-vector `MATCH`) warms the sqlite-vec payload into the OS page cache on watcher startup so the first post-boot hook call isn't cold. It runs only in the watcher process (never per-session), reports success only when a scan actually ran, and never blocks startup.

Cross-model reviewed (GPT-5.5, five rounds to zero findings). New tests: `tests/unit/hook-timeout-fix.test.ts`.

## v0.15.1 — Fix: macOS bootstrap fails to load the sqlite-vec extension (Issue #20)

On macOS, `clawmem bootstrap` (and `clawmem doctor`) failed at the database step with `This build of sqlite3 does not support dynamic extension loading`. Apple's built-in SQLite — which Bun uses by default — is compiled without extension-loading support, so the `sqlite-vec` vector extension cannot load. The prior macOS handling probed only the Apple-Silicon Homebrew path and swallowed the failure silently, so a fresh macOS install with no `brew install sqlite` (and Intel Macs, whose Homebrew prefix differs) hit the bare extension-loading error with no guidance. Yoloshii/ClawMem#20.

What changed:

- **Broader extension-capable SQLite detection** (`src/store.ts`): `setCustomSQLite()` now probes the Apple-Silicon (`/opt/homebrew`) *and* Intel (`/usr/local`) Homebrew prefixes, falling back to `brew --prefix sqlite` for non-standard prefixes (only when the standard paths are absent, so the common case pays no subprocess cost). Every candidate is existence-checked before use — `setCustomSQLite()` with an invalid path hard-crashes Bun (oven-sh/bun#18811), so the existence guard is load-bearing, not cosmetic.
- **Actionable error instead of the cryptic one** (`src/store.ts`): both `sqlite-vec` load sites now route through a helper that, on macOS, rewrites the "does not support dynamic extension loading" failure into guidance to run `brew install sqlite` (naming the detected SQLite path, or noting none was found). `clawmem bootstrap` and `clawmem doctor` surface this message directly instead of the bare extension error.
- **Troubleshooting entry** (`docs/troubleshooting.md` → "Bun runtime"): documents the symptom, the `brew install sqlite` fix, and the auto-detection behavior.

### Verification

`bun test tests/unit/` → 1183 pass / 0 fail. A new bug-first test (`tests/unit/store.macos-sqlite.test.ts`, 5 cases) asserts the error mapping: macOS + no Homebrew SQLite → `brew install sqlite` guidance; macOS + a detected-but-failing SQLite → `brew reinstall` + the path; non-macOS and unrelated errors pass through untouched. It fails on the pre-fix source (no mapping existed) and passes after.

### What didn't change

- No change to retrieval, scoring, the vault format, or any non-macOS code path — on Linux/Windows the macOS detection block is skipped entirely and `sqlite-vec` loads exactly as before. This is a macOS-only install fix.

## v0.15.0 — Agent-instruction refactor (AGENTS.md as lean SSOT) + antipattern durability fix

The agent-facing instruction surface was three overlapping copies — `CLAUDE.md` and `AGENTS.md` were byte-identical 72 KB / 800-line twins (2.2× over Codex's 32 KiB `AGENTS.md` cap, which truncates silently), and `SKILL.md` was an 830-line third copy. All three duplicated each other and the existing `docs/` tree. This release aligns to the convention — `AGENTS.md` is the lean root SSOT, `CLAUDE.md` imports it, `SKILL.md` is on-demand operational guidance, and the deep reference lives in `docs/`. It also fixes a latent scoring bug found during review: `antipattern` memories were decaying despite being documented and intended as durable.

What changed:

- **`AGENTS.md` is now a lean root SSOT** (72,637 → ~17.7 KB, under the 32 KiB cap). Keeps the agent-facing essentials — inference-at-a-glance, install, the 90/10 retrieval model + Tier-2 hook table, the 3-rule escalation gate, Tier-3 tool routing + MCP tool table, query-optimization levers, composite-scoring summary, indexing rules, lifecycle, anti-patterns, integrations — and points into `docs/` for everything deep, with a reference index at the foot.
- **`CLAUDE.md` is now an `@AGENTS.md` import** (72,637 → 379 bytes), ending the byte-identical twin and its dual-maintenance drift. Claude Code reads `CLAUDE.md` natively, so the import bridges to the single SSOT.
- **`SKILL.md` trimmed to an on-demand operational reference** (830 → ~267 lines, `version` 2.0.0): escalation gate, tool routing, the 4 query-optimization levers, pipeline behavior, composite scoring, lifecycle, gotchas — with repo-relative pointers. Setup / inference / config / internals deliberately live in `AGENTS.md` + `docs/`.
- **New `docs/guides/inference-services.md`** consolidates the inference / model / server-setup content that was triplicated across `AGENTS.md`, the README "GPU Services" wall, and `cloud-embedding.md`, with a stack-decision matrix (QMD-native vs SOTA z-stack vs cloud embedding) up front.
- **New `docs/reference/configuration.md`** — a complete environment-variable reference (every `CLAWMEM_*` var except the internal, process-set `CLAWMEM_STDIO_MODE`).
- **README**: the "GPU Services" setup wall collapsed to a ~20-line decision callout linking the new guide (81.5 → 71.5 KB); the "Agent Instructions" file-roles table updated; `docs/guides/systemd-services.md` gained the scheduled `clawmem-rerank-health` unit (previously documented only in the old AGENTS.md).
- **`package.json` `files[]` now includes `docs/`** so the relative `docs/` pointers in the shipped `AGENTS.md` / `CLAUDE.md` / `SKILL.md` resolve for npm consumers, not just git clones.
- **Fix — `antipattern` memories are now durable** (`src/memory.ts`): `antipattern` was in `DECAY_EXEMPT_TYPES` and mapped to a `semantic` relation, but was **omitted from `HALF_LIVES` and `TYPE_BASELINES`**, so it fell through to the 60-day half-life / 0.5 baseline defaults — i.e. it decayed despite being documented as ∞ half-life / 0.75 baseline. Added `antipattern: Infinity` to `HALF_LIVES` and `antipattern: 0.75` to `TYPE_BASELINES` (matching the documented values). Accumulated negative patterns now persist as intended and rank with a durable baseline.

### Verification

`bun test tests/unit/` → 1178 pass / 0 fail. A new bug-first test (`tests/unit/memory.scoring.test.ts`) asserts `antipattern` durability — `recencyScore` returns 1.0 at one year old, `antipattern` confidence outranks `note` (exercising the 0.75 baseline), and the attention-decay exemption holds; it fails on the pre-fix source and passes after. Every relative link in the refactored files was resolved; `AGENTS.md` confirmed under 32 KiB; `CLAUDE.md` confirmed no longer a byte-twin. Reviewed by an independent cross-model adversarial pass (codex / GPT-5.5-high) across the refactor and the source fix to zero remaining findings.

### What didn't change

- **No retrieval-pipeline, scoring-formula, or vault-format change** beyond the `antipattern` durability fix. Documented facts, tool routing, hook behavior, and scoring weights are preserved — moved, condensed, or consolidated, not altered.
- The only runtime behavior change is `antipattern` memories no longer decaying (and getting a 0.75 vs 0.5 baseline); every other content type's half-life and baseline is unchanged.

## v0.14.0 — Reranker health guard: detect a silently-degenerate reranker (doctor + scheduled check + runtime emit)

v0.11.3 deprecated the broken zerank-2 GGUF and shipped a faithful sidecar; v0.12.0 made the reranker the dominant ranking signal. Together they raised the stakes of a *silent* reranker failure: the broken GGUF returned HTTP 200 + valid JSON + finite positive ~1e-11 scores — passing every liveness check — yet contributed nothing at weight 0.9 and silently collapsed the final ranking to RRF. `blendRerank`'s usability check was `score > 0`, which those ~1e-11 scores passed, and `clawmem doctor` had no reranker probe at all. This release makes that failure mode impossible to miss.

What changed:

- **`blendRerank` degenerate-floor trip + visible fallback** (`src/search-utils.ts`): the usability check widened from `> 0` to `> RERANK_DEGENERATE_FLOOR` (1e-4) — above the broken regime's 8e-7 ceiling, far below the weakest working score (~0.1) — so a near-zero collapse now routes to the RRF fallback instead of blending in ~nothing. The 3rd arg accepts an options object `{ rerankWeight, degenerateFloor, onFallback }` (numeric back-compat preserved); the `query` caller (`src/mcp.ts`) passes an `onFallback` that emits a rate-limited (≤1/min) stderr warning + running count, so the previously-silent degrade is surfaced.
- **`clawmem doctor` section 9 — reranker discrimination** (`src/clawmem.ts`): an active probe that asserts the reranker *discriminates*, not just responds. Runs a shipped golden set of same-topic (query, relevant, hard-negative) pairs (`src/health/rerank-golden.json`) through the live reranker, cache-bypassed, and checks coverage + a calibration band + a per-pair discrimination margin.
- **`clawmem rerank-health` command + scheduled unit** (`src/clawmem.ts`; `CLAUDE.md`/`AGENTS.md`): the same probe as a standalone command that exits non-zero on degeneracy, for a systemd `OnFailure=` alert (`clawmem-rerank-health.{service,timer}`, documented) — proactive detection of an endpoint reverted to the broken GGUF, independent of query traffic.
- **`store.rerank` probe seam** (`src/store.ts`): an additive `{ noCache, requireLiveCoverage, signal, timeoutMs }` options param. `noCache` bypasses the rerank cache (so a probe always exercises the live endpoint); `signal`/`timeoutMs` bounds the remote fetch; `requireLiveCoverage` enforces the full coverage contract — exactly `batch.length` results, unique in-range integer indices, finite numeric scores, a valid JSON object body — **before** the score-apply zero-fill (after which an omitted score and a true 0 are indistinguishable), throwing `RerankCoverageError` / `RerankMalformedResponseError`. A defensive skip in the apply loop also hardens the production path against an out-of-range index or non-array body (previously a latent crash).

### Verification

Thresholds were calibrated from a live `zerank-2-seq` baseline (8-pair golden set): relevant scores 0.92–0.97, hard-negative ≤ 0.31, minimum margin 0.64, 0/8 inverted — vs the broken GGUF regime's max-ever 8.03e-7 (a 5–6 order-of-magnitude separation). Locked: `CALIB_FLOOR 0.05`, `DISCRIM_MARGIN 0.25` (2.5× below the live minimum margin), `RERANK_DEGENERATE_FLOOR 1e-4`. 24 new unit tests (`tests/unit/rerank-health.test.ts`) pin the load-bearing contracts: the degenerate-floor trip + `onFallback`, the options-object overload + 2-arg back-compat, coverage-before-zero-fill, the malformed-response contract (duplicate / out-of-range / wrong-count / non-numeric / invalid-JSON / null-body), the defensive non-probe skip, and the calibration-band-passes-but-margin-fails (constant-output) case. Full suite: 1363 pass / 1 pre-existing unrelated failure; `tsc --noEmit` clean. Reviewed across the design and the implementation by an independent cross-model adversarial pass (codex / GPT-5.5-high) to zero remaining findings.

### What didn't change

- **The healthy hot path is untouched.** A working reranker scores ≫ 1e-4, so `blendRerank` behaves exactly as in v0.12.0; the degenerate floor only changes behavior when the reranker has already collapsed (where the old code silently produced RRF order anyway — now it is explicit and surfaced). `store.rerank`'s no-options path (the `query`, `intent_search`, and context-surfacing callers) is byte-identical to before.
- No schema migration, no config/env-var change, no breaking API change — the `store.rerank` options param and the `blendRerank` options object are additive, and the new CLI command, `doctor` section, golden set, and systemd recipe are all additive. The default reranker stays qwen3-reranker-0.6B.

## v0.13.0 — Query composite re-weight: search 0.70 for the `query` tool (the deferred lever from v0.12.0)

v0.12.0 fixed the rerank blend but flagged a larger deferred lever: composite scoring's default `{search:0.50, recency:0.25, confidence:0.25}` puts half the weight on non-search signals, which caps how much the improved blend reaches the surfaced top-k. v0.12.0 deferred acting on it "pending a judged-relevance / recency-aware eval." This release runs that eval and acts on it — scoped to the `query` tool only.

What changed:

- **The `query` tool now scores with `QUERY_WEIGHTS = {search:0.70, recency:0.15, confidence:0.15}`** (`src/memory.ts`), replacing the 0.50/0.25/0.25 default for non-recency `query` calls. Implemented via an additive `{ weights, now, forceWeights }` options seam on `applyCompositeScoring`; the `query` call passes `{ weights: QUERY_WEIGHTS }` **without** `forceWeights`, so a recency-phrased query still switches to `RECENCY_WEIGHTS` (0.10/0.70/0.20) by construction. Scoped to the `query` tool — `search`, `vsearch`, `memory_retrieve`'s routed modes, `intent_search`, and the context-surfacing hook keep the 0.50/0.25/0.25 default (their pipelines weren't part of this eval).

### Verification

A held-out, judged-relevance eval — the recency-aware eval v0.12.0 asked for. Real `query`-shaped prompts (held-out n=279 → 199 usable after oracle-drop) were graded 0–3 by an LLM judge (GLM-5.2) over the full ~30-doc candidate pool per query, blind / order-shuffled / freeze-time-framed. The judge was calibrated against an independent annotator (quadratic-weighted κ=0.681) plus an order-perturbation self-consistency check (κ=0.77). A dev pilot (n=84) picked the candidate weight; a **pre-registered decision rule** (locked before the held-out judging) then chose between 0.70 and 0.80. Result: graded NDCG@10 vs the 0.50 control — **w_search 0.70 +0.064 (paired permutation p<1e-4)**, 0.80 +0.104, robust across precision / exploratory / temporal families. A dedicated **freshness guard** (does raising search weight demote the newest-correct version of an evolving doc?) was the tiebreaker: at 0.70 the newest-correct doc is never demoted (mean rank improves); at 0.80 it falls out of the top-10 in 2/19 supersession cases. So **0.70 captures the bulk of the gain with zero freshness regression**, while 0.80's extra NDCG came at a freshness cost in a work-memory vault full of evolving docs. Pinned- and revision-rank-stability guards are non-regressive at 0.70. Reviewed across design, dev results, hardening, and implementation by an independent cross-model adversarial pass (codex / GPT-5.5-high) to zero remaining findings.

### What didn't change

- **`RECENCY_WEIGHTS` and the recency-intent switch** — a recency-phrased query ("latest", "recent", "last session", …) is scored exactly as before. The freshness guarantee the eval relied on holds by construction (`forceWeights` is never set).
- `search`, `vsearch`, `memory_retrieve` routed modes, `intent_search`, and the context-surfacing hook — all keep the 0.50/0.25/0.25 default. The seam's no-options path is byte-identical to prior behavior.
- No schema migration, no config/env-var change, no API-shape change. **`query` result ordering shifts**, and the **composite-score distribution** shifts upward for search-dominated hits — threshold consumers of the returned `compositeScore` (e.g. `minScore`) may see changed inclusion near the boundary. Scores remain `[0,1]`-scaled.

## v0.12.0 — Query reranking: blend the cross-encoder as the dominant signal (fixes the immovable RRF #1)

The `query` tool fused the cross-encoder reranker into the final ranking with a position-aware blend — `rrfWeight·(1/rrfRank) + (1-rrfWeight)·rerankScore`, with `rrfWeight` 0.75 / 0.60 / 0.40 by RRF rank. Because reranker scores are in `[0,1]`, RRF rank-1's floor (`0.75·(1/1)` = 0.750) exceeds RRF rank-2's ceiling (`0.75·(1/2) + 0.25·1` = 0.625): **RRF #1 was mathematically immovable by the reranker.** A strong reranker could reorder the tail but could never promote the best document to the top. With the now-faithful zerank-2 seq-cls reranker (v0.11.3), that ceiling was discarding the reranker's single largest win.

What changed:

- **New `blendRerank` blend** (`src/search-utils.ts`): `0.1·normalizedRRF + 0.9·rerank`. The cross-encoder is the dominant relevance signal; normalized RRF is a thin tiebreaker — so a strong rerank score *can* promote a document over RRF #1. It maps over the candidate set (so partial rerank coverage can never drop a candidate) and **falls back to pure RRF order** when the reranker is unavailable or returns no usable signal (empty / all-zero — e.g. a total remote+local failure, now also caught by a try/catch around the rerank call). Scoped to the `query` tool; `intent_search` is unchanged (its blend uses actual upstream scores, a different shape, measured separately).

### Verification

Harness-validated against known-item recall over two eval sets (NL n=45, KW n=50) on a frozen 3,743-doc snapshot with the live reranker, faithfully replicating the production query path (the harness's pre-rerank ranking reproduces the prior pipeline's exactly). At the blend stage the reranker lifts recall@1 from 0.22 (RRF alone) to 0.62 — and the old blend discarded all of it (blend@1 equalled RRF@1 to three decimals). The shipped 0.1/0.9 blend improves final recall@1–5 and MRR@10 on both eval sets with no material pooled recall@10 regression (NL @10 +0.044, KW @10 −0.04, pooled tie). New unit tests (`tests/unit/search-utils.blend.test.ts`) pin the two load-bearing contracts: a strong rerank score promotes above RRF #1, and empty/all-zero rerank preserves RRF order. Reviewed across design, results, and implementation by an independent cross-model adversarial pass (codex / GPT-5.5-high) to zero remaining findings.

### What didn't change

- `intent_search`, `search`, `vsearch`, the context-surfacing hook's deep-profile rerank blend, composite scoring, and MMR are unchanged — only the `query` tool's rerank/RRF blend. No schema migration, no config/env-var change, no API-shape change (result ordering for `query` shifts; scores remain `[0,1]`-scaled as before).
- A separate, larger lever surfaced by this work — composite scoring's 50% non-search weighting, which caps how much the improved blend reaches the surfaced top-k — is **deferred** to a future release pending a judged-relevance / recency-aware eval (known-item recall alone can't adjudicate it). MMR was measured to be a near-no-op here and is left untouched.

## v0.11.3 — Reranker: deprecate the broken zerank-2 GGUF; ship the zerank-2 seq-cls sidecar (SOTA, non-commercial)

The "SOTA upgrade" reranker — `zerank-2-Q4_K_M.gguf` served under `llama-server --reranking` — was silently broken. This release deprecates it across the docs and ships a working replacement as an opt-in recipe.

Root cause: zerank-2 is a `Qwen3ForCausalLM` that scores a (query, document) pair on the logit of a single relevance token ("Yes", id 9454) via a sentence-transformers `LogitScore` head. llama.cpp's `convert_hf_to_gguf.py` only synthesizes a rerank head when the model card contains the literal string `# Qwen3-Reranker`; zerank-2's card lacks it, so the previously-recommended GGUF — and any built by the current/standard llama.cpp converter — is a **headless causal LM**. Served with `--reranking` it returns near-zero, uninformative scores → reranking degrades to an inert RRF-dominated passthrough, with no error.

What changed:

- **New opt-in recipe** at `extras/rerankers/zerank-2-seq/` — converts `zeroentropy/zerank-2-reranker` to a `Qwen3ForSequenceClassification` (`num_labels=1`) whose score head is the tied-embedding row 9454, so the relevance logit is **identical by construction** to the native causal score. Served as a small transformers sidecar (`/v1/rerank`, `batch=1`, applies zerank's chat template, returns `sigmoid(logit/5)`) behind the existing `CLAWMEM_RERANK_URL` contract — drop-in, no ClawMem code change.
- **Reproducible correctness gate** (`build_and_verify.py`) — the convert step refuses to finish unless it proves: fp32 score-head weight-equality (bf16 preserved, no fp16 downcast); served-tokenizer == source-tokenizer (including the truncation path); the assistant-generation prefix survives near-`MAXLEN` inputs; and the seq-cls logit equals the causal token-9454 logit bit-exactly over the real served path (including batched right-padded pooling and empty/whitespace-doc edges).
- **Docs corrected** — `README.md`, `CLAUDE.md`/`AGENTS.md`, `SKILL.md`, `docs/quickstart.md`, `docs/introduction.md`, and `docs/guides/cloud-embedding.md` now point the SOTA reranker at the sidecar and explain the GGUF deprecation; `docs/guides/upgrading.md` gains a migration section. Full-SOTA-stack VRAM guidance moves 12GB → 16GB (the bf16 reranker is ~9GB).

### Verification

The conversion's correctness is enforced by `build_and_verify.py`, which the convert step runs before serving and which exits non-zero unless every gate passes: fp32 score-head weight-equality (bf16 preserved, no fp16 downcast); served-tokenizer == source-tokenizer identity (including the truncation path); assistant-prefix preservation under near-`MAXLEN` inputs; and seq-cls-vs-causal token-9454 logit equivalence over the real served path (batched right-padded pooling + empty/whitespace-doc edges). Verified live after deploy: relevant vs. irrelevant scores 0.96 / 0.08, matching the gate.

### What didn't change

- **zembed-1** (SOTA embedding) and **qwen3-reranker-0.6B** (default reranker) are unchanged — only the zerank-2 *reranker GGUF* is deprecated.
- No `src/` change, no schema migration, no config/env-var change, no public API change. ClawMem's default reranker stays the permissively-licensed qwen3-reranker-0.6B; the sidecar is an opt-in upgrade. zerank-2 weights are **CC-BY-NC-4.0** (non-commercial) and are never bundled — the recipe downloads them for your own use.

## v0.11.2 — Packaging: `bin` path so `npm install -g` registers the `clawmem` command on npm 11

v0.11.2 is a packaging-only fix. The `bin` map declared `"clawmem": "./bin/clawmem"`; npm 11's publish path rejects the `./`-prefixed form and **drops the bin entry from the tarball** (older npm silently rewrote it — the live v0.11.0 ships `bin/clawmem`), so a global install would land the files but expose no `clawmem` command. Changed to `"clawmem": "bin/clawmem"`, verified with `npm publish --dry-run` (no warning; the bin survives in the packed `package.json`).

No source change from v0.11.1. **v0.11.1 was git-tagged but never reached npm** (the publish that surfaced this packaging issue also failed on an expired npm token), so on npm v0.11.2 supersedes v0.11.0 directly and carries the full v0.11.1 query-expansion fix documented below.

## v0.11.1 — Query expansion: typed lex/vec/hyde routing + terse qmd prompt (fixes garbage / mis-routed expansions)

v0.11.1 fixes the LLM query-expansion stage, which had two compounding bugs that quietly degraded `query` / `intent_search` recall: the expansion model produced **garbage variants**, and the variants that were usable got **routed to the wrong search backend**.

Root cause — two layers:

- **Prompt was out-of-distribution for the finetune.** `expandQueryRemote` (`src/llm.ts`) sent a verbose prose instruction with no format constraint. The shipped expansion model (`qmd-query-expansion-1.7B`, a Qwen3-1.7B finetune) was trained on QMD's terse `/no_think Expand this search query: <q>` form. The mismatch produced bare question-stem "lex" terms ("What are the", "How do the"), literal template echoes, and `</think>` leakage — roughly a third of queries returned pure template noise.
- **Variant type was erased at the routing layer.** The expander emits typed `lex` (keyword), `vec` (semantic), and `hyde` (hypothetical-answer) variants, but every consumer dropped the type and searched **each variant on both backends** — so keyword expansions were vector-searched and hypothetical-answer passages were BM25-searched, each leg fed the input it handles worst. The CLI (`clawmem query`) was worse: it re-parsed already-stripped `lex:` / `vec:` prefixes, collapsing every variant into a single mis-typed list.

What changed:

- **Terse, in-distribution prompt.** `expandQueryRemote` now sends `/no_think Expand this search query: <q>` (plus the intent line when provided), matching the finetune's training form. Clean lex/vec/hyde verified end-to-end against the live server.
- **Typed `ExpandedQuery` contract end-to-end.** `store.expandQuery` returns `{ type, query }[]` instead of erasing the type, and every consumer routes by it: `lex → BM25`, `vec` / `hyde → vector`, original query → both backends (the only leg that fans out to both, keeping its 2× RRF anchor). Fixes the MCP `query` tool (`src/mcp.ts`), the CLI (`src/clawmem.ts`), and the deep-escalation path in `context-surfacing` (`src/hooks/context-surfacing.ts`). The MCP tool now also counts the original query's actual contributed list count for the 2× positional weight, fixing a latent mis-weight when the original's BM25 or vector leg came back empty.
- **Shared sanitize guards.** A single `sanitizeExpandedQueries` (`src/llm.ts`) runs in both the remote parser and the store wrapper: strips stray control tokens (`/no_think`, `/think`, word-boundary-safe), rejects template-residue / `<think>` / empty lines, dedups, and echo-filters variants equal to the original. A typed `expansionFallback` covers expansion failure or all-junk output, and `isFallbackExpansion` detects a leaked llm-level fallback so the store returns expansions-only and does not cache it.
- **Versioned expansion cache.** Cache key bumped to `expandQuery:v3-qmd-terse-typed` with a provider fingerprint and typed-JSON value; the old newline-delimited cache ages out via LRU (no manual purge). A malformed v3 entry is rejected and re-expanded instead of partially accepted.

### Verification

`tsc` clean on the touched files; full unit suite green (187 pass). Live end-to-end against the running expansion server: typed shape, zero echo, zero template-junk, correct per-type routing, cache round-trip. Validated under a fresh GPT-5.5 high-reasoning adversarial review via `codex exec` (a separate impl-review session from the design session): Turn 1 surfaced three real findings — a leaked llm-level fallback being cached, partial acceptance of a malformed typed-cache entry, and CLI expansion-only candidates dropped after RRF — each fixed and re-verified to verbatim "zero remaining findings."

### What didn't change

- Composite scoring, MMR diversity, cross-encoder reranking, RRF fusion weights, vault format, hook set, and the agent tool surface are unchanged.
- No schema migration, no config or env-var change, no public API change; the expansion model and the three inference services are the same. **One behavior change:** query expansion now routes each variant to a single backend by type instead of searching every variant on both — recall improves on the same vault the moment you upgrade. Pure `bun add -g clawmem` upgrade.

Docs `docs/internals/query-pipeline.md`, `AGENTS.md`, and `CLAUDE.md` updated to describe typed routing (`AGENTS.md` / `CLAUDE.md` also carry a pending correction: MPFP meta-path fusion is max-score, not RRF).

## v0.11.0 — Embedding dimension-migration safety + lease-fenced, atomic vector writes

v0.11.0 hardens the embedding write path against a class of **silent vector loss** surfaced by a real incident: a re-embed reported success, but pure-vector retrieval (`vsearch` / `find_similar`) returned nothing for the affected docs. Root-cause analysis found two layers — a model-serving quality issue (operator-side; see Troubleshooting → "weak or irrelevant results") and, in ClawMem itself, an **unsafe dimension migration**: when the embedding model's output dimension changed, `ensureVecTable` dropped the `vectors_vec` table while the metadata-based worklist (`getHashesNeedingFragments`) skipped the now-vectorless documents (their `content_vectors` rows still existed). The result was a vault whose vectors were silently wiped while `embed` reported "all done."

What changed in the embedding write path:

- **`ensureVecTable` never drops an existing table.** A dimension/schema mismatch now throws a fatal `VecDimensionMismatchError` and aborts the run instead of dropping. The only path that clears vectors is the explicit `clearAllEmbeddings`, reached only via `embed --force`.
- **`embed` detects dimension AND model drift non-destructively.** An implicit (non-`--force`) run that sees a changed dimension — or a *different model at the same dimension*, which mixes a heterogeneous, similarity-meaningless vector space — aborts with instructions to run `--force`, never mutating. `embed --force` probes the endpoint **first** and aborts without clearing if it's unreachable, so a force rebuild against a dead server cannot wipe the vault. The whole run is bound to one `(dimension, model)`; every embedding is validated before it is stored.
- **All vector mutations are atomic and lease-fenced.** `insertEmbedding`, `clearAllEmbeddings`, `cleanStaleEmbeddings`, and table creation each run in a single immediate-write-lock transaction that verifies a renewable, token-fenced **embedding lease** (`worker_leases`, name `embedding`, heartbeat-renewed) before mutating — so two concurrent embeds, or a process that lost its lease mid-run, cannot interleave a clear with an insert or mix two models into one index. A second concurrent `embed` skips cleanly.
- **Crash-safe retry budget.** `embed_attempts` increments exactly once per attempt (at start), resets on a successful embed, and resets whenever a document's content changes (new hash) via a new `reset_embed_on_hash_change` trigger that covers *every* hash-changing path. A document can no longer be permanently excluded by stale failures from old content. Partial embeds are retried in full.
- **`doctor` now reports content_vectors ↔ vectors_vec consistency** (a set-difference check, including the worst case where `vectors_vec` is absent but metadata rows remain), and flags a vault that contains mixed embedding models.
- **`embed` exits non-zero** when a run aborts (dimension/model mismatch or lost lease), so the embed timer / `update --embed` can detect an incomplete run.

### Verification

Validated across a 9-turn GPT-5.5 high-reasoning adversarial review under `codex exec`: a diagnosis pass, four design passes (which overturned an initial "defer the concurrency lease" decision by demonstrating that two same-dimension models can silently build a heterogeneous index), and four code-review passes that drove findings 6 → 4 → 3 → 2 → **0** ("vector-table mutations are now atomic, lease-fenced, and dimension/model consistent"). Ships with new unit tests covering throw-on-mismatch, `getVecTableDim` states, the lease fence on insert/clear, the hash-change trigger, attempt-budget resets, and `getVecModels` heterogeneity detection; full suite green except one pre-existing unrelated integration test.

### What didn't change

- Retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, and OpenClaw/Hermes plugin registration are unchanged.
- No public API change. **One behavior change:** `embed` now **aborts** on a dimension/model change instead of silently re-embedding into a dropped table — run `clawmem embed --force` to migrate. The only schema addition is the `reset_embed_on_hash_change` trigger, created automatically on store open (no manual migration).
---

## Fork delta (mordeca-ai/ClawMem) — v0.10.8..v0.10.15

The sections below this banner (v0.10.15 down to v0.10.8) are fork-side releases
made on the mordeca-ai fork while upstream advanced from v0.10.7 to v0.11.x; they
merged cleanly under the v0.11.2 sync (fork version numbering yields to upstream's
lineage from here on). One fork change was superseded by upstream: the 73tb.24
terse expansion prompt is now upstream's v0.11.1 typed-expansion implementation.

---

## v0.10.15 — token-aware per-model embed cap for `truncateForEmbed` (fixes the high-entropy under-char-cap failure mode)

`truncateForEmbed()` was the embed path's only size defense and it was
**char-based only** (`CLAWMEM_EMBED_MAX_CHARS`, default 6000 — calibrated
for EmbeddingGemma's 2048-token context, not nomic-embed-text's 8192). Per
the lth retro (master-harness-lth), a char cap is structurally unable to
catch failure mode (b): high-entropy content (UUIDs / file paths / numeric
scales) that sits UNDER the char cap yet tokenizes far past the actual
embed model's token ceiling, so truncation never fires and the primary
(seq=0) fragment fails to embed against the model's context window.

Fix (master-harness-5r0rd):

- `resolveEmbedModelTokenCeiling(model)` — a per-embed-model token-ceiling
  map (`nomic-embed-text` 8192, `embeddinggemma` 2048, `granite` 512,
  unknown → a conservative 2048 default), matched case-insensitively by
  substring against `remoteEmbedModel` (same convention as
  `getCloudEmbedParams`' URL matching). `CLAWMEM_EMBED_MAX_TOKENS` env
  override wins when set to a positive int.
- `truncateForEmbed` is now `async` and token-aware: it char-pre-slices
  (cheap belt-and-suspenders), then — because a tokenizer can never emit
  more tokens than input characters — short-circuits and returns when the
  char-capped text is already ≤ the token ceiling by char count (so the
  common case never touches the tokenizer / never triggers a local-model
  load). Only content that is over the ceiling by chars hits the
  tokenize→slice→detokenize path (`truncateToTokenCeiling`, a protected,
  test-overridable seam), truncating to the first ceiling-worth of tokens.
- **Graceful degradation:** if the tokenizer is unavailable or throws
  (e.g. `CLAWMEM_NO_LOCAL_MODELS=true`, no local GGUF on disk) the char cap
  remains the safety net — a tokenizer failure never breaks the embed path.

Both callers (`embedRemote`, `embedRemoteBatch`) already `async` and now
await the truncation.

Compatibility: cloud embedding (API key set) still skips truncation
entirely. For `nomic-embed-text` the 6000-char cap is always under 8192
tokens, so its behavior is unchanged (short-circuit path). Only models with
a token ceiling below the char cap (EmbeddingGemma, granite) plus
high-entropy content change behavior — and only to embed successfully where
they previously overflowed.

Regression: `tests/unit/embed-token-cap.test.ts` — AC1 high-entropy text
under the char cap but over the token ceiling is token-truncated (stubbed
tokenizer, no model load); AC2 per-model ceiling resolution incl. env
override; AC3 char-cap fallback on tokenizer failure. Full suite 1419/0.

---

## v0.10.14 — rerank `llm_cache` key namespaced by backend URL (ADR-0059 cache-key collision)

The rerank cache key was `getCacheKey('rerank', {query, file, model})` with
`model` always the hardcoded `DEFAULT_RERANK_MODEL` constant — and the
actual backend (`CLAWMEM_RERANK_URL`) was not part of the key. A deployment
that switches the rerank URL per-prompt (master-harness-ybtm's opt-in
cloud-rerank fallback: yoshiee-bge ↔ cloud-Cohere proxy) therefore collided
both backends onto one cache row, so a stale score from one backend could
replay for the other — the exact ADR-0059 "cache-key collision" footgun
(master-harness-d0hz).

Fix: `rerank()` reads `CLAWMEM_RERANK_URL` once at the top and threads it
into all three `getCacheKey("rerank", ...)` sites (cache read + both
remote/local writes), namespacing `llm_cache` per backend.

Compatibility: when the URL is unset (local rerank), the `undefined` value
is omitted by `JSON.stringify`, so the local cache key is byte-identical to
the pre-fix shape — no invalidation of the warm local cache, no re-embed,
no schema change.

Regression: `tests/unit/rerank-cache-key.test.ts` — distinct URLs produce
distinct keys, same URL is stable, unset URL matches the pre-fix key shape,
and remote-URL keys differ from local keys.

## v0.10.13 — `description` frontmatter now persisted + embeddable (closes the z7o4y follow-up)

v0.10.10 (master-harness-z7o4y) made `title` embeddable at embed time by
recovering it from the durable `documents.title` column, since `body` (what
`getHashesNeedingFragments()` hands the embed pipeline) is already
frontmatter-stripped. That fix's code comment explicitly called out
`description` as unrecoverable — it wasn't persisted anywhere in the schema
(`DocumentMeta` only carried title/tags/domain/workstream/content_type/
review_by) — and flagged it as a follow-up (master-harness-s1lli).

Fix: thread `description` end to end, mirroring how `title` is handled:

- `documents.description` — new nullable `TEXT` column, added via an
  additive migration (`ALTER TABLE documents ADD COLUMN description TEXT`).
  No forced re-index; existing rows have `NULL` until their next natural
  re-index (a source-file touch that changes the content hash).
- `parseDocument` (`indexer.ts`) now extracts `description` from frontmatter
  into `DocumentMeta`, runtime-checked the same way `title` is (gray-matter
  YAML coercion guard).
- `updateDocumentMeta` / the two `INSERT INTO documents` paths (`store.ts`)
  persist `description` alongside the other nullable meta fields.
- `getHashesNeedingFragments` now also selects `description`, and
  `buildDocEmbedTask` (`clawmem.ts`) takes a new `docDescription` parameter:
  when present and non-empty, it adds a `description` key to the synthesized
  frontmatter object fed to `splitDocument`, producing a `frontmatter`-type
  fragment with `label: "description"` — the same mechanism that already
  makes `title` embeddable.

Scope: only `description`. `keywords` still needs its own column and is
deferred as a separate follow-up. No dedicated backfill command ships with
this fix — existing documents pick up `description` on their next natural
re-index; there is no forced-reindex or backfill migration path bundled
here.

New/updated tests: `tests/unit/embed-frontmatter-fragments.test.ts` — a
positive case (`docDescription` provided → `description`-labeled
`frontmatter` fragment alongside `title`) and a negative case (`null`/
`undefined` `docDescription` → no `description` fragment, `title` fragment
unaffected). Existing 5-arg `buildDocEmbedTask` calls in that file updated to
the new 6-arg signature (`docDescription` inserted after `docTitle`).

---

## v0.10.12 — FTS5 lexical search drops stopwords instead of requiring literal matches

`buildFTS5Query` → `buildAndGroup` (`src/store.ts`) tokenized every query and
ANDed every token with prefix match: `"how"* AND "does"* AND "clawmem"* AND
"s"* AND "hybrid"* AND ...`. Natural-language questions therefore required
the *document* to contain literal stopword tokens ("does", "how", "actually",
"to") to match the lexical/BM25 search arm at all (master-harness-cxj0u).
`clawmem search "How does ClawMem's hybrid retrieval actually work
end-to-end?"` only surfaced a doc that literally quoted the question, while
`clawmem search "clawmem hybrid retrieval"` correctly surfaced the on-topic
hub docs — the difference was entirely the stopwords, not relevance.

Fix: a curated `FTS5_STOPWORDS` set (articles, auxiliaries/modals, question
words, pronouns, common prepositions/conjunctions). `buildAndGroup` now drops
stopword tokens from the AND group whenever at least one content token
remains, ANDing content tokens only. All-stopword queries (e.g. `"this or
that"`, `"to be or not to be"`) fall back to the previous AND-all behavior so
they still return something instead of nothing — this also preserves the
existing "lowercase 'or' stays a plain term" regression test unchanged.
Single-token queries are unaffected. OR-groups relax per AND-branch
(`buildFTS5Query`'s OR-split logic is unchanged).

`entity.ts`'s `gatherEntityFTSCandidates` builds OR-of-all-tokens
expressions via `tokenizeForFTS5`, not AND-of-all-tokens — it was not
affected by this bug and is left untouched.

New tests: `tests/unit/fts5-query-builder.test.ts` (7 new cases covering
stopword-drop, all-stopword fallback, mixed OR-group relaxation, and
single-token shapes).

---

## v0.10.10 — Fix hybrid fusion mis-weighting + frontmatter unembeddable by construction

Two textbook retrieval-quality defects (master-harness-z7o4y), traced from a
downstream falsification cycle (r42): `docs/rag/INDEX.md` scored rank-1
lexical (BM25 0.522) AND rank-7 vector (0.436 @k20) in isolated arms, yet
`clawmem query` (hybrid) buried it absent-through-k30, surfacing only at k=40
with a fused score (0.291) LOWER than either constituent arm.

1. **Fusion mis-weighting** (`cmdQuery` in `clawmem.ts`, duplicated in
   `mcp.ts`'s `memory_retrieve` tool): the "position-aware blending" step
   recomputed a purely positional `1 / rrfRank` figure and discarded the
   actual RRF fusion score `reciprocalRankFusion()` already computed — so a
   document present near the top of MULTIPLE ranked lists (RRF's entire
   point) got the same blend input as a document merely occupying a similar
   rank position in a SINGLE list. Fix: `blendFusionAndRerank()`
   (`search-utils.ts`) normalizes each candidate's actual RRF score against
   the candidate pool's max, preserving the existing rank-tier
   rerank-weighting scheme — both call sites now share one implementation
   (closes the "blast radius = every query-mode call across all harnesses"
   duplication too).
2. **Frontmatter unembeddable by construction** (`cmdEmbed` in
   `clawmem.ts`): embed time re-parsed `content.doc` for frontmatter, but
   `content.doc` is what the indexer stores AFTER stripping frontmatter
   (`parseDocument`'s gray-matter call runs before `insertContent`) — so
   `extractFrontmatter` never had anything to find. This explains
   ADR-0060's "zero embedding-rank effect" null. Fix: synthesize the
   frontmatter fed to `splitDocument` from the `documents.title` column
   (already durable — no schema change, no forced re-index) instead of
   re-deriving it from the stripped body. `description`/`keywords` remain
   unrecoverable without a schema addition (`documents` has no
   `description` column) — tracked as a follow-up.

**Migration / re-embed note:** neither fix requires a schema migration.
The fusion fix is pure retrieval-time logic — it applies to every `query`
call immediately, no re-index needed. The frontmatter fix only affects
fragment generation, which runs via `getHashesNeedingFragments()` — this
selects documents *missing* a fragment (no embeddings at all, or missing
the seq=0 primary embedding). Documents that are **already fully embedded**
(the common case for an established index) will NOT be reselected by this
query and therefore will NOT retroactively pick up a `title` frontmatter
fragment from this fix alone; a targeted re-embed (clearing fragments for
already-embedded documents, or `clawmem embed --force` for a full rebuild)
is required to realize the effect on existing corpora. New documents, and
any document whose content changes (triggering a hash change), pick up the
fix automatically on their next embed pass.

New tests: `tests/unit/search-utils.blend-fusion-rerank.test.ts`,
`tests/unit/embed-frontmatter-fragments.test.ts`.

---

## v0.10.9 — Explicit deadline on remote embed/LLM/rerank fetches; timeout trips the circuit breaker

Follow-up hardening for master-harness-62xr.5 (finance corpus embed timeout storm:
`tools/reindex-changed` ran ~3hr and reported `0 fragments, 38 failed`). Root cause was
two stacked bugs: yoshiee's ollama transiently hung/queued under GPU contention, and
`src/llm.ts`'s `embedRemote()`/`embedRemoteBatch()` fetches to `/v1/embeddings` had
**no explicit timeout/AbortSignal** — Bun's own idle-timeout behavior is neither fixed
nor short (empirically: a raw hung TCP socket did not resolve within 300s in this
session's probe), so each of the 38 fragments individually rode it out
(38 x ~285s ≈ 10825s — the arithmetic IS the diagnosis) because the resulting
DOMException was never classified as a transport failure, so the circuit breaker
(`markRemoteEmbedDown`) never tripped.

Two fixes:

1. **`LlamaCppConfig.remoteFetchTimeoutMs`** (default `60_000`, env
   `CLAWMEM_REMOTE_FETCH_TIMEOUT_MS`) — every outbound fetch to a remote
   embed/LLM server (`embedRemote`, `embedRemoteBatch`, `generateRemote`'s
   `/v1/chat/completions` call) now carries `AbortSignal.timeout(remoteFetchTimeoutMs)`
   (combined with any caller-supplied signal via `AbortSignal.any`). `store.ts`'s
   rerank fetch (`/v1/rerank`, the same class of gap the 3e1 investigation surfaced
   but never hardened in code) picks up the same deadline via
   `CLAWMEM_REMOTE_FETCH_TIMEOUT_MS`.
2. **`isTransportError()` now classifies timeout DOMExceptions** (`name ===
   "TimeoutError"`, plus the message/code variants empirically observed from Bun's
   own connection-reset behavior) as transport failures, so
   `markRemoteEmbedDown()`/`markRemoteLlmDown()` trip on the FIRST timeout. A hung
   server now fails an entire batch in ~1 minute (configurable), not hours — the
   remaining fragments short-circuit through the existing cooldown check instead of
   each eating a full wait.

New tests: `tests/unit/embed-remote-timeout.test.ts` — a raw `Bun.listen()` socket that
accepts-and-never-responds proves (a) the embed fetch aborts at the configured
deadline with measured wall time, (b) the breaker trips after the first timeout so
subsequent fragments fail in <150ms with no new socket opened, (c) a healthy endpoint
still embeds normally. Verified these assertions time out (10s bun-test budget) against
the pre-fix code via stash-bisection on `src/llm.ts`.

## v0.10.8 — Collection-scoped purge, mandatory cleanup scope, index backups

Hardening pass for an internal incident (master-harness-t5i0): a disposable
smoke-test collection teardown called `store.deleteInactiveDocuments()` +
`cleanupOrphanedContent()` + `cleanupOrphanedVectors()` expecting them to be scoped to
that collection. They were DB-wide (`DELETE FROM documents WHERE active = 0`, no
`WHERE collection = ?`), and hard-deleted 3566 pre-existing inactive document rows
(plus 740 orphaned content rows) accumulated from normal file churn in the same pass
as the 50 intended smoke docs — with no backup to recover from, because none existed.

Three fixes, all in this release:

1. **`clawmem collection purge <name> [--yes]`** (+ `store.purgeCollection()`) — the
   operation that teardown actually needed: hard-deletes exactly one named
   collection's documents (active and inactive) plus now-orphaned content/vectors,
   without touching any other collection. Refuses an empty or wildcard-bearing name.
   Without `--yes` it only previews (active/inactive counts) — nothing is deleted.
2. **Mandatory scope on the DB-wide cleanups.** `deleteInactiveDocuments` /
   `cleanupOrphanedContent` / `cleanupOrphanedVectors` (`src/store.ts`) now require an
   explicit `scope: { collection: string } | { all: true }` argument — a bare call is
   a TypeScript compile error and a runtime throw. Additionally, lifecycle-archived
   rows (`archived_at IS NOT NULL` — restorable via `clawmem lifecycle restore`) are
   spared by default under any scope, including `{ all: true }`; pass
   `{ includeArchived: true }` to opt back into the old active-only-liveness
   definition. There are currently no call sites for these three functions anywhere
   in the codebase, so this is pure signature hardening ahead of future callers, not
   a behavior change for anything shipping today.
3. **`clawmem backup [--dest <dir>] [--keep <n>]`** (+ `src/backup.ts`) — there was no
   snapshot mechanism for the ClawMem SQLite index at all, which is why the incident
   above had no recovery path. `backup` snapshots the live index via `VACUUM INTO`
   (the `bun:sqlite`-native equivalent of `sqlite3 <db> ".backup <dest>"`) to
   `CLAWMEM_BACKUP_DIR` (default `~/.cache/clawmem/backups`), retaining the newest N
   (default 7) and pruning older ones. Does not install its own scheduler — see
   [docs/reference/cli.md#backup](docs/reference/cli.md#backup) for a systemd
   timer / cron example.

See [docs/reference/cli.md](docs/reference/cli.md#collection-management) and
[#backup](docs/reference/cli.md#backup) for full usage.

## v0.10.7 — Hermes plugin: refresh session-derived state on `on_session_switch`

v0.10.7 implements the `MemoryProvider.on_session_switch` hook in the Hermes plugin (`src/hermes/__init__.py`). Hermes Agent (v2026.5.16) wired this lifecycle hook to fire on `/new` (reset=True), `/resume`, `/branch`, and context compression — any mid-process `session_id` rotation that does not tear the provider down. ClawMem previously did not override it (the ABC default is a no-op), so after a switch the plugin kept using the `session_id` it cached at `initialize()`: extraction and handoff metadata carried the stale id, and the session-keyed transcript file (`{session_id}.jsonl`) kept collecting the new session's turns under the old name.

The override repoints the cached `_session_id`, rebuilds `_transcript_path` for the new session, and **unconditionally** invalidates the prior session's prefetch + bootstrap caches so a recall queued under the old session cannot surface in the new one. To stay race-free with the background prefetch worker, `queue_prefetch` now snapshots the session id and transcript path under the prefetch lock at queue time (the worker uses the snapshot, never live state), and the switch bumps the prefetch generation monotonically so an in-flight worker discards its result instead of writing it into the new session. Retrieval is unaffected — the vault is path-keyed, not session-keyed — so this is metadata/transcript correctness, not a recall change.

### Verification

Validated across three turns of GPT-5.5 high-reasoning adversarial review under `codex exec`. Turn 1 (design) returned no-ship-as-written and caught two real bugs in the initial design — a reset-gated prefetch leak (stale recall crossing into `/resume` and `/branch` sessions) and an ABA race from resetting the prefetch generation to zero — and prescribed the snapshot-at-queue-time fix. Turn 2 verified the implemented design against a standalone behavioral test covering the switch / reset / compression / prefetch-race paths → verbatim "zero remaining design findings — can ship." Turn 3 re-cleared a final added assertion.

### What didn't change

- Retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, OpenClaw plugin registration, and the Claude Code hook path are all unchanged from v0.10.6.
- No reindex, no schema migration, no public API change, no config or env-var change. Pure `bun add -g clawmem` upgrade.

## v0.10.6 — FTS keyword-search tokenization: split separators instead of stripping them

v0.10.6 fixes an internally-found bug in the BM25 keyword-search path: the query builder silently returned **zero rows for any compound / path / snake_case / dotted / hyphenated query** — exactly the config-name, hook-name, filename, and identifier searches the system is meant to serve.

`src/store.ts:sanitizeFTS5Term()` removed every non-alphanumeric character from each whitespace token, which **concatenated** separator-delimited word-parts into a token that was never indexed. The FTS index (`documents_fts`, `tokenize='porter unicode61'`) does the opposite — it **splits** stored text on `_ - . / '` and all punctuation. So query and index tokenization disagreed:

- `before_compaction` → `beforecompaction` → `MATCH "beforecompaction"*` → **0 rows** (the index holds `before` and `compaction` as separate tokens)
- `src/store.ts` → `srcstorets` → **0 rows**; `q4_k_m`/`v0.8.2` → `q4km`/`v082` → **0 rows**

Vector recall partially masked this in the hybrid `query` path, but pure `search` (BM25-only) and the raw file-path supplemental lookup in `context-surfacing` returned nothing. CLAUDE.md, AGENTS.md, and SKILL.md already documented "code identifiers work" — this release makes the implementation match that promise.

Vault on disk is unchanged. **No reindex required** — a query-build change only, so it fixes every existing vault the moment you upgrade. No schema migration, no env-var change, no public API change. Pure `bun add -g clawmem` upgrade.

### The fix — split, don't strip

`sanitizeFTS5Term` is replaced by `tokenizeForFTS5`, which splits on the same boundaries the index tokenizer uses:

```ts
export function tokenizeForFTS5(query: string): string[] {
  return query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 0);
}
```

`buildFTS5Query` keeps the existing AND-of-prefixes semantics (`"before"* AND "compaction"*`). One-character tokens are kept (needed for `q4_k_m`, `v0.8.2`, `a/b`); AND makes them a precision constraint, not noise. The split regex consumes every FTS5 syntax character, so each surviving token is alphanumeric and quoted — at least as injection-safe as the prior strip approach.

### Entity FTS — exact-first candidate gathering

The same `tokenizeForFTS5` is shared with the two `entities_fts` MATCH builders (`src/entity.ts`). Adversarial review surfaced that a naïve prefix query there starves short exact names: `entities_fts` applies its `LIMIT` **before** the Levenshtein / mention-count ranking, so a broad prefix (`"go"*` matching 30 `Golang*` rows, or `"c"*` for `C++`) fills the candidate pool and drops the exact row before it can be ranked. `resolveEntityCanonical` and `searchEntities` now gather **exact-token matches first**, then top up with deduped prefix matches only while under the limit (`gatherEntityFTSCandidates`). The exact row is always present for ranking; multi-char prefix recall (`clawme`* → `clawmem`) is preserved as a supplement.

### Verification

Validated across four turns of GPT-5.5 high-reasoning adversarial review under `codex exec`. Turn 1 cleared the approach; Turn 2 confirmed the `documents_fts` fix correct + injection-safe but **caught the entity prefix-starvation regression**; Turn 3 rejected a 1-char-only band-aid (the same starvation hit short multi-char names like `Go`); Turn 4 cleared the exact-first fix verbatim "**zero remaining findings**" after re-running the repros (`C++` resolves, `Go` resolves, `clawme`→`ClawMem` recall holds).

Test coverage: 8 new bug-first tests in `tests/integration/store-search.test.ts` (compound, non-adjacent AND, slash-path via the filepath column, 1-char tokens, apostrophe behavior-lock, FTS5-specials no-throw, punctuation-only → empty) + 4 entity starvation regression tests in `tests/unit/entity.test.ts` (`C++` and `Go`, each across `resolveEntityCanonical` and `searchEntities`). Five of the store tests fail on the pre-fix code; all pass after. Full suite: 1298 pass / 0 fail. `tsc --noEmit` clean for the changed files.

### What didn't change

- Retrieval pipeline shape, composite scoring, vault format, hook set, agent tool surface, OpenClaw plugin registration (`kind: memory`), and the Hermes plugin contract are all unchanged from v0.10.5.
- No reindex, no schema migration, no public API change, no config or env-var change.
- The `store ⇄ entity` import added for the shared tokenizer is runtime-safe (hoisted `function` declaration, called only at runtime).

### Cross-references

- Codex review: 4 turns (T2 caught the entity regression, T4 zero remaining findings)
- Primary surfaces: `src/store.ts` (`tokenizeForFTS5`, `buildFTS5Query`), `src/entity.ts` (`gatherEntityFTSCandidates`, both `entities_fts` sites)

---

## v0.10.5 — Issue #13: SQLite PRAGMA ordering race fix + openclaw doc-comment line-ref bump

v0.10.5 fixes [yoloshii/ClawMem#13](https://github.com/yoloshii/ClawMem/issues/13). One bug reported by @jcgau (first-time contributor):

`src/store.ts:initializeDatabase()` set `PRAGMA busy_timeout = 15000` AFTER `PRAGMA journal_mode = WAL`. Because `busy_timeout` is a connection-level setting that only governs *subsequent* statements (default busy callback is NULL → `SQLITE_BUSY` returns immediately), the busy handler was not active when the first contending statement ran. When concurrent Stop-hook subprocesses (`decision-extractor`, `handoff-generator`, `feedback-loop`) opened the same SQLite file in parallel — both from OpenClaw's `agent_end` plugin-hook fan-out (`src/openclaw/engine.ts:449`) and from `before_reset` (`src/openclaw/engine.ts:576`), plus the Hermes `MemoryProvider.on_session_end` thread fan-out (`src/hermes/__init__.py:518`) — the first subprocess to acquire the journal-mode write lock succeeded and the rest returned `SQLITE_BUSY` immediately. Under the reporter's typical load (~48 heartbeat turns/day in their OpenClaw setup), two of three hooks failed per turn, silently dropping decision-extraction / handoff-generation / feedback-loop work for the losing subprocesses.

Vault on disk is byte-identical to v0.10.4. No schema migration. No env-var change. No public API change. Pure `bun add -g clawmem` upgrade.

### The fix — one-line ordering swap, applied to two sites

`src/store.ts:initializeDatabase()` (writable init path) and `src/store.ts:createStore()` readonly branch both now set `busy_timeout` as the **first** statement on the connection, before `sqliteVec.load()`, `PRAGMA journal_mode = WAL`, and any DDL. The writable path uses 15000ms during DDL (well within the 30s Stop hook timeout); the terminal `createStore()` statement resets to operational 5000ms (or `opts.busyTimeout`) after DDL completes. The readonly branch is also hardened against the same race — public-API hardening, since no in-tree production caller currently passes `readonly: true`, but the ordering invariant should hold regardless.

The docstring in `initializeDatabase()` carries the rationale durably so a future refactor can't quietly re-introduce the race:

> "busy_timeout is a connection-level setting that only governs *subsequent* statements (default busy handler is NULL → SQLITE_BUSY returns immediately), so it must precede the contending PRAGMAs. 15s is well within the 30s Stop hook timeout. createStore() resets to operational value (5000ms or opts.busyTimeout) after DDL completes."

### Verification

The change set was validated against two turns of GPT-5.5 high-reasoning adversarial code review (cumulative ~401K tokens) under `codex exec`. Turn 1 verdict was APPROVED WITH MODIFICATIONS — zero High, one Medium (soften the readonly-branch comment from "takes a brief write lock" to "can contend when switching/initializing WAL state"), one Low (mention BOTH `agent_end` AND `before_reset` parallel Stop-hook fan-outs). Both modifications applied. Turn 2 cleared verbatim "**Zero remaining findings on the Issue #13 fix. Ship as is. Ready to tag v0.10.5.**" Turn 2 also independently verified the skill-forge mirror byte-identical via `cmp -s` on all four changed files.

Test coverage: 3 new tests in `tests/integration/store-concurrent-init.test.ts` (NEW) + supporting `tests/helpers/concurrent-init-worker.ts` (NEW). Two source-text assertion gates (deterministic — catch the exact regression an accidental re-swap would introduce, anchored on the function body for `initializeDatabase` and on the `// Readonly:` comment marker for the readonly branch) plus one subprocess concurrent-init test (spawns 3 `bun run` worker processes against the same on-disk DB in `mkdtempSync(tmpdir())`, 60s timeout, asserts all 3 exit 0 without `SQLITE_BUSY` or "database is locked" in stderr).

The subprocess test mirrors the actual production scenario more faithfully than an in-process `Promise.all` could — `bun:sqlite` `db.exec` is synchronous, so in-process "concurrent" calls serialize on the JS event loop and do not contend on the SQLite file lock. `:memory:` stores have no file-system lock at all and cannot reproduce this bug — that's why the pre-existing `tests/integration/store.test.ts` (which uses `:memory:` exclusively) missed the regression.

Local run: `bun test tests/integration/store-concurrent-init.test.ts` reports 3 pass / 0 fail (18 expect() calls, 3.01s). `bun test tests/integration/store.test.ts` reports 33 pass / 0 fail (57 expect() calls, 496ms). No regressions.

### Companion housekeeping — `src/openclaw/index.ts` doc-comment line-ref bump

Bundled with the v0.10.5 ship is a doc-only update to `src/openclaw/index.ts` carrying line-ref drift from the OpenClaw upstream-delta survey run on 2026-05-14 (`upstream-delta-survey` skill, main HEAD `5bb23c2f95` → `25eef1203a`, 7091 commits in that window, non-breaking for ClawMem v0.10.x). Four doc-comment occurrences updated:

- `attempt.ts:2610` → `attempt.ts:2973` — `before_prompt_build` await site (twice: backtick docstring at `:41`, inline comment at `:164`)
- `attempt.ts:3379-3402` → `attempt.ts:3870-3892` — `agent_end` fire-and-forget block (twice: backtick docstring at `:40`, inline comment at `:178`)

No runtime change. Standing "doc-line-refs ride the next release" pattern from prior cycles.

### What didn't change

- Retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, OpenClaw plugin registration shape (`kind: memory`), and Hermes plugin contract are all unchanged from v0.10.4.
- §14.3 contextEngine→memory migration block in `CLAUDE.md` / `AGENTS.md` preserved verbatim.
- No public API change; no config change; no env-var change; no schema migration.
- The terminal `PRAGMA busy_timeout = ${opts?.busyTimeout ?? 5000}` at the bottom of `createStore()` is preserved — for the writable branch it resets 15000 → 5000 after DDL; for the readonly branch it's a no-op rewrite to the same value (harmless, intentional simplicity).

### Cross-references

- Issue: https://github.com/yoloshii/ClawMem/issues/13 (@jcgau, first-time contributor)
- Codex review: Turn 1 APPROVED WITH MODIFICATIONS, Turn 2 zero remaining findings
- Parallel Stop-hook fan-out sites covered by this fix: `src/openclaw/engine.ts:449` (`handleAgentEnd`), `src/openclaw/engine.ts:576` (`handleBeforeReset`), `src/hermes/__init__.py:518` (Python thread fan-out)
- Companion 2026-05-14 OpenClaw upstream-survey driving the doc-comment line-ref bump: a local memory note (`memory/openclaw-v2026.4.x-analysis.md`)

---

## v0.10.4 — Profile-aware `setup openclaw` + `--help` short-circuit (issue #11)

v0.10.4 fixes [yoloshii/ClawMem#11](https://github.com/yoloshii/ClawMem/issues/11). Two bugs reported by @elquercarlos:

1. **`clawmem setup openclaw` ignored `OPENCLAW_STATE_DIR` and OpenClaw's `--profile` flag.** Pre-v0.10.4 hardcoded `~/.openclaw/extensions/clawmem` and never consulted env vars or OpenClaw's own destination-resolution logic. Users running OpenClaw with a non-default profile (e.g. `~/.openclaw-dev`) got the plugin installed in the wrong directory, where their active profile couldn't see it.
2. **`clawmem setup openclaw --help` ran setup instead of printing help.** The handler had no argv short-circuit for `--help` / `-h`.

Both bugs close on this release. Vault on disk is byte-identical to v0.10.3. No schema changes, no env-var changes for default-profile users, no retrieval-pipeline or hook changes. Pure `bun update -g clawmem` upgrade.

### `cmdSetupOpenClaw` — three-path install (§28.1)

The setup command now picks one of three paths at runtime:

- **Delegated copy mode (default, OpenClaw CLI on `PATH`).** Spawns `openclaw plugins install <pluginDir> --force`. OpenClaw owns destination resolution (which respects `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, and the `--profile` flag), runs manifest validation + security scans, persists install records, applies slot selection, and refreshes the registry. The plugin is **auto-enabled** by the install — the post-install "Next steps" output no longer prints `openclaw plugins enable clawmem`. `--force` makes the install idempotent across re-runs (OpenClaw's default install mode rejects existing targets).
- **Delegated link mode (`--link` flag, OpenClaw CLI on `PATH`).** Spawns `openclaw plugins install <pluginDir> -l`, which records the source in `plugins.load.paths` — a load-path entry, **not a filesystem symlink**. Discovery uses the recorded load-path entry directly, so the v2026.4.11 symlink-discovery skip does NOT apply here. ClawMem does manual stale-install cleanup before delegating because OpenClaw rejects `--force` with `--link`.
- **Direct-copy fallback (CLI absent).** Falls back to recursive `cpSync` (or filesystem symlink with `--link`) at a destination resolved by a faithful mirror of OpenClaw's `resolveConfigDir`: `OPENCLAW_STATE_DIR` → `OPENCLAW_CONFIG_PATH` (config root = `dirname(file)`) → `OPENCLAW_HOME`/`HOME`/`USERPROFILE`/`os.homedir()`/`cwd` → `~/.openclaw`. The user gets a warning surfacing reduced capability (no manifest validation, no security scan, no install records). Filesystem symlink in the fallback's `--link` path is still subject to OpenClaw v2026.4.11+'s discovery skip — install OpenClaw to get the cleaner delegated behavior.

The faithful-mirror resolver matches OpenClaw exactly, including the asymmetry where `OPENCLAW_STATE_DIR` / `OPENCLAW_CONFIG_PATH` apply only `.trim()` (so `OPENCLAW_STATE_DIR="undefined"` is a literal directory name) while home-resolution env vars filter the literal strings `"undefined"` / `"null"` (matching OpenClaw's `home-dir.ts:normalize`). Diverging here would mean the delegated path and the fallback path install into different locations for the same env, which is exactly the bug class §28.1 set out to fix.

### `--remove` — legacy-compatible uninstall

`clawmem setup openclaw --remove` now tries `openclaw plugins uninstall clawmem --force` first (when the CLI is available) and falls back to manual cleanup at the resolved extensions path. The fallback runs in two cases:

1. CLI uninstall fails (typically because the install was a legacy unmanaged direct-copy from pre-v0.10.4 ClawMem and isn't tracked in OpenClaw's plugin install records). On failure, ClawMem **warns the user** that OpenClaw config and install records may still need manual repair, then runs the manual cleanup. We do not silently mask managed-uninstall failures.
2. CLI uninstall succeeds (managed install). Even on success, ClawMem then checks the exact `extensions/clawmem` path and removes any remaining symlink or directory — a "constrained stale cleanup" that handles the side-by-side case of a managed-link install plus a leftover unmanaged-copy directory from an earlier ClawMem version.

### `--help` / `-h` short-circuit (§28.2)

`cmdSetupOpenClaw` short-circuits `--help` / `-h` at the top of the handler before any spawn or filesystem work and prints the full flag + env-var reference. Documents: `--link` (with separate behavior in delegated load-path mode vs filesystem-symlink fallback), `--remove`, env vars consulted (`OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, `OPENCLAW_HOME`, `HOME`, `USERPROFILE`), and example invocations including the headline `OPENCLAW_STATE_DIR=~/.openclaw-dev clawmem setup openclaw`.

### Verification

The change set was validated against four turns of GPT-5.5 high-reasoning adversarial code review (cumulative ~292K tokens) under `codex exec`. All findings — three HIGH (delegated-install auto-enable messaging, idempotence-via-`--force`, legacy-compatible `--remove`), two MEDIUM (resolver fidelity, real-stub-binary integration tests), two LOW (assertion tightening, main `--help` line) — were addressed before final clearance. The Turn 4 verdict was an explicit "zero remaining concerns, ready to ship v0.10.4."

Test coverage: 8 unit tests (`tests/unit/openclaw-paths.test.ts`) on the resolver helpers, including precedence (`OPENCLAW_STATE_DIR` over `OPENCLAW_CONFIG_PATH`), tilde expansion, `OPENCLAW_HOME` priority, `os.homedir()` failure → cwd fallback, and the asymmetric `"undefined"` / `"null"` literal handling that mirrors OpenClaw exactly. 6 integration tests (`tests/integration/setup-openclaw.integration.test.ts`) exercise the real subprocess boundary via a per-command shell stub on a sandboxed `PATH`: copy mode passes `--force` and not `-l`; link mode passes `-l` and not `--force`; install failure aborts (no silent fallback to direct copy); `--remove` with a managed install runs CLI uninstall AND constrained stale cleanup; `--remove` with a legacy install falls back to manual cleanup with the user-visible warning; CLI absent honors `OPENCLAW_STATE_DIR` in direct-copy mode. Two further integration tests prove the dual next-steps messaging differs between paths and that `--help` short-circuits before the `openclaw --version` probe.

### What didn't change

- Retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, OpenClaw plugin registration shape (`kind: memory`), and Hermes plugin contract are all unchanged.
- The §14.3 contextEngine→memory upgrade migration block is preserved verbatim.
- Plugin source files (`src/openclaw/`) are unchanged. The change is entirely in `cmdSetupOpenClaw` and a new `src/openclaw-paths.ts` helper module.
- Existing regression-gate tests in `tests/unit/openclaw-plugin.test.ts` (84 source-text assertions) all still pass — the Path 3 fallback branch preserves the original next-steps output verbatim.

### Cross-references

- Issue: https://github.com/yoloshii/ClawMem/issues/11 (@elquercarlos)
- BACKLOG: `BACKLOG.md` Source 28 — full scope including the codex-validated implementation plan
- OpenClaw delegation surfaces: `openclaw/src/cli/plugins-install-command.ts:669` (linked-path branch), `openclaw/src/cli/plugins-install-persist.ts:182` (auto-enable + slot selection), `openclaw/src/utils.ts:119` (`resolveConfigDir`)
- Helper module: `src/openclaw-paths.ts` (mirrors OpenClaw's path-resolution semantics for the fallback path)

---

## v0.10.3 — A-MEM parser hardening for noisy llama-server output (PR #7) + batched doc maintenance

v0.10.3 is a small patch release. The retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, OpenClaw plugin registration shape, and Hermes plugin contract are all unchanged from v0.10.2. The release hardens the A-MEM JSON parser against a class of noisy llama-server outputs that v0.10.2 mishandled (parser silently picked an example/schema literal over the real payload, link-generation batches got zeroed when the LLM under-delivered), and bundles four sitting-in-tree doc updates that were waiting for the next release.

Vaults from v0.10.2 are byte-identical at rest. No schema migration. **Default behavior is byte-identical for users whose llama-server outputs were already parsing cleanly** — the parser only changes what it returns on inputs that previously fell through to repair paths or to zeroed link batches. Pure `bun add -g clawmem` upgrade.

### A-MEM parser hardening (PR #7 by @cymkd / Veljko Simakovic)

The pre-PR parser had two real-world failure modes when the llama-server LLM emitted prompt-shaped prose alongside the real payload:

1. **Prose-balanced literal won over the real payload.** When the model echoed phrases like `Return empty array [] if no structured facts found.` before the real fenced JSON answer, the parser locked onto the prose `[]` and returned it as the result. Conversation-synthesis runs that included the actual prompt wording in the assistant context exhibited this regularly. After the fix, the later real payload wins via a precedence order that walks all parseable balanced JSON candidates in source order, prefers payload-cued candidates (`Actual:`, `Result:`, `Final answer:`, `Answer:`), then avoids example-cued (`example`, `e.g.`, `schema`) and inline-prose literals, then falls back to the first candidate. `parseJsonCandidate` now searches forward for a later line-start `[`/`{` when the first balanced candidate sits behind an example cue or at a non-line-start position with no payload cue. `extractJsonFromLLM` tightens its precedence so that outside-of-fences JSON before a preferred `json` fence requires a payload cue rather than winning by virtue of position.
2. **Link-generation under-delivery zeroed the batch.** The pre-PR `generateMemoryLinks` enforced an all-or-nothing completeness gate: if the LLM returned 4 valid links for a 5-neighbor prompt, or repeated a `target_idx`, or referenced an out-of-range index, the entire batch was discarded and `0` links were created. After the fix, partial-valid insertion semantics are restored: a 5-neighbor prompt with 4 valid returned links inserts 4 rows. Duplicate `target_idx` entries are logged (`Skipping duplicate link target N`) and skipped after the first valid link for that neighbor. Out-of-range entries are logged (`Skipping out-of-range link target N`) and skipped instead of aborting already-valid links. The commit message includes the directive "Do not reintroduce all-or-nothing link generation without corpus measurements" to lock the contract.

Item-shape validation in `parseLinkGenerationFromLLM` (`src/amem.ts:55,99`) is unchanged and continues to reject malformed items strictly (missing fields, wrong types, non-finite confidence, bad relation type, non-positive/non-integer `target_idx`) before they reach the insert loop.

The PR went through three adversarial review rounds: Turn 1 surfaced 3 findings (1 HIGH on the prose-precedence behavior + 2 Medium on the under-delivery zeroing path and a sanitization edge), Turn 2 confirmed Findings 2-3 fixed and surfaced 1 HIGH on a regressed prose-fence ordering case + 1 MEDIUM on an un-flagged completeness gate that wasn't parser-level. Turn 3 verified both Turn 2 findings fixed (cymkd ran an independent GPT-5.5 high-reasoning pass before pushing the Turn 2 follow-up commit) and surfaced 2 LOW findings deferred to a future release (see below).

### Two known LOW limitations deferred to v0.10.4+

Both LOWs were surfaced by the Turn 3 GPT-5.5 high-reasoning review pass and are explicit-acceptance candidates per the contributor's own "intentionally broad for this repro; can be tightened later" framing:

1. **Outside-JSON-before-`json`-fence precedence change.** The new `outsidePrecedesPreferredJsonFence` gate causes raw line-start JSON before a non-example `json` fence to lose to the fence. Repro: `[{"key":"real"}]\n` followed by a `json` fence containing `[]` parses as `[]`. Real behavior change from "first raw JSON wins," but the affected pattern is narrow — well-formed raw payload immediately followed by a non-example `json` fence is uncommon in observed llama-server output, and the broader fix the gate enables (the prose-before-fence repro above) is the more frequent failure mode.
2. **`schema` cue breadth.** `hasExampleCueBefore` recognizes `schema` alongside `example` and `e.g.` to fix the reported `Schema: {...}\n[{...real...}]` repro, but the substring match is broad enough to suppress real fenced payloads following phrases like `Schema validation result:`. A tighter `schema:` / `json schema:` boundary regex would close the false-positive without losing the original repro coverage.

Both will be addressed in the next release with measurement-backed fixes — either tightening the heuristics with a corpus-measurement pass over real llama-server output, or accepting them with regression tests locking in the new contract. That decision belongs with the data, not this PR.

### Batched doc maintenance (rides this release per option-(a) standing direction)

Four user-facing doc updates that accumulated in the working tree across the v0.10.2 → v0.10.3 window, all from in-session OpenClaw delta surveys:

- **`src/openclaw/index.ts` line-ref drift** (cosmetic, no behavior change). OpenClaw advanced from v2026.4.21 to HEAD `1f724bc50b` (2026-05-04, post-v2026.4.26 untagged) across two consecutive surveys. `attempt.ts` was reorganized under `src/agents/pi-embedded-runner/run/` as part of a runner refactor; line refs in our doc-comment correctness contracts shifted twice: `before_prompt_build` await context `attempt.ts:1873` → `:2294` → `:2610`; `agent_end` fire-and-forget block `attempt.ts:2470-2496` → `:3023-3048` → `:3379-3402`. Both await/fire-and-forget contracts hold across both bumps; only line numbers shifted. 4 occurrences updated in the file header docstring and the `before_prompt_build` / `agent_end` handler comments.
- **`README.md`, `CLAUDE.md`, `AGENTS.md`, `SKILL.md` — 30s `agent_end` void-hook timeout disclosure.** OpenClaw v2026.4.26 (commit `4d4c7c8ab3`) introduced `DEFAULT_VOID_HOOK_TIMEOUT_MS_BY_HOOK = { agent_end: 30_000 }` in `src/plugins/hooks.ts`. A timed-out handler is logged ("timed out after 30000ms") and the runner continues, but the plugin's underlying work is not cancelled. ClawMem's `agent_end` runs decision-extractor + handoff-generator + feedback-loop; warm-cache postrun is well under 30s, but cold-start indexing or LLM stalls could approach this. The disclosure is operational, not behavioral — it doesn't change what ClawMem does, only adds a log warning above the 30s threshold for users with cold-start scenarios that exceed it. Single-sentence insertion in each doc, adapted to surrounding tone, fail-open framing emphasized. CLAUDE.md and AGENTS.md remain byte-identical post-edit.

Per the option-(a) standing direction these doc updates do not justify a release on their own; they ride PR #7 which is the next real-functionality release.

### External credit

- **Veljko Simakovic / @cymkd** — opened yoloshii/ClawMem#7 with the four-commit progressive parser hardening (initial parse robustness, object-wrapped result handling, prose-vs-payload preservation, and the Turn 2 follow-up that fixed the regressed prose-fence ordering and removed the un-flagged completeness gate). The PR went through three adversarial review rounds (gpt-5.4 high reasoning Turns 1-2, gpt-5.5 high reasoning Turn 3); the contributor independently ran a gpt-5.5 high-reasoning pass on his own diff before pushing the Turn 2 follow-up, which surfaced and fixed several edge cases before they hit our review queue. Cross-validated against `tests/unit/amem.test.ts` + `tests/unit/conversation-synthesis.test.ts` + `tests/integration/conversation-synthesis-two-pass.integration.test.ts` (107 pass / 0 fail / 220 expect() calls, was 102 pre-PR; +5 new regression tests). Two Turn 3 LOW findings were explicitly deferred to the next release rather than chasing a fifth round, in line with cymkd's own forward-looking framing on the schema cue breadth.

### Test coverage

PR #7 adds five new regression tests in `tests/unit/amem.test.ts` covering: prose `[]` before a fenced real payload, the actual conversation-synthesis prompt wording echoed before a fenced payload, prose schema object before a later real raw array, `parseLinkGenerationFromLLM` parsing the later real link array instead of the schema object, and `generateMemoryLinks` inserting a valid partial batch while skipping duplicate/out-of-range targets.

Targeted suite: **107 pass / 0 fail / 220 expect() calls** across the three test files (was 102 pre-PR; +5 new tests).

---

## v0.10.2 — Configurable remote LLM endpoints + doc maintenance

v0.10.2 is a small patch release. The retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, and OpenClaw plugin registration shape are all unchanged from v0.10.0/v0.10.1. The release adds three opt-in env vars for users running ClawMem against OpenAI-compatible remote LLM proxies, fixes a `/v1` URL-doubling edge case in the remote LLM transport, and applies two small doc updates that were sitting in the working tree.

Vaults from v0.10.1 are byte-identical at rest. No schema migration. **Default behavior is byte-identical for users with no new env vars set** — same hard-coded `qwen3` model, same `/no_think` suffix, same request body field order, same `http://localhost:8089/v1/chat/completions` URL. Pure `git pull` upgrade.

### Configurable remote LLM endpoints (PR #8 by @DrJsPBs)

The remote LLM transport in `src/llm.ts` previously hard-coded `model: "qwen3"` and the `/no_think` prompt suffix in the `/v1/chat/completions` request body. That worked for the QMD native combo (qmd-query-expansion-1.7B on `:8089` via `llama-server`) but blocked anyone wanting to point ClawMem at an OpenAI-compatible proxy with a different model name or at a non-Qwen endpoint that treats `/no_think` as literal prompt text. v0.10.2 adds three opt-in env vars to make all three knobs user-configurable while preserving the existing defaults exactly:

| Env var | Default | Effect |
|---|---|---|
| `CLAWMEM_LLM_MODEL` | `qwen3` | Model name sent in the request body. Override for OpenAI-compatible proxies (e.g. `gpt-5.4-mini`). |
| `CLAWMEM_LLM_REASONING_EFFORT` | (unset, field omitted) | Optional top-level `reasoning_effort` field for Chat Completions endpoints that support it. Validated against the enum `none / minimal / low / medium / high / xhigh`; unsupported values log a warning and are ignored. Leave unset for llama-server / vLLM unless your serving stack explicitly accepts the field. |
| `CLAWMEM_LLM_NO_THINK` | `true` | Append `/no_think` to remote prompts. Set `false` for standard OpenAI models and other endpoints that reject or treat the Qwen-style suffix as literal prompt text. |

The settings are threaded through both plugin layers:

- **OpenClaw plugin** — `src/openclaw/openclaw.plugin.json` exposes `gpuLlmModel`, `gpuLlmReasoningEffort` (with the same enum constraint), and `gpuLlmNoThink` config keys. `src/openclaw/index.ts` maps each to the corresponding `CLAWMEM_LLM_*` env var only when the user explicitly set it (so unset config falls through to the runtime default rather than overriding it with an empty string).
- **Hermes plugin** — `src/hermes/__init__.py` adds the three keys to its `get_config_schema()` (all `secret: False`) and to the env-passthrough tuple in `initialize()`. The module docstring lists them alongside the existing `CLAWMEM_LLM_URL`.

#### `/v1` URL doubling fix

The pre-PR transport posted to `${remoteLlmUrl}/v1/chat/completions` unconditionally. If a user set `CLAWMEM_LLM_URL=https://api.example.com/v1` (a common shape for OpenAI-compatible proxies that document their base URL with `/v1` already included), the request went to `https://api.example.com/v1/v1/chat/completions` and 404'd. v0.10.2 introduces `buildRemoteChatCompletionsUrl()` which strips trailing slashes, detects an existing `/v1` suffix, and only appends `/chat/completions` in that case. All four shapes now resolve correctly: `http://host`, `http://host/`, `http://host/v1`, `http://host/v1/`.

#### Validation centralization

`normalizeRemoteLlmReasoningEffort()` is now the single normalization point for the reasoning-effort value. Previously the env-bootstrap path did its own `.trim().toLowerCase() + Set check` and the constructor did nothing — so a direct caller passing `LlamaCpp({remoteLlmReasoningEffort: "  HIGH  "})` would have posted `"reasoning_effort":"  HIGH  "` to the endpoint while the env path correctly normalized it to `"high"`. The constructor now calls the helper for both paths, so env and direct config behave identically. `CLAWMEM_LLM_MODEL` is also trimmed at both surfaces (defense-in-depth — whitespace-padded values from `.env`-style configs no longer post `"model":" gpt-5.4-mini "`).

### Doc maintenance

Two small doc changes that were sitting in the working tree from the v2026.4.18 / v2026.4.16-920 changelog surveys ride this release:

- **`docs/guides/hermes-plugin.md`** — preventive warning added to the Install section: do NOT add `clawmem` to `plugins.enabled` in `~/.hermes/config.yaml`. Hermes #11xxx onwards made all general plugins opt-in by default; `plugins.enabled` is the general-plugin opt-in roster, not the memory-provider activation channel. Memory providers are activated via `memory.provider: clawmem`, completely separate from the general plugin loader. Adding `clawmem` to `plugins.enabled` would cause the general loader to import it as a `kind: standalone` plugin and call `register(ctx)` against the general `PluginContext` — which doesn't expose `register_memory_provider`, so the import errors and a warning gets logged. Harmless but noisy. The warning heads off the easy mistake for users reading the install path docs literally and conflating the two settings.
- **`src/openclaw/index.ts`** — cosmetic line-ref drift fix in the file-header docstring and correctness-contract comments. OpenClaw's `before_prompt_build` is still awaited at `attempt.ts:1873` (was `:1642` at v2026.4.18 cutoff); `agent_end` is still fire-and-forget at `attempt.ts:2470-2496` (was `:2198-2224`). No semantic change — the await/fire-and-forget contracts hold; only the line numbers in our reference comments shifted.

### External credit

- **@DrJsPBs / @DrJLabs** — opened yoloshii/ClawMem#8 with the configurable remote LLM env vars, the OpenClaw + Hermes plumbing, the `/v1` URL doubling fix, the validation centralization, and 5 new contract tests covering whitespace handling, URL normalization, env-vs-direct config consistency, and the byte-identical default-preservation contract. The PR went through two adversarial review rounds (gpt-5.4 high reasoning each side); the contributor independently identified and folded in fork-review extras (the `/v1` fix being the standout) within the same PR scope. Cross-validated in their downstream `DrJLabs/ClawMem` fork before opening upstream — exactly the integration discipline the v0.7.x community-contributor track has been rewarding.

### Test coverage

PR #8 adds three new test files:

- `tests/unit/llm-remote-config.test.ts` (new) — the contract tests for the new env vars and the `/v1` URL builder
- `tests/unit/hermes-plugin.test.ts` (new) — covers the schema additions
- `tests/unit/openclaw-plugin.test.ts` extended — covers the env-mapping consistency

Targeted suite: **97 pass / 0 fail / 171 expect() calls** across the three files (was 92 pre-PR; +5 new tests).

---

## v0.10.1 — Hermes agent_context isolation + OpenClaw v2026.4.18 / Hermes v2026.4.16+ doc maintenance

v0.10.1 is a small patch release. The retrieval pipeline, composite scoring, vault format, hook set, agent tool surface, and OpenClaw plugin registration shape are all unchanged from v0.10.0. The release covers two upstream changelog reviews against the OpenClaw and Hermes runtimes ClawMem integrates with — neither produced any breaking changes — plus one correctness fix in the Hermes plugin and a small set of doc updates that keep the public-facing surfaces aligned with the runtimes users are actually running.

Vaults from v0.10.0 are byte-identical at rest. No schema migration, no new env vars, no new dependencies. Pure `git pull` upgrade for Claude Code users; `clawmem setup openclaw` re-run is optional (no plugin code changes that affect runtime behavior); Hermes users on a non-primary `agent_context` (subagent, cron, flush) get a quiet correctness improvement.

### Hermes Agent — `agent_context` isolation in `src/hermes/__init__.py`

Hermes's `MemoryProvider` ABC docstring is explicit: *"Providers should skip writes for non-primary contexts (cron system prompts would corrupt user representations)."* Hermes's `run_agent.py` passes an `agent_context` kwarg to every `MemoryProvider.initialize()` call with one of `"primary"`, `"subagent"`, `"cron"`, or `"flush"`. Pre-v0.10.1 the ClawMem plugin absorbed the kwarg via `**kwargs` and ran the full lifecycle for every context — including writing transcript turns and running decision-extractor / handoff-generator / feedback-loop / precompact-extract on cron and subagent passes. The vault's `saveMemory` dedup limited the blast radius, but the cleaner answer is the one the ABC asks for.

v0.10.1 honours the contract. The plugin now reads `agent_context` in `initialize()` and gates only the **write-side** surfaces; the **read-side** surfaces still run for every context so non-primary agents continue to benefit from retrieval:

| Surface | Direction | `agent_context != "primary"` |
|---|---|---|
| `session-bootstrap` (in `initialize`) | Read | Runs |
| `prefetch()` / `queue_prefetch()` (`context-surfacing`) | Read | Runs |
| `system_prompt_block()` | Read | Runs |
| Agent tools (REST: `clawmem_retrieve` etc.) | Read | Runs |
| `sync_turn()` (transcript append) | Write | **Suppressed** |
| `on_session_end()` (extraction trio) | Write | **Suppressed** |
| `on_pre_compress()` (precompact-extract) | Write | **Suppressed** |

When the active context is non-primary, `initialize()` logs a single info-level line for operator visibility:

```
clawmem: agent_context=cron — reads enabled, writes suppressed
```

Net effect: subagents and cron agents read the vault as before; they no longer write back into it. For installs that run only `agent_context="primary"` (the default for interactive CLI / Telegram / Discord platforms), behavior is unchanged.

### Hermes Agent — preferred install path now `$HERMES_HOME/plugins/clawmem/`

Hermes #10529 (in v2026.4.13+) added user-plugin discovery: `plugins/memory/__init__.py` now scans `$HERMES_HOME/plugins/<name>/` in addition to the bundled `hermes-agent/plugins/memory/<name>/`. Both paths still work; the user-plugin path is preferred because it survives `git pull` of hermes-agent and avoids the dual-registration trap that previously caused duplicate tool names with strict providers. Discovery heuristic = grep `__init__.py` for `register_memory_provider` or `MemoryProvider`; both already present in `src/hermes/__init__.py`. `README.md` Install + Setup blocks, `docs/guides/hermes-plugin.md`, `CLAUDE.md`, `AGENTS.md`, and `SKILL.md` now lead with the user-plugin path and document the bundled path as a still-supported alternative.

### OpenClaw v2026.4.18 — three relevant changes (all compatible)

A v2026.4.11 → v2026.4.18 changelog survey (1,794 commits) ran against ClawMem v0.10.0's plugin. Verdict: no breaking changes. Three changes touch surfaces ClawMem consumes; all are documented in this release:

- **Synchronous `register()` enforcement (`2a283e87a7`, in `v2026.4.19-beta.1`).** OpenClaw now throws `"plugin register must be synchronous"` if a plugin's `register()` returns a Promise. ClawMem's `register(api)` in `src/openclaw/index.ts` is and always has been synchronous (no `async`, no top-level `await`, returns void) — every `await` lives inside per-event handlers, never in registration itself. Companion change: register failures now atomically roll back side effects, so any future throw inside `register()` will leave OpenClaw in a clean state. The constraint is now documented as a load-bearing invariant in `CLAUDE.md` / `AGENTS.md`.
- **`memory-core` dreaming sidecar coexistence (`5fde14b844`, #65411, in v2026.4.18).** When ClawMem owns the `memory` slot AND `plugins.entries.memory-core.config.dreaming.enabled = true`, OpenClaw now loads `memory-core`'s dreaming engine alongside ClawMem instead of unloading it entirely. Two valid configurations: ClawMem-only (default after `openclaw plugins enable clawmem`, with `dreaming.enabled = false`) or ClawMem + dreaming sidecar (opt-in, set `dreaming.enabled = true`). Documented in `docs/guides/openclaw-plugin.md` (new "Coexistence with memory-core dreaming sidecar" section), `README.md`, `CLAUDE.md`, `AGENTS.md`, `SKILL.md`.
- **`attempt.ts` line drift.** OpenClaw's `before_prompt_build` is still awaited; `agent_end` is still fire-and-forget. Their line numbers shifted between v2026.4.11 and v2026.4.18 (`:1661 → :1642` and `:2226-2249 → :2198-2224`). The four references in `src/openclaw/index.ts` (file docstring + correctness-contract comments) were updated accordingly. No semantic change.

### `on_memory_write` deliberately not opted into

Hermes #10507 added an `on_memory_write` bridge to the sequential tool execution path; the commit message names ClawMem as a beneficiary. v0.10.1 deliberately stays opted out. ClawMem's filesystem watcher already indexes Hermes's `MEMORY.md` / `USER.md` if those files live under a configured collection — layering an `on_memory_write` shell-out on top duplicates filesystem watching and introduces a remove-semantics mismatch (a hook event saying "this entry was removed" cannot be cleanly translated into ClawMem's content-addressed vault). The `docs/guides/hermes-plugin.md` lifecycle table now documents this rationale instead of the prior "future" framing.

### v0.8.4 retroactive credit

`### External credit` subsection added to v0.8.4 in this file naming `@saschabuehrle` (Lemony.ai founder) for PR #6 (`fix/issue-5`). The PR was closed-as-superseded on 2026-04-11 because v0.8.4 ended up shipping the broader auto-install fix, but the gateway-restart-before-slot-assignment insight is preserved verbatim in v0.8.4's printed next-steps and the code comment that documents the constraint. Matches the v0.10.0 `### External credit` precedent set for `@withx`. The credit landed in the working tree before the v0.10.1 cut and rides this release.

### Test coverage

No new tests in v0.10.1 — the `agent_context` guard's behavior is observable only against a live Hermes runtime, and the rest of the release is documentation. Full v0.10.0 baseline holds: 1204 pass / 0 fail, 2339 expect() calls across 66 test files.

---

## v0.10.0 — OpenClaw Pure-Memory Migration (§14.3) + v2026.4.11 Packaging Fix

v0.10.0 is the OpenClaw pure-memory migration. ClawMem's OpenClaw plugin is no longer a `kind: context-engine` plugin wrapping a `ClawMemContextEngine` class. It is a `kind: memory` plugin that wires every lifecycle event (`before_prompt_build`, `agent_end`, `before_compaction`, `session_start`) through OpenClaw's plugin-hook bus directly. This matches the direction OpenClaw's own `context-engine` slot has taken since v2026.4.x (narrowed to runtime compaction) and moves ClawMem to the slot it was always logically targeting: the exclusive `memory` slot, alongside `memory-core` and `memory-lancedb` (which it automatically displaces when enabled).

### Why this matters — dual plugin surfaces across OpenClaw and Hermes

Over the last year, the OpenClaw and Hermes maintainers independently converged on the same architectural split: agent runtimes expose **two** distinct plugin surfaces, one for **memory** (persistent, cross-session, retrieval-first) and one for **context engines** (in-session, lossless or lossy compression, compaction-first). Hermes shipped its `MemoryProvider` ABC from the start, and ClawMem has always been plugged in there correctly — as a memory provider. OpenClaw's plugin kind vocabulary took longer to stabilize, with `context-engine` originally broad enough to accommodate both roles, then narrowing through v2026.4.x to what it is today: runtime compaction / compression specifically.

Under the stabilized definition, **ClawMem is a memory layer, not a context engine.** A memory layer maintains a durable index of prior sessions, decisions, and knowledge and serves them back into new conversations via retrieval. A context engine reshapes the live session window: compressing old turns, summarizing transcripts, handing off between models. These are different jobs on different time axes. Calling ClawMem a "context engine" was accurate for the ClawMem-as-OpenClaw-plugin wiring pre-v0.10.0 only because no other slot existed yet. Post-v0.10.0 it is misleading in both directions: it mislabels what ClawMem does, and it **blocks OpenClaw users from pairing ClawMem with a genuine context-engine plugin** (e.g. an LCM-compression plugin like `lossless-claw`) because the two would fight over the same slot.

On v0.10.0, OpenClaw users get the same composability Hermes users have had all along:

- **Memory slot:** `clawmem` — cross-session retrieval, knowledge graph, decision extraction, the 5 agent tools
- **Context-engine slot:** free for an LCM/compression plugin that runs inside the live session window (e.g. `lossless-claw`)

Both can be enabled at the same time. They do not overlap. The memory slot is about what you knew yesterday; the context-engine slot is about what fits in today's prompt. This is the end state the OpenClaw maintainers have been steering toward for several releases, and v0.10.0 is ClawMem moving to the seat that was prepared for it. For Hermes users nothing changes — ClawMem has always been correctly integrated as a memory provider there.

### What is unchanged

The retrieval pipeline, composite scoring, profiles, vault format, hook set, `<vault-context>` output, and the 5 registered agent tools are **unchanged**. No schema migration, no new env vars, no new dependencies. The vault on disk is byte-identical to v0.9.0. Claude Code users who do not run OpenClaw can upgrade with no action beyond `git pull`.

v0.10.0 also fixes a packaging bug that surfaced when OpenClaw shipped v2026.4.11. The new discovery path (`readdirSync({ withFileTypes: true })` + `dirent.isDirectory()`) started silently skipping ClawMem's symlinked plugin directory. Diagnosis, confirmation via an external user on yoloshii/ClawMem#5, and the complete fix (discovery manifest + copy-not-symlink install) are all in this release.

### §14.3 — Pure-memory plugin registration

- **Plugin kind changes from `context-engine` to `memory`.** The adapter in `src/openclaw/` registers as `kind: memory`. OpenClaw's exclusive `memory` slot now holds `clawmem` (via `openclaw plugins enable clawmem`, which also disables any competing memory plugin in the same step). The older `plugins.slots.contextEngine: "clawmem"` pattern no longer applies — v0.10.0 does not occupy that slot.
- **`ClawMemContextEngine` class removed.** Every lifecycle surface the plugin needs — prompt injection, post-turn extraction, pre-compaction state capture, session bootstrap — is now a plain `PluginHookName` handler on the plugin-hook bus. `before_prompt_build` is the **load-bearing** path: it runs prompt-aware retrieval (context-surfacing every turn + cached bootstrap context on first turn) AND runs `precompact-extract` synchronously when token usage approaches the compaction threshold, so state is captured before the LLM call that could trigger compaction on this turn (no race with the compactor). `agent_end` runs decision-extractor + handoff-generator + feedback-loop in parallel (fire-and-forget at OpenClaw's call site). `before_compaction` is a **defense-in-depth fallback only** — fire-and-forget, races the compactor, exists solely to catch the rare case where `before_prompt_build`'s proximity heuristic missed a sudden token-count jump; it forces the precompact regardless of proximity since by the time it runs compaction is already in motion. `session_start` registers the session and caches the bootstrap context for first-turn injection. This is a strict improvement over v0.3.0's shape, where the pre-emptive extraction happened inside `ContextEngine.compact()` via `delegateCompactionToRuntime()` — the v0.10.0 wiring moves the extraction up the stack into `before_prompt_build` where it has a real pre-LLM hook to await on.
- **Behavior is identical from the agent's point of view.** The `<vault-context>` block is byte-equivalent to v0.9.0 on the same vault with the same prompt. This is a packaging and registration change, not a behavioral one. The pure-memory shape is the architecturally correct home for what ClawMem has always done — the old `context-engine` shape was load-bearing on an OpenClaw version that narrowed out from under us.

### v2026.4.11 packaging fix (external report → yoloshii/ClawMem#5)

The packaging fix is co-resident with §14.3 because they are both in the same file and both required for v0.10.0 to run on the current OpenClaw release. The symptom was reported externally by @withx on a fresh install of OpenClaw v2026.4.11 + ClawMem — the plugin looked installed to every CLI command but never registered at runtime.

- **`src/openclaw/package.json` is the new discovery manifest.** OpenClaw v2026.4.11's `discoverInDirectory` reads `package.json` and checks for the `openclaw.extensions: ["./index.ts"]` field before descending into a candidate plugin directory. Pre-v0.10.0 ClawMem shipped `openclaw.plugin.json` as the only manifest. That file is still shipped and still parsed at runtime, but it is not enough on its own for discovery on v2026.4.11+ — the plugin directory is silently skipped. v0.10.0 adds `package.json` to the plugin source tree and `clawmem setup openclaw` now verifies it is present before copying.
- **`clawmem setup openclaw` defaults to recursive copy, not symlink.** OpenClaw v2026.4.11's discoverer walks the extensions directory with `readdirSync({ withFileTypes: true })` and uses `dirent.isDirectory()` to decide which entries to descend into. Symlinks to directories report `isDirectory() === false` on that API shape, so a symlinked plugin is silently skipped during discovery and never registers. Every ClawMem release since the OpenClaw plugin was introduced shipped a symlinked install — it worked on OpenClaw v2026.3.x but stopped working on v2026.4.11. `cmdSetupOpenClaw` now runs `cpSync(..., { recursive: true, dereference: true })` to install the plugin as a real directory. A new `--link` opt-in flag preserves the old symlink behavior for local dev workflows and for older OpenClaw versions, with a warning that v2026.4.11+ discovery will skip the symlink.
- **Next-steps output uses `openclaw plugins enable clawmem`.** The setup command now prints `openclaw plugins enable clawmem` instead of `openclaw config set plugins.slots.memory clawmem`. The `enable` verb pre-validates that the plugin is in the discovered registry (so it only runs on a successful copy), switches the exclusive `memory` slot, and disables the previous occupant (`memory-core`, `memory-lancedb`) in a single command. The older `config set` pattern failed silently on v2026.4.11 because the slot validator rejected a plugin id that had not been discovered first.
- **Multi-user ownership gotcha is documented.** OpenClaw v2026.4.11 enforces that plugin directories be owned by the current runtime user or root, rejecting foreign-owned directories with `suspicious ownership (uid=X, expected uid=Y or root)`. This is a security feature (it prevents a gateway running as a privileged system user from loading code a less-privileged user dropped into its extensions directory). On single-user installs where the gateway runs as your own user account, the ownership check passes automatically. On deployments where the gateway runs as a dedicated system user (e.g. `openclaw`) different from the installer user (e.g. `deploy-user`), you must `sudo chown -R <gateway-user>:<gateway-group> ~/.openclaw/extensions/clawmem` after running setup. Documented in `docs/guides/openclaw-plugin.md` Install section and `docs/troubleshooting.md` OpenClaw section.

### Test coverage

+2 regression gates on top of the v0.9.0 test baseline, locking in the v2026.4.11 packaging fix:

- `tests/unit/openclaw-plugin.test.ts::cmdSetupOpenClaw defaults to copy mode (v2026.4.11+ compat)` — asserts the `cpSync(pluginDir, linkPath, ...)` call exists in `cmdSetupOpenClaw` and the `--link` opt-in is parsed via `args.includes("--link")`. If a future edit flips the default back to symlink without also updating the assertion, the test fails loudly.
- `tests/unit/openclaw-plugin.test.ts::src/openclaw/package.json declares openclaw.extensions (v2026.4.11+ discovery gate)` — reads `src/openclaw/package.json`, asserts `type === "module"` and `openclaw.extensions` is an array containing `"./index.ts"`. If the manifest is ever deleted or reshaped without updating this test, the suite fails before the change reaches release.

Public test suite: **1105 → 1107, zero regressions.** The one pre-existing assertion in the `Shipping Condition 2 — setup-time migration text is present` suite was updated from `"plugins.slots.memory clawmem"` to `"openclaw plugins enable clawmem"` to match the new next-steps output shape.

### Multi-user end-to-end validation

Captured on a representative multi-user install (OpenClaw gateway runs as system user `openclaw`, ClawMem installed by a separate admin user):

```
[plugins] clawmem: plugin registered (kind=memory, bin=/home/<user>/clawmem/bin/clawmem, profile=balanced, budget=800)
[plugins] clawmem: registered 5 agent tools
[gateway] ready (7 plugins: acpx, browser, clawmem, device-pair, phone-control, talk-voice, telegram; 11.3s)
```

The runtime registration log line explicitly emits `kind=memory`, which is the §14.3 change proving the new registration path is live. The `clawmem` entry appears in the gateway ready line alongside the stock plugins, proving the packaging fix clears v2026.4.11's discovery gate. The multi-user ownership check (`suspicious ownership (uid=1001, expected uid=997 or root)`) reproduced and cleared after `sudo chown -R openclaw:openclaw ~/.openclaw/extensions/clawmem`, which is now a documented step in `docs/guides/openclaw-plugin.md` for multi-user deployments.

### Codex review

GPT 5.4 High, session `019d72d5` (continues the session chain used from v0.7.1 through v0.9.0, now cumulative across 20+ turns). The §14.3 implementation reached zero remaining findings before the v2026.4.11 packaging gap was discovered. Codex was re-engaged with the packaging compat delta (new `package.json`, copy-default `cmdSetupOpenClaw`, next-steps rewrite, +2 regression gates, multi-user e2e evidence) for a final pre-ship pass, same session.

### External credit

- **@withx** — reported the OpenClaw v2026.4.11 incompatibility on yoloshii/ClawMem#5 and confirmed the runtime symptom on a fresh install that did not share any state with the development machines. The external reproduction is what made it clear this was a clean packaging gap, not a machine-specific config drift.

### Upgrading from v0.9.0

v0.10.0 is **drop-in safe for Claude Code users**: `cd ~/clawmem && git pull && systemctl --user restart clawmem-watcher.service`. Nothing on the retrieval path changed.

**OpenClaw users** must also re-run `clawmem setup openclaw` (to switch the extensions dir from symlink to recursive copy), chown the new directory to the gateway user on multi-user installs, and restart the gateway. The full step-by-step is in [docs/guides/upgrading.md](docs/guides/upgrading.md#v090--v0100). **Upgrade OpenClaw to v2026.4.11+ first** — v0.10.0's setup and discovery behavior depend on v2026.4.11's new plugin discovery contract.

---

## v0.9.0 — `<vault-facts>` KG Injection + Session-Scoped Focus Topic Boost

Two context-surfacing upgrades. §11.1 adds a `<vault-facts>` SPO-triple injection block inside `<vault-context>` so the model gets structured "what is currently true about the entities in this prompt" alongside the existing `<facts>` (surfaced documents) and `<relationships>` (memory-graph edges) blocks. §11.4 adds a per-session topic steering lever (`clawmem focus set "<topic>" --session-id <id>`) that biases retrieval toward a declared topic for the duration of a working session without mutating any persisted state. Both changes live exclusively on the read path and are fail-open — the baseline pre-v0.9.0 `<vault-context>` shape is byte-identical when the new stages don't fire, and every downstream stage (threshold, diversification, token budget, injection) is unchanged. v0.8.5 was the last feature release; v0.9.0 is **drop-in safe**: one idempotent expression-index migration, no breaking API changes, no required reindex/embed, no schema rewrites.

### §11.1 — `<vault-facts>` knowledge-graph injection

- **Three-path prompt-only entity extraction** — the seed set for `<vault-facts>` comes from the raw prompt ONLY, via three independent paths: (a) a canonical `vault:type:slug` regex (e.g. `default:project:clawmem`), (b) proper-noun extraction validated via exact-match `resolveEntityTypeExact` that skips ambiguous names resolving to multiple types, and (c) a longer-first n-gram scan (3-gram > 2-gram > 1-gram, cased + lowercased) for technical vocabulary like `vector-store`, `oauth2`, `gpu node`. Prompt-only is a HARD CONSTRAINT — entity seeds never come from `surfacedDocs[i].body` or any retrieval-phase field, so a topic-boosted off-topic doc from §11.4 cannot pollute the facts block with facts about unrelated entities.
- **Validate-then-count candidate ordering (Codex §11.1 Turn 5 invariant)** — per-path, candidates are validated against the entity index BEFORE counting against the 100-candidate cap. Without this ordering, a long prompt dominated by unvalidated capitalized noise (path b raw extraction) would starve the lowercase/hyphenated n-gram lane (path c) and the technical-vocabulary recall would silently drop. The cap also preserves prompt order as a tiebreaker so the first mentioned entities win under pressure.
- **Cross-path entity-id dedup + longer-n-gram tie-breaker** — if the same entity resolves via multiple paths (e.g. "ClawMem" as a proper noun AND "clawmem" as a 1-gram), the cross-path dedup collapses it to one `entity_id` and the sourcePath from the first-matching path wins. For n-gram ties, longer n-grams outrank shorter ones (`vector-store` as a 1-gram compound beats `vector` + `store` as separate tokens).
- **Cross-entity triple dedup (Codex §11.1 Turn 1 fix)** — when both endpoints of a triple are seeded from the prompt (e.g. the prompt mentions both `ClawMem` and `Bun`, and the graph has `ClawMem depends_on Bun`), `store.queryEntityTriples` returns the triple from both sides (outgoing from ClawMem, incoming to Bun). `buildVaultFactsBlock` now dedupes by a stable `${subject}\u0000${predicate}\u0000${object}` key before budgeting so the same fact isn't emitted twice and budget isn't spent twice. Per-entity `maxTriplesPerEntity` cap still applies BEFORE dedup (anti-monopoly is enforced per entity first, then dedup collapses cross-entity duplicates).
- **Profile-gated `factsTokens` sub-budget** — a new `ProfileConfig.factsTokens` field gives `<vault-facts>` a dedicated token allowance that cannot steal from the existing `<facts>` / `<relationships>` budget. `speed`=0 disables the stage entirely (zero overhead on the fast profile). `balanced`=200 tokens (~50 triples at default 4-char/token estimate). `deep`=250 tokens. Truncation always at the triple boundary, never mid-triple, never emits an empty block. If `OVERHEAD >= budgetTokens` the block is dropped — established blocks take priority.
- **Schema migration — `idx_entity_nodes_lower_name`** — `store.ts` adds `CREATE INDEX IF NOT EXISTS idx_entity_nodes_lower_name ON entity_nodes(LOWER(name), vault)` on first open. This expression index backs the new `batchLookupNames` query (`WHERE LOWER(name) IN (...) AND vault = ?`) which would otherwise degenerate to a full scan on large vaults. Idempotent, runs once, harmless if the binary is later rolled back to v0.8.5 (SQLite ignores the unused index).
- **Fail-open at every stage** — empty entity set → skip the stage (caller gets unchanged `vaultInner`). Per-entity `queryTriples` throw → skip that entity and continue. Budget too small for even one triple → drop the whole block. Any exception inside the `if (profile.factsTokens > 0) { try { ... } catch {} }` wrapper → degraded vault behaves identically to pre-§11.1. The baseline `<vault-context>` is always recoverable.

### §11.4 — Session-scoped focus topic boost

- **`clawmem focus set / show / clear` CLI** — three new subcommands write/read/delete a per-session focus file at `~/.cache/clawmem/sessions/<session_id>.focus` (1024-byte cap, UTF-8, plain text). Session ID is resolved from `--session-id <id>`, then `CLAUDE_SESSION_ID` (Claude Code exposes this natively), then `CLAWMEM_SESSION_ID`. The focus file IS the primary signal read by `context-surfacing` — `CLAWMEM_SESSION_FOCUS` env var is a debug-only override that is NOT session-scoped and should not be used in multi-session deployments. `CLAWMEM_FOCUS_ROOT` env override is supported for hermetic testing.
- **Intent-threaded retrieval** — when a focus topic is resolved, `context-surfacing` threads it as the `intent` parameter to `expandQuery` + `rerank` + `extractSnippet`. This is the existing query-time intent lever (already Codex-approved in the query pipeline), so the topic steers query expansion variants, reranker priority, and snippet-extraction sentence selection along the same code paths as a manually-provided `intent` on an MCP `query()` call.
- **Post-composite-score topic boost** — after `applyCompositeScoring` and BEFORE the adaptive threshold filter + memory-type diversification stages, docs matching ALL tokens of the focus topic (bag-of-words against title/path/body[:800], case-insensitive) get a 1.4× multiplier on `compositeScore`. Non-matching docs get a 0.75× demote (clamped at a 0.5 floor via `Math.max(demoteFactor, 0.5)`). The boost fires per-result and re-sorts the scored set, so matching docs rise and non-matching docs drop but stay eligible if they would have made the threshold without the demote.
- **Zero-match NO-OP fail-open contract (Codex §11.4 Turn 1 fix)** — if zero docs in the scored result set match the topic, `applyTopicBoost(...)` early-returns without mutating `compositeScore`. Without this short-circuit, uniformly demoting every non-matching doc would push borderline docs below the downstream adaptive threshold and silently shrink the result set compared to the no-topic baseline — a direct regression against the approved §11.4 spec ("topic set + zero matching docs → proceed with the normal results"). The fix pre-computes a per-result match flag array in a single pass, checks `if (!anyMatch) return scored`, and only enters the mutation loop when at least one match exists.
- **Session isolation — no SQLite writes** — the focus file is scoped by `sessionId`, never writes to SQLite, never mutates `confidence` / `status` / `snoozed_until` / `archived_at` / any lifecycle column. Concurrent sessions on the same host cannot cross-contaminate each other's topic biasing. This is load-bearing for multi-session deployments (OpenClaw daemon, mission-control concurrent chats) — a global `memory_snooze` would not have worked for session-scoped noise suppression without polluting other sessions' retrieval state.
- **Hook-level integration test lock-in** — three new tests in `tests/integration/context-surfacing-topic-boost.integration.test.ts` drive the real `contextSurfacing(store, input)` handler end-to-end against a hermetic in-memory SQLite store with redirected `CLAWMEM_FOCUS_ROOT`: (1) no-topic vs non-matching-topic produces byte-identical `<vault-context>` output, (2) the byte-equality invariant holds even on a 3-doc result set exercising the full threshold + diversification pass, (3) matching topic produces observably different output from the no-topic baseline (positive control for the boost being active). The byte-equality check is what Codex specifically asked for in Turn 1 — it is the only test shape that proves the fail-open contract survives the full hook pipeline and not just the isolated `applyTopicBoost` unit.

### Codex review

GPT 5.4 High, session `019d72d5` (continues the session chain used from v0.7.1 through v0.8.5, cumulative ~7.5M tokens across 16+ turns). Design review cleared after 6 turns across both §11.4 and §11.1 together. Implementation reviews ran sequentially:

- **§11.4 implementation** — cleared in 2 turns. **Turn 1** raised 1 High finding: the zero-match fail-open contract was violated because `applyTopicBoost` demoted every non-matching doc uniformly even when ZERO docs matched the topic, which under the adaptive threshold filter downstream would push borderline docs below the threshold and silently shrink the result set. Fixed with pre-computed match array + early-return no-op + hook-level integration test asserting byte-equality between the no-topic baseline and a non-matching-topic run. **Turn 2** zero findings.
- **§11.1 implementation** — cleared in 2 turns. **Turn 1** raised 1 Medium finding: `<vault-facts>` could duplicate the same fact when the prompt resolves both endpoints of one triple, because `store.queryEntityTriples(entityId)` defaults to `direction='both'` and the block had no cross-entity dedupe — the same line would appear twice and spend budget twice. Fixed with cross-entity `(subject, predicate, object)` dedup Set applied before budgeting + 2 new unit tests (same triple from both endpoints → one line; distinct triples sharing one endpoint → both lines preserved). **Turn 2** zero findings, verbatim: *"No remaining findings on §11.1. Yes, §11.1 is now cleared to ship."*

All nine design approvals from the design-phase review survived implementation unchanged (three-path extraction, validate-then-count ordering, cross-path entity-id dedup, longer-n-gram tie-breaker, stage placement after `vaultInner`, index migration safety, the four accepted design deviations).

### Test coverage

**+96 tests** across the unit + integration layers on top of the v0.8.5 baseline:

- `tests/unit/session-focus.test.ts` (51 tests) — focus file round-trip, `resolveSessionTopic` env-var-precedence, `applyTopicBoost` boost/demote math, demote floor clamp, zero-match NO-OP, empty-array early return, Unicode topic handling, file-size overflow guard.
- `tests/unit/vault-facts.test.ts` (49 tests) — `extractCanonicalIds` regex boundary cases (interior hyphens, trailing hyphens, word boundaries), `extractProperNouns` title-case sequences, `generateNgramCandidates` longer-first ordering + length tagging + dedup, `batchLookupNames` vault isolation, `extractPromptEntities` three-path orchestration + path-(a/b/c) happy paths + validate-first invariant against long capitalized noise + exact-100 boundary + cross-path dedup + ambiguity skip, `buildVaultFactsBlock` budget handling + truncation at triple boundary + empty-block drop + per-entity max cap + fail-open on DB throw + cross-entity dedup + distinct-triples-sharing-endpoint preservation + schema migration `PRAGMA index_list` assertion.
- `tests/integration/context-surfacing-topic-boost.integration.test.ts` (3 tests) — zero-match fail-open byte-equality × 2 variants (single-result + multi-result), matching topic observably changes output vs the no-topic baseline.

Public test suite: **1025 → 1105, zero regressions.** Skill-forge clawmem backport test suite: **1022 pass, zero regressions** (53 files, smaller baseline because skill-forge has fewer test files overall).

### Upgrading from a pre-v0.9.0 vault

v0.9.0 is **safe to drop in** — the only behavior change on existing code paths is the additive `<vault-facts>` block and the session-scoped topic boost, both gated on new state (entity seeds from the prompt and a per-session focus file). Everything else is unchanged:

- **Schema** — the only migration is a single `CREATE INDEX IF NOT EXISTS idx_entity_nodes_lower_name` statement that runs idempotently on first open. No column additions, no data rewrites, no downtime.
- **API** — zero breaking changes. New `clawmem focus` subcommand is additive. Existing CLI commands and MCP tools are signature-compatible.
- **Config / env vars** — optional: `CLAWMEM_FOCUS_ROOT` (override for the focus file root, primarily for hermetic testing) and `CLAWMEM_SESSION_FOCUS` (debug-only override, NOT session-scoped). The new `factsTokens` profile field defaults to 0 / 200 / 250 for speed/balanced/deep — existing custom profiles that don't set it will receive `factsTokens: 0` from the type default (stage disabled) unless you add it explicitly.
- **Hooks** — no `clawmem setup hooks` re-run needed. Claude Code invokes `${binPath} hook ${name}` at runtime, so upgrading the ClawMem binary alone propagates the new context-surfacing behavior.
- **Reindex / embed** — not required. `<vault-facts>` reads from existing `entity_triples` rows populated by the v0.8.5 SPO extraction pipeline, and §11.4 reads from existing `documents` rows. No re-enrichment needed to see the new blocks.

**Confirming the features are live:**

- `clawmem focus set "authentication" --session-id test1 && clawmem focus show --session-id test1` should print the topic and the expected file path at `~/.cache/clawmem/sessions/test1.focus`.
- After a user prompt that mentions a known entity (e.g., one that appears in `sqlite3 ~/.cache/clawmem/index.sqlite "SELECT name FROM entity_nodes LIMIT 5"`), the hook should append a `<vault-facts>` block inside `<vault-context>` on `balanced`/`deep` profiles. Check by running `echo "tell me about <entity>" | clawmem surface --context --stdin`.

---

## v0.8.5 — SPO Triple Extraction Fix: KG Actually Populates Now

Fixes a bug cluster (BACKLOG.md §1.6) where `entity_triples` was stuck at zero rows on production vaults regardless of activity, making `kg_query` return empty for every entity and silently hollowing out the WHY / ENTITY graph-traversal paths in `intent_search`. Nine bugs across the decision-extractor → observer → entity-resolution → triple-storage pipeline were traced and fixed across four Codex review turns. The fix is entirely additive and strictly improves pre-v0.8.5 behavior — no schema changes, no API breaks, no required migration steps.

- **LLM-based SPO extraction replaces the old regex path** — the observer LLM now emits structured `<triples>` blocks alongside `<facts>`, parsed and validated in `parseObservationXml` against a fixed predicate vocabulary. The pre-v0.8.5 regex-based `extractTripleFromFact` required `subject verb object` sentence shape, which rejected the majority of real observation facts (descriptive phrases like "ClawMem now deploys via systemd user units on a remote host"). The LLM path extracts relational claims without sentence-shape constraints. `VALID_PREDICATES` is a tight 13-predicate set — `adopted`, `migrated_to`, `deployed_to`, `runs_on`, `replaced`, `depends_on`, `integrates_with`, `uses`, `prefers`, `avoids`, `caused_by`, `resolved_by`, `owned_by` — and the parser rejects anything outside it. `LITERAL_PREDICATES` marks `prefers`/`avoids` as literal-object predicates (object is stored as a string, not resolved to an entity).
- **Canonical A-MEM entity IDs end-to-end via `ensureEntityCanonical`** — the old path minted `entity_nodes` rows with `entity_type='auto'` (not a valid compatibility bucket, so those entities never resolved via `kg_query` — a major root cause of the empty KG). The new helper in `src/entity.ts` resolves to a canonical `vault:type:slug` entity ID shared with the rest of A-MEM, never writes `'auto'`, and — unlike `upsertEntity` — does NOT bump `mention_count`, so SPO triple references don't inflate A-MEM's doc-mention counter. `INSERT OR IGNORE` + deterministic `makeEntityId` handles concurrent-insert races correctly.
- **Ambiguity-safe type inheritance via `resolveEntityTypeExact`** — when the observer emits a bare entity name, the helper inherits its `entity_type` from `entity_nodes` only if exactly one entity in the vault matches. Zero matches return null (caller defaults to `concept`); multiple matches across buckets (e.g., "Alice" as `person` AND as `project`) also return null instead of arbitrarily picking. `SELECT DISTINCT entity_type ... WHERE LOWER(name) = LOWER(?)` — exact-match-only, no fuzzy fallback, fails closed on ambiguity.
- **Observation type gate widened to `{decision, preference, milestone, problem, discovery, feature}`** — the pre-v0.8.5 gate rejected roughly 77% of real observations in production vaults because it only accepted `decision`/`preference`/`milestone`/`problem` while the majority of observer output was `discovery`. The new `SPO_ELIGIBLE_OBSERVATION_TYPES` set includes `discovery` and `feature` (the two most common types for product-development work) while still excluding `refactor`/`bugfix`/`change` (noisy types that would dilute the KG).
- **Observation path collision fix** — the persistence path was previously `observations/${date}-${session8}-${type}.md`, which collided on `UNIQUE(collection, path)` whenever two observations of the same type appeared in one session (common for `discovery` during deep coding sessions). The second `insertDocument` threw, was silently caught, and the observation + its triples were dropped. The new path bakes an 8-char SHA256 `obsHash` slice into the filename — deterministic (identical bodies still collide → idempotent reruns), collision-safe under a birthday bound for realistic session sizes. Persistence logic is now in an exported `persistObservationDoc` helper so regressions are unit-testable.
- **Placeholder leak defense at both prompt and parser** — the pre-v0.8.5 `OBSERVATION_SYSTEM_PROMPT` placed literal example text (`<fact>Individual atomic fact</fact>`) inside tags the parser later extracted, and a weak 1.7B model occasionally echoed that text verbatim into production `entity_triples` rows. The new prompt uses ellipsis placeholders outside data tags, prose field rules below the XML block, and two parser defenses: an exact-string blocklist (`SCHEMA_PLACEHOLDER_STRINGS`) + a narrow shape-only regex (`{{...}}`, `<!--...-->`, `${...}`). Applied to `title`, every `<fact>`, and every triple `<subject>`/`<object>`.
- **`kg_query` canonical-ID fallback** — previously, a callerside canonical ID like `default:project:clawmem` was run through `searchEntities`, failed to match as free text, then fed through a slugification fallback (`entity.toLowerCase().replace(/[^a-z0-9]+/g, "_")`) that fabricated invalid IDs and returned misleading "no facts found for X" responses. The fallback now regex-tests for the canonical shape (`/^[a-z][a-z0-9-]*:[a-z_]+:[a-z0-9_]+$/`) and round-trips the ID verbatim if it matches, otherwise returns an explicit "no entity found" message with a format hint. The tool description + parameter description updated to advertise canonical-ID acceptance. `kg_query` is a pure superset — entity-name callers see no behavior change.
- **`source_doc_id` provenance on every triple** — `addTriple` callsites now pass `sourceDocId: wit.docId` from the persisted observation, enabling downstream provenance queries and joining triples back to their originating observation document. Previously dropped silently. `source_fact` is the reconstructed `subject predicate object` string (not `JSON.stringify`) so human inspection is readable.
- **Deleted false-comfort test + new real coverage** — the pre-existing `tests/unit/triple-extraction.test.ts` was a copy-paste of the (now deleted) regex helper, not testing production code. Replaced with `tests/unit/spo-extraction.test.ts` covering the full new pipeline: parser triple extraction (canonical predicates, unknown predicate rejection, missing-field rejection, oversize rejection, placeholder rejection, 5-triple cap, case normalization), placeholder filtering (exact strings + template shapes + legitimate `Example:` false-positive preservation), `VALID_PREDICATES`/`LITERAL_PREDICATES` sanity, `ensureEntityCanonical` (canonical creation, zero mention_count bump, reuse, vault scoping, no `'auto'` leak), `resolveEntityTypeExact` (single match, ambiguity rejection, vault isolation), end-to-end triple insertion via canonical IDs with real `source_doc_id`, and `persistObservationDoc` collision-free + idempotent + fact-less behavior.
- **Codex review** — GPT 5.4 High, session `019d72d5` (same session used for v0.7.1 through v0.8.4), 4 turns of review-and-fix. Turn 1 raised 3 categories of bugs and a design direction. Turn 2 raised 3 High findings on the Turn 1 fix plan (`upsertEntity` bumping mention_count, `resolveEntityType` ambiguity unsafety, docId-threading path assumption) plus tighter predicate vocabulary recommendation. Turn 3 raised 1 High (observation path collision, a pre-existing blocker that the new pipeline surfaced) + 1 Low (placeholder regex false-positive on `Example:` prefix) plus a recommended integration test. Turn 4: zero remaining findings, clear to ship.

Adds +34 tests (`tests/unit/spo-extraction.test.ts`, 31 Turn-3 parser/entity/provenance + 3 Turn-4 collision-free persistence) on top of the v0.8.4 baseline. Public test suite: 1006 → 1025, zero regressions.

### Upgrading from a pre-v0.8.5 vault

v0.8.5 is **safe to drop in** — the fix is additive across the board and nothing existing breaks:

- **Schema** — zero changes. No SQL migration runs on first open.
- **API** — zero breaking changes. `kg_query` gained canonical-ID acceptance but continues to accept entity names; every other MCP tool signature is identical.
- **Config / env vars** — zero changes.
- **Hooks** — no `clawmem setup hooks` re-run needed. Claude Code invokes `${binPath} hook ${name}` at runtime, so upgrading the ClawMem binary alone propagates the new decision-extractor behavior.
- **Data cleanup** — *optional*. Dead `entity_nodes.entity_type='auto'` rows and placeholder `source_fact` strings from pre-v0.8.5 runs are harmless (they never resolve via `kg_query`), but can be deleted if you want a clean slate. See the "kg_query returns empty for every entity" entry in `docs/troubleshooting.md` for the exact `sqlite3` cleanup commands and diagnostic symptoms.
- **Retroactive re-enrichment** — *optional*. v0.8.5 does not introduce new enrichment stages, so `clawmem reindex --enrich` is NOT required. Only run it if you specifically want triple extraction to re-fire across your existing observation history — but note that past observation transcripts are gone, so re-enrichment on already-persisted `_clawmem/observations/*.md` files will not recover lost same-type-collision observations. New Stop-hook activity from v0.8.5 onward is the cleanest source of triples.

**Confirming the fix is live** — after a real Claude Code Stop-hook-firing session, `sqlite3 ~/.cache/clawmem/index.sqlite "SELECT source_fact FROM entity_triples ORDER BY created_at DESC LIMIT 5"` should show human-readable `subject predicate object` strings (e.g. `"ClawMem depends_on Bun"`), not JSON blobs or schema-placeholder echoes.

---

## v0.8.4 — OpenClaw Setup Auto-Install + Active Memory Coexistence Docs

Fixes the OpenClaw plugin setup workflow that caused issue #5 ("plugin not found: clawmem"). Patch release — no schema changes, no migration required.

- **`clawmem setup openclaw` now auto-installs** — previously only printed manual instructions (symlink + manifest copy + config set), which users frequently skipped or misconfigured. Now auto-creates `~/.openclaw/extensions/clawmem` as a symlink to the plugin source, verifies the manifest exists, and prints only the remaining steps that require a gateway restart first (slot assignment, GPU endpoints, REST API). Handles stale symlinks (detects via `readlink` compare, replaces automatically after npm updates), existing directories (removes and re-symlinks), and regular file conflicts (aborts with clear message). Idempotent on re-run.
- **`clawmem setup openclaw --remove` now auto-uninstalls** — previously only printed removal instructions. Now removes the symlink/directory and resets the context engine slot to `legacy` via `openclaw config set` (if the OpenClaw CLI is available). Falls back to printing the manual command when the CLI is absent.
- **Manifest renamed to `openclaw.plugin.json`** — the plugin manifest shipped as `plugin.json` but OpenClaw expects `openclaw.plugin.json`. The old setup workflow worked around this with a copy step that wrote into the symlinked source tree (bad for protected npm prefixes and source checkouts). Now ships with the correct filename, eliminating the copy step entirely.
- **OpenClaw v2026.4.10+ version warning** — setup prints a warning about the config normalization bug (openclaw/openclaw#64192) where `plugins.slots.contextEngine` was silently dropped on earlier versions. The warning is informational, not fatal.
- **Active Memory coexistence documented** — new section in the OpenClaw plugin guide explaining that ClawMem and OpenClaw's Active Memory plugin (v2026.4.10+) are fully compatible: different plugin kinds, different injection targets (user prompt vs system prompt), different memory backends. Both can run simultaneously.
- **Codex review** — GPT 5.4 High, session `019d72d5`, turns 25-27 (~4.32M cumulative tokens). Turn 25 raised 1 High (manifest copy into source tree) + 2 Medium (auto-install gap, version warning). Turn 26 raised 1 High (config set before gateway restart) + 1 Low (regular file conflict unhandled). Turn 27: zero remaining findings.

No breaking changes. Existing users who previously ran the manual symlink steps are unaffected — `setup openclaw` detects the existing correct symlink and skips re-creation.

### External credit

- **@saschabuehrle** — opened yoloshii/ClawMem#6 with the gateway-restart-before-slot-assignment fix and the correct diagnosis of the `Context engine "clawmem" is not registered` failure path. The PR was closed as superseded because v0.8.4 ended up shipping a broader auto-install fix, but the restart-ordering insight is preserved verbatim in v0.8.4's printed next-steps and the code comment that documents the constraint.

---

## v0.8.3 — Content-Type-Aware Entity Cap + Self-Loop Guard + Docs Restructure

Two small safety/correctness fixes land alongside a major documentation restructure. Patch release — no schema changes, no migration required, no new env vars.

- **Content-type-aware entity cap** — A-MEM entity extraction used a flat `.slice(0, 10)` cap that silently dropped legitimate entities on long-form content (research dumps, conversation synthesis, hub/index documents). The new `ENTITY_CAP_BY_TYPE` mapping in `src/entity.ts` scales the cap by `content_type`: research documents keep up to 15, hub and conversation documents keep up to 12, short types (decision, deductive, note, handoff, progress) stay at 8, and anything else — including untyped documents and unknown types — keeps the pre-v0.8.3 default of 10. `extractEntities` gained an optional `contentType` parameter and `enrichDocumentEntities` threads the column through from the document row. The LLM extraction prompt also advertises the dynamic cap directly (`0-${cap} entities` instead of the old hardcoded `0-10`) so a compliant model no longer stops early on long-form documents. Input is trimmed and lowercased before lookup, so hand-authored frontmatter values like `"Research"` or `" conversation "` resolve cleanly.
- **Self-loop guard in `insertRelation`** — the primary `memory_relations` write API (`store.ts:1545`) now rejects relations where `fromDoc === toDoc` at the API boundary. A self-loop has no informational value for graph traversal and would pollute `intent_search` / `find_similar` neighborhoods. A mirror guard was added to the beads dependency bridge inside `syncBeadsIssues` (`store.ts:~4228`) because that path inserts directly into `memory_relations` without going through the wrapper. `buildTemporalBackbone` and `buildSemanticGraph` were left alone — both are structurally safe via their loop shape or SQL filter. An extended audit surfaced six additional INSERT sites (in `amem.ts`, `entity.ts`, `consolidation.ts`, `conversation-synthesis.ts`) that each already have their own structural or explicit self-loop protection; none required new guards.
- **Documentation restructure** — All version history was moved out of `README.md` (removed 7 inline subsections, ~75 lines) into a new chronological `RELEASE_NOTES.md` with every release from v0.1.1 through v0.8.3. `README.md` now reads as setup + usage + architecture, not changelog, and points to the new file. Upgrade action guidance for existing vaults continues to live in `docs/guides/upgrading.md`. This is the document you are reading.
- **Tests** — added 28 new tests across `tests/unit/entity.test.ts` (14 unit tests for `entityCapForContentType` covering all content types, defaults, unknown fallback, case/whitespace normalization; 11 integration tests for `extractEntities` covering per-type caps, untyped backward compat, and prompt-shape verification) and `tests/unit/openviking-enhancements.test.ts` (3 tests for the self-loop guard: plain rejection, mixed-valid-and-self-loop regression, and upsert weight-accumulation invariance). Public test suite: 978 → 1006, zero regressions.

No breaking changes. Existing callers that don't pass `contentType` get the default cap of 10, matching pre-v0.8.3 behavior exactly.

---

## v0.8.2 — Dual-Host Worker Architecture

Both maintenance lanes can now be hosted by the long-lived `clawmem watch` watcher service in addition to the existing per-session `clawmem mcp` host. This makes the systemd-managed watcher the canonical 24/7 home for the v0.8.0 heavy maintenance lane — its quiet-window logic finally sees a live worker at the configured hours regardless of whether any Claude Code session is open. The light consolidation lane (Phase 1 backfill + Phase 2 merge + Phase 3 deductive synthesis + Phase 4 recall stats) now also acquires its own DB-backed `worker_leases` row before each tick, symmetric with the heavy lane's existing exclusivity, so multiple host processes against the same vault cannot race on Phase 2 merges or Phase 3 deductive writes.

- **Light-lane worker lease** — `runConsolidationTick` wraps every tick (Phase 1 → 4) in `withWorkerLease` against a new `light-consolidation` worker name with a 10-minute TTL. Two host processes (e.g. one watcher service + one per-session stdio MCP) cannot both consolidate the same near-duplicate observations or both INSERT a duplicate row into `consolidated_observations`. Phase 1 enrichment is also serialized — overkill for cost but cleaner for symmetry. The in-process `isRunning` reentrancy guard remains the cheap first defense before the SQLite lease round-trip.
- **`cmdWatch` hosts both workers** — `clawmem watch` honors the same `CLAWMEM_ENABLE_CONSOLIDATION` and `CLAWMEM_HEAVY_LANE` env-var gates as `cmdMcp`. Off by default. Mirror the existing systemd unit (or your wrapper `.env`) to opt in. The recommended deployment for v0.8.2+ is to set both env vars on `clawmem-watcher.service` and leave `cmdMcp` unset, so the heavy lane has a continuously available host independent of Claude Code session lifecycle.
- **`cmdMcp` is now a fallback host with a heavy-lane warning** — `cmdMcp` retains the same env-var gates so non-watcher deployments (e.g. macOS users running everything via Claude Code launchd) keep working unchanged. When `CLAWMEM_HEAVY_LANE=true` is set on a stdio MCP host, `cmdMcp` emits a one-line warning to stderr advising operators to move heavy-lane hosting to `clawmem watch` instead.
- **Async drain on shutdown** — both worker stop helpers (`stopConsolidationWorker` and the closure returned by `startHeavyMaintenanceWorker`) are now `async`, clearing their `setInterval` AND polling their in-flight running flag until any mid-tick worker drains. This guarantees the worker's `withWorkerLease` finally block runs against a still-open store, so the lease is released cleanly instead of leaking until TTL expiry. Bounded waits (15s light, 30s heavy) prevent a stuck tick from wedging shutdown indefinitely; the next process reclaims any stranded lease atomically.
- **Signal handlers registered before worker startup** — both `cmdWatch` and `cmdMcp` now register their `SIGINT`/`SIGTERM` handlers BEFORE any worker initialization. A signal arriving in the brief window between worker startup and handler registration would otherwise terminate the host via the default signal action (exit 143) and skip the async drain entirely.
- **Subprocess smoke test** — new `tests/integration/cmdwatch-workers.integration.test.ts` spawns `bun src/clawmem.ts watch` against a temp vault with short worker intervals, exercises the env-var gates, exercises a real heavy-lane tick (slow path, ~35s), and asserts the lease is released cleanly on `SIGTERM`.
- **Bug fix: removed dead skill-vault watcher block from `clawmem.ts cmdWatch()`** — a try/catch wrapped block had been silently destructuring `getSkillContentRoot` from `./config.ts`, but that helper is forge-internal and was never exported in public ClawMem. The runtime catch swallowed the failure so it had no observable effect, but TypeScript flagged a static `TS2339` error on the destructure. v0.8.2 removes the dead code path. No behavior change for public users.

Adds +15 tests (9 light-lane lease unit + 5 cmdWatch fast subprocess + 1 cmdWatch slow subprocess) on top of the v0.8.1 baseline.

For operational guidance — enabling the workers via systemd drop-in, tuning intervals to your usage pattern, monitoring queries, and rollback steps — see [docs/guides/systemd-services.md](docs/guides/systemd-services.md#background-maintenance-workers-v082).

---

## v0.8.1 — Multi-Turn Prior-Query Lookback

`context-surfacing` now builds its retrieval query from the current prompt plus up to two recent same-session prior prompts, so a short follow-up turn ("do the same for X", "explain the rationale") can still inherit the vocabulary of earlier turns. The raw prompt is persisted in a new nullable `context_usage.query_text` column so future hook ticks can reconstitute the multi-turn query from the DB. See [multi-turn lookback](docs/concepts/architecture.md#multi-turn-prior-query-lookback-v081) for the full walkthrough.

- **Additive schema migration** — new nullable `query_text TEXT` column on `context_usage`, guarded by `PRAGMA table_info`. Pre-v0.8.1 stores get the column added on first open; ad-hoc stores that skip the migration path degrade transparently via a feature-detect WeakMap so `insertUsageFn` never writes a column that doesn't exist.
- **Discovery path only** — the multi-turn query feeds vector search, BM25, and query expansion. Cross-encoder reranking continues to use the RAW current prompt so relevance scoring is not diluted by older turns, and composite scoring / snippet extraction / dedupe / routing-hint detection all remain on the raw prompt as well.
- **Privacy-conscious persistence split** — gated skip paths (slash commands, `MIN_PROMPT_LENGTH`, `shouldSkipRetrieval`, heartbeat dedupe) do NOT persist their raw text because those turns are not meaningful user questions and carry a higher sensitivity profile. Post-retrieval empty paths (empty result set, threshold blocked, budget blocked) DO persist so a follow-up turn can still inherit the intent even when the current turn surfaced nothing.
- **Current-first truncation** — the combined query is clamped to 2000 chars with the current prompt preserved verbatim at the head. Older priors are dropped first when the budget runs out. If the current prompt alone already exceeds the cap, priors are omitted entirely and the current prompt is truncated.
- **SQL-level self-match guard** — duplicate submits of the same prompt are filtered out of the lookback SELECT via `AND query_text != ?` so a retry burst cannot eat into the 2-prior budget and leave the lookback window underfilled.
- **10-minute max age, session-scoped** — priors older than 10 minutes or from a different `session_id` are invisible to the lookback. All fallback paths (missing column, DB error, no matching rows) return the current prompt unchanged — the hook never throws on lookback failures.

Adds +27 tests (22 unit + 5 integration) on top of the v0.8.0 baseline.

---

## v0.8.0 — Quiet-Window Heavy Maintenance Lane

A second, longer-interval consolidation worker that keeps Phase 2 + Phase 3 running on large vaults without starving interactive sessions. Off by default — set `CLAWMEM_HEAVY_LANE=true` to enable. The existing 5-minute light-lane worker is unchanged. See [heavy maintenance lane](docs/concepts/architecture.md#heavy-maintenance-lane-v080) for the architectural walkthrough.

- **Quiet-window gating** — the heavy lane only runs inside the hours set by `CLAWMEM_HEAVY_LANE_WINDOW_START` / `CLAWMEM_HEAVY_LANE_WINDOW_END` (0-23). Supports midnight wraparound (e.g., 22→6). Null on either bound means "always in window".
- **Query-rate gating via `context_usage`** — counts hook injections in the last 10 minutes and skips the tick when the rate exceeds `CLAWMEM_HEAVY_LANE_MAX_USAGES` (default 30). No new `query_activity` table; reuses v0.7.0 telemetry.
- **DB-backed worker leases** — exclusivity enforced via a new `worker_leases` table with atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <= ?` acquisition, random 16-byte fencing tokens, and TTL reclaim. Safe under multi-process contention; any SQLite error translates to a `lease_unavailable` skip rather than a thrown exception.
- **Stale-first selection** — Phase 2 and Phase 3 reorder their candidate sets by `COALESCE(recall_stats.last_recalled_at, documents.last_accessed_at, documents.modified_at) ASC` so long-unseen docs bubble up first. Empty `recall_stats` falls through to access-time without erroring.
- **Optional surprisal selector** — `CLAWMEM_HEAVY_LANE_SURPRISAL=true` plumbs k-NN anomaly-ranked doc ids (via the existing `computeSurprisalScores`) into Phase 2 as an explicit `candidateIds` filter. Degrades to stale-first on vaults without embeddings and logs `selector: 'surprisal-fallback-stale'` in the journal.
- **`maintenance_runs` journal** — every scheduled attempt writes a row: `status` (`started`/`completed`/`failed`/`skipped`), `reason` for skips, selected/processed/created/null_call counts, and a `metrics_json` payload with selector type and full `DeductiveSynthesisStats` breakdown. Operators can reconstruct any lane decision without reading worker logs.
- **Force-enforce merge gate** — the heavy lane passes `guarded: true` to `consolidateObservations`, which overrides `CLAWMEM_MERGE_GUARD_DRY_RUN` inside `findSimilarConsolidation` so experimenting operators cannot weaken heavy-lane enforcement via env flag.

Adds +56 tests (13 worker-lease + 35 maintenance unit + 8 maintenance integration) on top of the v0.7.2 baseline.

---

## v0.7.2 — Post-Import Conversation Synthesis

Opt-in LLM pass that runs **after** `clawmem mine` finishes indexing an imported collection. Operates on the freshly imported `content_type='conversation'` documents and extracts structured knowledge facts (decisions / preferences / milestones / problems) plus cross-fact relations, writing each fact as a first-class searchable document alongside the raw conversation exchanges. See [post-import synthesis](docs/concepts/architecture.md#post-import-conversation-synthesis-v072) for the architectural walkthrough.

- **New CLI flag** — `clawmem mine <dir> --synthesize [--synthesis-max-docs N]`. Off by default. When omitted, existing mine behaviour is byte-identical to v0.7.1.
- **Two-pass pipeline** — Pass 1 extracts facts per conversation via the existing LLM, saves each via dedup-aware `saveMemory`, and populates a local alias map. Pass 2 resolves cross-fact links against the local map first, falling back to collection-scoped SQL lookup. Forward references (link to a fact extracted later in the same run) are resolved correctly.
- **Idempotent reruns** — synthesized fact paths are a pure function of `(sourceDocId, slug(title), short sha256(normalizedTitle))`, so reruns over the same conversation batch hit the `saveMemory` update branch instead of creating parallel rows. Same-slug collisions are disambiguated by the stable hash suffix, not encounter order.
- **Fail-closed link resolution** — when two different facts claim the same normalized title or alias, the resolver treats the link as ambiguous and counts it unresolved. Pre-existing docs with duplicate titles in the collection do not silently bind either.
- **Weight-monotonic relation upsert** — `memory_relations` insert uses `ON CONFLICT DO UPDATE SET weight = MAX(weight, excluded.weight)`, which is idempotent on equal-weight reruns but still accepts stronger later evidence without double-counting.
- **Non-fatal failure model** — any LLM failure, JSON parse error, saveMemory collision, or relation insert error is counted and logged, never re-thrown. Synthesis failure after `indexCollection` commits does not roll back the mine import.
- **Split operator counters** — `llmFailures` counts actual LLM path failures (null, thrown, non-array JSON), while `docsWithNoFacts` counts docs where the LLM responded validly but returned zero structured facts. Previously these were conflated as `nullCalls`.

Adds +63 tests (46 unit + 5 integration + 12 regression) on top of the v0.7.1 baseline.

---

## v0.7.1 — Safety Release

Five independent safety gates around the consolidation pipeline and context surfacing, aimed at preventing contamination, cross-entity merges, and unchecked contradictions from landing in the vault. Every extraction ships with full unit + integration test coverage (+158 tests on top of the v0.7.0 baseline). See [consolidation safety](docs/concepts/architecture.md#consolidation-safety-v071) for the architectural walkthrough.

- **Taxonomy cleanup** — standardized on the A-MEM `contradicts` (plural) convention across the entire codebase, eliminating silent query misses on the legacy singular form
- **Name-aware merge safety** — the Phase 2 consolidation worker gate extracts entity anchors (via `entity_mentions`, with lexical proper-noun fallback) and runs dual-threshold normalized 3-gram cosine similarity before merging similar observations. Cross-entity merges are hard-rejected when anchor sets differ materially, preventing context bleed where "Alice decided X" merges into "Bob decided X". Thresholds are env-overridable (`CLAWMEM_MERGE_SCORE_NORMAL`=0.93, `_STRICT`=0.98). Dry-run mode via `CLAWMEM_MERGE_GUARD_DRY_RUN` for calibration.
- **Contradiction-aware merge gate** — after the name-aware gate passes, a deterministic heuristic (negation asymmetry, number/date mismatch) plus an LLM check detect contradictory merges. Blocked merges route to `link` policy (insert new row + `contradicts` edge, default) or `supersede` policy (mark old row `status='inactive'`). Configurable via `CLAWMEM_CONTRADICTION_POLICY` and `CLAWMEM_CONTRADICTION_MIN_CONFIDENCE`. Phase 3 deductive synthesis applies the same gate to deductive dedupe matches.
- **Anti-contamination deductive synthesis** — every Phase 3 draft runs through a three-layer validator: deterministic pre-checks (empty conclusion, invalid source_indices, pool-only entity contamination via `entity_mentions`) + LLM validator (fail-open with `validatorFallbackAccepts` counter) + dedupe. Per-reason rejection stats exposed via `DeductiveSynthesisStats` so Phase 3 yield can be diagnosed without enabling extra logging.
- **Context instruction + relationship snippets** — `context-surfacing` now always prepends an `<instruction>` block framing the surfaced facts as background knowledge the model already holds, and appends an optional `<relationships>` block listing memory-graph edges where BOTH endpoints are in the surfaced doc set. The relationships block is the first thing dropped when the payload would overflow `CLAWMEM_PROFILE`'s token budget, preserving facts-first behaviour while giving the model graph-level reasoning hooks directly in-prompt.

---

## v0.7.0 — Recall Tracking with Per-Turn Attribution

Extracts recall tracking patterns from OpenClaw's dreaming memory consolidation system. Tracks which documents are surfaced by retrieval, which queries surfaced them, and whether the assistant cited them — per-turn, not per-session. Validated by GPT 5.4 High across 8 review turns (2.6M tokens).

- **New schema** — `recall_events` (append-only event log), `recall_stats` (derived summary with diversity / spacing / negative counts), `turn_index` column on `context_usage` + `recall_events`, `contradict_confidence` column on `memory_relations`.
- **Direct SQLite write in context-surfacing** — recall events are written directly from the hook process, not through an in-memory buffer. Claude Code hooks are separate short-lived processes, so in-memory buffering would drop events on every session boundary.
- **Per-turn attribution** — `feedback-loop` segments the transcript into turns and zips with `context_usage` rows by `turn_index`, checking references per-turn rather than session-globally. Eliminates cross-turn attribution noise where a document surfaced in turn 3 gets credited by a reference in turn 8.
- **Cross-vault support** — all 31 MCP tools accept an optional `vault` parameter. `context_usage` writes are mirrored into the named vault without cross-DB foreign keys. New `list_vaults()` and `vault_sync()` tools for vault management. Configured in `config.yaml` under `vaults:` or via `CLAWMEM_VAULTS` env var.
- **Budget-only recording** — only docs that actually made it into the injected context are tracked. Budget-clipped docs are excluded, preventing negative signal inflation from entries the model never saw.
- **Lifecycle integration** — `lifecycle_status` and `lifecycle_sweep` now surface pin candidates (high diversity + spacing) and snooze candidates (high noise ratio), scoped to active docs with collection/path in output.
- **SQLite contention fix** — `busy_timeout=15s` during DDL init (was 0ms, causing SQLITE_BUSY on concurrent Stop hooks), reset to 5s for normal operations.

New files: `src/recall-buffer.ts`, `src/recall-attribution.ts`. Adds +36 recall tracking tests; 659 total passing.

---

## v0.6.0 — Deductive Observations, Surprisal Scoring & LLM Remote Fallback

Consolidation worker gains a Phase 3 that synthesizes higher-order deductive observations from recent related facts. Introduces k-NN surprisal scoring for curator triage, embed-state tracking with retries, and a cooldown-based LLM remote fallback. Honcho deep analysis informed the deductive synthesis and surprisal patterns. GPT 5.4 Codex reviewed across 4 turns, 5.2M tokens. 623 tests passing.

- **Deductive observation synthesis** — the consolidation worker Phase 3 combines related recent observations (`decision` / `preference` / `milestone` / `problem`, last 7 days) into first-class `content_type='deductive'` documents with `source_doc_ids` provenance and supporting edges in `memory_relations`. Infinite half-life, 0.85 baseline, decay-exempt — deductions compound over time rather than fading.
- **Retrieval separation** — `session-bootstrap` `getCurrentFocus()` surfaces deductive insights in a dedicated "Derived Insights" section. `context-surfacing` tags them as `(deductive)` so the agent knows they are synthesized rather than directly observed.
- **Surprisal scoring** — `computeSurprisalScores()` uses k-NN average-neighbor-distance over `sqlite-vec` embeddings to identify anomalous observations for curator triage. High surprisal = outlier relative to its semantic neighborhood.
- **Embed-state tracking** — documents track `embed_state` (`pending` / `synced` / `failed`), `embed_error`, and `embed_attempts`. Failed docs retried up to 3 attempts. `clearAllEmbeddings()` resets state. `getHashesNeedingFragments()` catches missing `seq=0` primary embeddings on resume.
- **LLM remote fallback** — `generate()` and `expandQuery()` fall back to local `node-llama-cpp` on transport failures. Structured failure classification: transport errors trigger a 60s cooldown; HTTP errors and `AbortError` do not. Concurrent race guard via pre-fetch cooldown re-check.

---

## v0.5.1 — Documentation Update

Clarified the LLM fallback description in README — transport vs HTTP error distinction, cooldown semantics, "silently falls back" language replaced with explicit cooldown mechanism description. No behavior changes.

---

## v0.5.0 — Conversation Import & Broadened Observation Taxonomy

New `clawmem mine` CLI imports conversation exports from six different chat formats. Observation taxonomy expanded from a single "observation" type into four first-class subtypes. GPT 5.4 reviewed across 3 turns, 6 issues found and fixed (consecutive-assistant loss, unawaited writes, permissive plain-text detection, Slack multi-party handling, preference decay exemption, YAML escaping).

- **`clawmem mine <dir>`** — imports conversation exports from Claude Code, ChatGPT, Claude.ai, Slack, and plain text into the indexing pipeline. New `src/normalize.ts` format normalizer supports all six formats with per-format robustness fixes.
- **New `conversation` content type** — 45-day half-life, 0.55 baseline, optimized for chat-log characteristics (shorter-lived relevance than decisions or docs, but longer than handoffs).
- **Three new first-class observation types** — `preference` (decay-exempt, `Infinity` half-life: user preferences persist indefinitely), `milestone` (60-day half-life), `problem` (60-day half-life).
- **Observer prompt updated** — the local GGUF observer model now extracts preferences, milestones, and problems explicitly, rather than flattening everything into generic observations.
- **Decision-extractor dedicated routing** — each subtype gets dedicated `content_type` treatment instead of the pre-v0.5.0 flattening into a single "observation" bucket.

---

## v0.4.2 — Gray-Matter Frontmatter Sanitization

**Bug fix release.** Resolves `clawmem update` crashes on Obsidian vaults with bare YAML dates or booleans in frontmatter.

`gray-matter` auto-coerces YAML values — `title: 2023-09-27` becomes a `Date` object, `title: true` becomes a boolean. Bun's SQLite driver rejects these as bind parameters with "Binding expected string, TypedArray, boolean, number, bigint or null", crashing the indexer mid-run.

- **Runtime `str()` helper** in `parseDocument()` checks all frontmatter fields and coerces to string.
- **Defense-in-depth `safeTitle` guards** in `insertDocument` / `updateDocument` / `reactivateDocument` catch any Date/boolean leakage past the parse layer.
- Closes [#3](https://github.com/yoloshii/ClawMem/issues/3).

Affected frontmatter fields: `title`, `domain`, `workstream`, `content_type`, `review_by` — any field gray-matter can coerce.

---

## v0.4.0 / v0.4.1 — Version Alignment

Version-number bumps only. No user-visible changes. Kept for npm release continuity between v0.3.4 and v0.4.2.

---

## v0.3.1 — Native Hook Timeout

**Bug fix release.** Shell `timeout` wrappers killed hook processes with exit 124 (no stderr), producing `Failed with non-blocking status code` errors in Claude Code on every hook event.

- **Native `timeout` property** — `clawmem setup hooks` now generates the native Claude Code hook `timeout` field instead of wrapping commands in shell `timeout`.
- **Stop hooks raised from 10s to 30s** — LLM inference in `decision-extractor` / `handoff-generator` / `feedback-loop` regularly exceeds 10s on CPU or under load.
- **All hooks: `timeout` removed from command strings** — only the new native field carries timeout semantics.
- Setup documentation updated with new examples. Troubleshooting entry added.

v0.3.2 / v0.3.3 / v0.3.4 are version-number bumps only with no user-visible changes.

---

## v0.3.0 — OpenClaw Compaction Delegation

**OpenClaw compatibility release.** Reviewed by GPT 5.4 High across 3 turns, 797K tokens.

OpenClaw v2026.3.28+ removed the legacy compaction fallback that `compact()` implementations with `ownsCompaction=false` were relying on. ClawMem's OpenClaw plugin needed to delegate compaction to the runtime directly instead of returning `compacted: false` and expecting OpenClaw to fall back.

- **`compact()` delegates to runtime** — uses `delegateCompactionToRuntime()` from `openclaw/plugin-sdk/core`. `precompact-extract` still runs first as a side-effect so pre-compaction state is captured regardless of who performs the compaction.
- **Bootstrap duplication fix** — `bootstrap()` caches context, `before_prompt_build` consumes it once. Previous behavior invoked bootstrap twice per session.
- **Removed duplicate `before_compaction` hook** — `precompact-extract` now runs once per compaction, not twice.
- **Bootstrap parsing fix** — uses `extractContext()` instead of the legacy `systemMessage` field.
- **New `clearSession()`** for per-session cleanup.
- **Removed unused `bootstrappedSessions` / `isBootstrapped()`** helpers.

Without this fix, OpenClaw sessions never compact on v2026.3.28+.

---

## v0.2.9 — Stop Hook JSON Output Requirement

Documentation-only release. Custom Stop hooks that exit 0 with no stdout cause Claude Code to report `Failed with non-blocking status code: No stderr output`. Documented the root cause and fix pattern in `troubleshooting.md` and `setup-hooks.md`.

---

## v0.2.8 — Stop Hooks on Large Transcripts

**Bug fix release.** Stop hooks were hanging or OOM-ing on transcripts larger than ~10MB because `readTranscript()` loaded the entire file.

- **Backward chunked reader** — up to 5× 2MB chunks read backwards with early exit when the target line count is reached. Raw `Buffer` accumulation with a single UTF-8 decode at the end prevents multi-byte character corruption at chunk boundaries.
- **Single `fd` with `try/finally`** — no descriptor leak.
- **`validateTranscriptPath()` limit raised from 50MB to 1GB** — Claude Code sessions can genuinely produce very large transcripts.

---

## v0.2.7 — Patch Release

Minor fixes. No substantive feature changes beyond v0.2.6.

---

## v0.2.6 — Resilient Lifecycle Tool Search

`memory_pin`, `memory_snooze`, and `memory_forget` now use a 4-stage search cascade instead of BM25-only, preventing `No matching memory found` failures when the document exists but BM25 fails on multi-term queries.

- **`findMemoryCandidates()` cascade** — exact path match → BM25 → title-token overlap → vector similarity. Async pipeline with path detection, stopword filtering, minimum match rule (`max(2, ceil(n/2))` terms), vector fallback on cascade exhaustion.
- **`selectLifecycleTarget()` confidence gate** — ambiguous matches return a candidate list for `memory_forget` (destructive, requires confirmation), top hit for `pin` / `snooze` (non-destructive, single choice).
- `docs/reference/mcp-tools.md` updated with the new search behavior.

---

## v0.2.5 — Hook SQLITE_BUSY Fix

**Bug fix release.** Hook SQLite `busy_timeout` was 500ms while watcher/MCP used 5000ms. During A-MEM enrichment or heavy indexing, watcher write locks exceeded 500ms, causing the hook's DB open to fail with `SQLITE_BUSY` — surfaced as `UserPromptSubmit hook error` in Claude Code.

- **Hook `busy_timeout` raised from 500ms to 5000ms** — matches MCP server.
- Hook still completes within its 8s outer timeout — the raise does not extend user-visible latency, only the patience window.
- Troubleshooting docs appended with new entry (existing context preserved).

---

## v0.2.4 — Watcher Inotify FD Exhaustion Fix

**Bug fix release.** The watcher used `fs.watch(recursive: true)` which registered inotify watches on every subdirectory, including excluded dirs (`gits/`, `node_modules/`, `.git/`). Broad collection paths like `~/Projects` caused 200K+ file descriptors, hanging WSL and triggering inotify limit errors on Linux.

- **Walk directory trees at startup** — skip excluded subtrees using the shared `EXCLUDED_DIRS` from `indexer.ts`.
- **Watch each non-excluded dir individually** (non-recursive) — exact scope instead of blanket recursion.
- **Safety cap: 500 dirs per collection path** — logs a warning if exceeded.
- Exported `EXCLUDED_DIRS` from `indexer.ts` for watcher to share.
- Documented in `troubleshooting.md`, `CLAUDE.md`, `AGENTS.md`, `SKILL.md`.

Diagnosis command added: `ls /proc/$(pgrep -f "clawmem.*watch")/fd | wc -l` — healthy watchers stay under 15K FDs.

---

## v0.2.3 — Entity Extraction Quality Overhaul

Entity resolution pipeline rewritten with quality filters, type-agnostic canonical resolution, and IDF-based entity edge scoring. Addresses the v0.2.0 entity extraction quality issues flagged during a spot audit — prompts were producing title-as-entity extractions at 67% rate because the LLM echoed named examples from the prompt.

- **`isLowQualityEntity()` filter** — rejects title-as-entity (Levenshtein > 0.85), names longer than 60 chars, template placeholders, trailing colons, and invalid locations.
- **Type-agnostic canonical resolution within compatibility buckets** — `person` / `org` / `location` are isolated; `project` / `service` / `tool` / `concept` merge freely within a shared `tech` bucket, capturing the common LLM confusion between them.
- **IDF-based entity edge scoring** — rare entities create edges, ubiquitous entities alone cannot. Shared-count bonus for multi-entity overlap across documents.
- **Prompt rewrite** — `0-10 entities` (was `3-15` — upper bound too high invited hallucination), generic placeholder (was named examples the LLM echoed at 67% rate), negative instructions for titles and headings.
- **`isValidLocation()`** — positive-signal only (IP addresses, `VM \d+` pattern). No length fallback; the old fallback was accepting FQDN-looking heading fragments.
- **`clearDocEntityState` guard** — handles externally-wiped enrichment state without crashing.
- **`LlamaCpp` → `LLM` interface** refactor for `entity.ts` and `intent.ts` function signatures.
- New `docs/internals/entity-resolution.md` with the bucket system and model quality guidance.

---

## v0.2.2 — Entity Enrichment Idempotency

**Bug fix release.** Entity enrichment could double-count mentions or leave partial state on mid-run failures.

- **`entity_enrichment_state` table** with SHA256(`title+body`) input hash — tracks which documents have been enriched and against what content.
- **Transactional writes** — partial failure rolls back; state is only persisted on full success.
- **Full derived state cleanup on content change** — mentions, counts, edges, co-occurrences all cleared when a document's content hash changes.
- **Concurrent enrichment race protection** — re-reads state inside the transaction to catch a racing second enrichment attempt.
- **Canonical alias dedup before counter mutation** — prevents `mention_count` inflation when the same entity appears under multiple aliases in one document.
- **Watcher race protection** — rechecks input hash after LLM call in case the file changed mid-enrichment.
- **Zero-entity docs marked enriched** — prevents infinite retry on documents the LLM finds no entities in.

---

## v0.2.1 — v0.2.0 Follow-up Fixes

- **`--enrich` flag fix** — `clawmem reindex --enrich` now queues unchanged documents for entity backfill. Previously it only queued changed documents, which meant existing vaults couldn't backfill entities after upgrading.
- **47 new tests** for entity resolution, MPFP graph retrieval, temporal UTC boundary handling, observation invalidation, and memory nudge.
- **Troubleshooting entries** for `--enrich` vs `--force` distinction and the wrapper bypass trap (scripts running `bun run src/clawmem.ts` directly miss GPU env var defaults from the `bin/clawmem` wrapper).

---

## v0.2.0 — Hindsight Pattern Integration

Seven patterns extracted from the [Hindsight](https://github.com/vectorize-io/hindsight) memory engine plus a memory nudge pattern from [Hermes Agent](https://github.com/NousResearch/hermes-agent), reviewed by GPT 5.4 High across three rounds. Introduces entity resolution, multi-path graph retrieval, temporal query extraction, 3-tier consolidation, observation invalidation, and memory nudges.

> ⚠ **Migration required:** Existing vaults upgrading from v0.1.x must run `clawmem reindex --enrich` to populate the new entity tables and trigger A-MEM enrichment on existing documents. `reindex --force` alone is NOT sufficient — the A-MEM pipeline skips entity extraction for update-path documents to avoid churn, so the `--enrich` flag is required to backfill. See [docs/guides/upgrading.md](docs/guides/upgrading.md) and the troubleshooting entry on `reindex --force after v0.2.0 upgrade shows no entity extraction` for details.

- **Entity resolution + co-occurrence graph** — LLM entity extraction with quality filters, type-agnostic canonical resolution within [compatibility buckets](docs/internals/entity-resolution.md) (extensible type vocabulary), IDF-based entity edge scoring, co-occurrence tracking, entity graph traversal for ENTITY intent queries
- **MPFP graph retrieval** — Multi-Path Fact Propagation with meta-path patterns per intent, hop-synchronized edge cache, Forward Push with α=0.15 teleport probability. Replaces single-beam traversal for causal/entity/temporal queries.
- **Temporal query extraction** — regex-based date range extraction from natural language queries ("last week", "March 2026"), wired as WHERE filters into BM25 and vector search
- **4-way parallel retrieval** — temporal proximity and entity graph channels added as parallel RRF legs in `query` tool (Tier 3 only), alongside existing BM25 + vector channels
- **3-tier consolidation** — facts to observations (auto-generated, with proof_count and trend enum) to mental models. Background worker synthesizes clusters of related observations into consolidated patterns.
- **Observation invalidation** — soft invalidation (invalidated_at/invalidated_by/superseded_by columns). Observations with confidence ≤ 0.2 after contradiction are filtered from search results.
- **Memory nudge** — periodic ephemeral `<vault-nudge>` injection prompting lifecycle tool use after N turns of inactivity. Configurable via `CLAWMEM_NUDGE_INTERVAL`.

---

## v0.1.8 — Curator-Nudge Backport + Auto-Archive Lifecycle Hook

- **Curator-nudge event map entry** — `HOOK_EVENT_MAP` was missing the curator-nudge hook; it existed only in skill-forge. Backported so public users get the curator-nudge hook wired correctly.
- **Auto-archive lifecycle hook** — `staleness-check` now runs `getArchiveCandidates` + `archiveDocuments` on session start when lifecycle policy is configured. Fail-open: any error logs and continues, never blocks session startup.

---

## v0.1.6 — Watcher Session Transcript Exclusion

**Bug fix release.** The watcher was processing Claude Code session transcript `.jsonl` files as if they were memory documents, causing SQLite write lock contention that triggered `UserPromptSubmit hook error` on the context-surfacing hook. Watcher now excludes session transcripts explicitly (only `.beads/*.jsonl` is still processed).

v0.1.4 / v0.1.5 / v0.1.7 are version-number bumps with minor doc fixes (tool count correction 25 → 28, hook count fixes, manual hook config reference in `setup-hooks.md`, hook cold start latency notes, stale troubleshooting cleanup).

---

## v0.1.3 — Adaptive Thresholds & Deep Profile Escalation

Context-surfacing moves from absolute score thresholds to ratio-based adaptive thresholds (Tier 1 of the adaptive threshold roadmap). Introduces budget-aware deep-profile escalation that spends remaining hook time budget on query expansion and cross-encoder reranking.

- **Adaptive ratio-based thresholds** — three-layer filtering: activation floor (bail if best result is too weak) + score ratio (keep results within X% of best) + absolute floor (never surface below this). Per profile: `speed` 0.65/0.24/0.18, `balanced` 0.55/0.20/0.15, `deep` 0.45/0.16/0.12. MCP tools remain on fixed absolute thresholds (agents control their own limits).
- **Deep profile budget-aware escalation** — when `CLAWMEM_PROFILE=deep` and the fast path (BM25+vector) finishes under 4s, the remaining time budget is spent on (1) query expansion via LLM to discover candidates keyword+vector missed, and (2) cross-encoder reranking of the top 15 candidates for a deeper relevance signal. Hard stop at 6s; fail-open to fast-path results on GPU failure or timeout. Only fires on `deep`; `speed` and `balanced` unchanged.
- **`deep` profile `minScore` lowered from 0.35 to 0.25** — composite scoring with recency/confidence decay was filtering out all results at 0.35 for vaults with older documents. Validated end-to-end: deep profile returns results in ~2s, well within the 8s hook timeout.
- **Sort results by score before reranking slice** — insertion-order slicing was missing expansion-discovered candidates that ranked highly but arrived later in the pipeline (Codex review finding).
- **Expanded troubleshooting docs** — new entries for snap Bun stdin incompatibility, vector dimension mismatch on fallback model, and balanced vs speed profile retrieval differences.
- README + quickstart warnings against snap Bun installation (snap Bun cannot read stdin, breaks hooks).

---

## v0.1.1 / v0.1.2 — Initial Public Releases

First public releases to npm. Baseline feature set:

- **Hooks + MCP integration** for Claude Code — `session-bootstrap`, `context-surfacing`, `staleness-check`, `decision-extractor`, `handoff-generator`, `feedback-loop`, `precompact-extract`, `postcompact-inject`, `curator-nudge`
- **A-MEM pipeline** — automatic memory note generation, link generation, evolution on document updates
- **QMD retrieval** — BM25 + vector + query expansion + RRF + cross-encoder reranking
- **MAGMA intent classification + graph traversal** — WHY / WHEN / ENTITY / WHAT routing with multi-hop beam search
- **Composite scoring** — half-life decay per content type, attention decay, pin/snooze/forget lifecycle
- **Watcher + embed timer** — systemd user services for continuous vault freshness
- **Curator agent** — 6-phase maintenance workflow for Tier 3 operations agents typically neglect
