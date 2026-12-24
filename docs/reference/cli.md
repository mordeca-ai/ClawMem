# ClawMem CLI reference

Complete command reference for the ClawMem memory engine. Always use the `bin/clawmem` wrapper, which sets GPU endpoint defaults.

## Core commands

```bash
clawmem init                    # Initialize vault (creates SQLite DB)
clawmem status                  # Quick index status
clawmem doctor                  # Full health check (GPU connectivity, index integrity, embedding-geometry canary, sampled vector validation, contradiction-judge config + live smoke test when CLAWMEM_JUDGE_* is set)
```

## Collection management

```bash
clawmem collection add <path> --name <name>   # Add a collection
clawmem collection list                        # List all collections
clawmem collection remove <name>               # Forget the collection in config.yaml
                                                # (does NOT delete indexed rows)
clawmem collection close <name>                # Close it: searches leave it out (see below)
clawmem collection open <name>                 # Take that back
```

`collection remove` only edits `config.yaml` so the collection stops being re-scanned —
existing rows in the SQLite index are untouched. There is deliberately no
collection-level hard delete: as of v0.30.0 **ClawMem physically deletes no document row
on any path** (the fork's former `collection purge` verb, master-harness-t5i0, was
retired at the v0.36 sync for the same reason). Retire unwanted rows with
`memory_forget` or a lifecycle sweep; reclaim disk space out-of-band on the SQLite file.

### Closed collections

Close a collection when only callers with a gate of their own may read it, for example session transcripts.

```bash
clawmem collection close transcripts
CLAWMEM_OPEN_COLLECTIONS=transcripts clawmem search "ferry timetable"   # open for this one call
```

The marker is a row in the index, so every program that opens the index sees it, whatever config it uses. Removing or re-adding the collection does not touch it. It is read on every search: running services and MCP servers need no restart. If it cannot be read, the search is refused. An index from before v0.21.0, without the table `vault_flags`, has nothing closed.

Upper and lower case make no difference: `Transcripts` is the same collection as `transcripts`. The marker also holds the collection's folder. `collection add` and `bootstrap` refuse (exit 3) to register that folder, a folder inside it or one that contains it under another name. A collection closed without a registered folder has no such check; close it again once the folder is registered.

`collection close` rebuilds the stored user profile without the closed text. If that fails, the command exits 1 and says so: the collection is closed, and closing it again repeats the rebuild. The profile and the `CLAUDE.md` files of `update-context` are read by everybody, so they leave out every closed collection, also when `CLAWMEM_OPEN_COLLECTIONS` opens it for the process that writes them. While anything is closed, `update-context` writes no session summaries. It does not clean up a file it wrote before.

While a collection is closed:

| Way in | Answer |
|---|---|
| `search`, `vsearch`, `query`, `list`, `consolidate`, `lifecycle search`, `sweep --dry-run` and `restore --query`, `surface` | Leaves its documents out. The searches still return the full number of hits, and one line on stderr names what was left out. |
| Any of them naming it with `-c`, `--collection` or the session focus, alone or in a list | Refused, exit 3. |
| `log`, `budget`, `reflect`, `profile`, `eval`, `hook context-surfacing` | Refused, exit 3, whichever collection is closed. |
| `diary read`, `causal-audit`, `migrate` | Refused when `_clawmem` is closed. They read no other collection. |
| `clawmem mcp` | Does not start. A running server refuses every tool call. |
| `clawmem serve` | `POST /query` leaves it out, and answers `403` when it is named. See [closed collections in the REST API](rest-api.md#closed-collections). |
| `update`, `embed`, `reindex`, `backup`, `watch`, `doctor` and the rest | Run as before. Their logs do not name its files, and a frontmatter error gives only its line and column. |

`CLAWMEM_OPEN_COLLECTIONS` is a comma-separated list of names, spelled exactly as in the index. A name that does not exist gives a warning and changes nothing else. Set it only for a caller that decides for itself who may read the text, and never in a shell profile.

Closing hides documents from ClawMem's own ways in. The index file, the collection's folder and a Postgres copy stay readable to whoever could read them before. Documents that ClawMem wrote earlier from the closed text, such as handoffs in `_clawmem`, stay open until you close `_clawmem` too.

While something is closed, `vsearch` and `query` without `-c` read the vectors of the open collections once per command and compare all of them. `clawmem vec-compact` keeps that read small. Measured on a vault with about 91,000 open fragments, such a search needs 0.7 to 1.4 GB of memory at its peak.

## Indexing

```bash
clawmem update                  # Index all collections (BM25 only)
clawmem update --embed          # Index + embed in one pass
clawmem mine <dir>                             # Import conversation exports (Claude, ChatGPT, Slack)
clawmem mine <dir> -c convos                   # Import with custom collection name
clawmem mine <dir> --embed                     # Import + embed in one pass
clawmem mine <dir> --dry-run                   # Preview without importing
clawmem mine <dir> --synthesize                # v0.7.2: import + post-import LLM fact extraction
clawmem mine <dir> --synthesize --synthesis-max-docs 50   # Cap synthesis to first 50 conversations (default 20)
clawmem mine <dir> -c convos --backfill-dates  # v0.27.0: derive authored_at for ALREADY-mined docs from
                                               # source transcripts — dry-run report by default
clawmem mine <dir> -c convos --backfill-dates --apply     # Execute the backfill (metadata-only: modified_at,
                                               # stored confidence, and embeddings are never touched)
clawmem reindex                                # Re-scan all collections
clawmem reindex --force                        # Re-read every file, bypassing the content-hash skip
clawmem reindex --enrich                       # Full A-MEM pipeline on all documents
clawmem backfill-meta                          # Fill description/keywords for older rows from source
                                               # frontmatter — dry-run report by default (read-only)
clawmem backfill-meta --apply [-c name] [--limit N]   # Write them and queue those docs for re-embed
clawmem embed                   # Embed all un-embedded fragments (geometry-canary preflight runs first)
clawmem embed --force           # Re-embed everything (clears existing vectors; aborts BEFORE clearing if the canary preflight fails)
clawmem embed --force --force-geometry        # v0.21.0: proceed despite a failed/unavailable canary — vault is tainted until a verified rebuild
clawmem embed --force --recalibrate-canary    # v0.21.0: replace the stored canary baseline after a deliberate model/server change (requires --force)
```

### Conversation Import

`clawmem mine` normalizes and imports conversation exports from multiple AI chat formats:

- **Claude Code JSONL** — session transcripts (`.jsonl`)
- **Claude.ai JSON** — flat messages or privacy export with `chat_messages`
- **ChatGPT JSON** — `conversations.json` with mapping tree
- **Slack JSON** — 2-party DM exports
- **Plain text** — files with `User:`/`Assistant:` markers

Each user+assistant exchange pair becomes one indexed document with `content_type: conversation`. Files are chunked, written to a temporary staging directory, indexed through the standard pipeline (including A-MEM enrichment), then staging is cleaned up.

#### Authorship time (v0.27.0)

Mining preserves **when the content was originally written**: message timestamps are extracted per format (strict RFC3339 for Claude Code / codex / Claude.ai; epoch seconds for ChatGPT / Slack; plain text has none), each exchange chunk is stamped `authored_at` = the max timestamp within that exchange, and synthesized facts inherit their source doc's date. `created_at`/`modified_at` remain filing/update time. Ranking recency, temporal filters ("from March"), and recency windows (postcompact, session bootstrap, `reflect`, profile) all run on **effective time** — `authored_at` when known, `modified_at` otherwise — so a 2025 conversation mined today no longer ranks as if written today. Any vault file may also declare `authored_at:` in frontmatter (full timestamp or date-only `YYYY-MM-DD`, quoted or not).

For vaults mined before v0.27.0, `--backfill-dates` re-derives dates from the source transcripts and applies a **metadata-only** update (dry-run report by default; `--apply` executes; documents whose content no longer matches the source are skipped, never guessed).

#### `--synthesize` (v0.7.2)

Adds a post-import LLM fact extraction pass. After `indexCollection` commits the raw conversations, the synthesis pipeline walks the freshly imported docs and extracts structured facts (`decision`, `preference`, `milestone`, `problem`) plus cross-fact relations via a two-pass LLM pipeline. Each extracted fact is saved as a first-class searchable document alongside the raw conversation exchanges. Cross-fact links bind across conversations in the same batch — not just within a single conversation.

- **Off by default.** Raw mine import semantics are byte-identical when `--synthesize` is omitted.
- **Opt-in user consent required** — each pass drives one additional LLM call per conversation doc.
- **`--synthesis-max-docs N`** caps the number of conversations scanned per run (default 20).
- **Idempotent reruns** — synthesized fact paths are hash-stable, so rerunning over the same collection updates facts in place rather than creating parallel rows. Relation weights are monotone (`MAX(weight, excluded.weight)`).
- **Non-fatal failures** — any LLM failure, JSON parse error, or relation insert error is counted and logged. Synthesis failure never rolls back the mine import.
- See [post-import conversation synthesis](../concepts/architecture.md#post-import-conversation-synthesis-v072) for the full architectural walkthrough.

### Backfilling description and keywords (`backfill-meta`)

The `title`, `description` and `keywords` frontmatter fields are embedded as their own
`frontmatter` fragments, labeled with the field name. `description` has been stored since
v0.10.13. `keywords` is stored in `documents.keywords` as one string: a YAML list is
joined with `", "`, a string is trimmed, and any other type is ignored. Rows indexed before
those columns existed have them empty. The next index pass does not fill them in, because
the content hash covers only the body below the frontmatter, so the row looks unchanged.

`clawmem backfill-meta` fills those rows from their source files:

- It scans active documents that come from files (it skips `api` rows such as hooks or
  saved memories, which have no source file). It re-reads each file's frontmatter the same
  way the indexer does.
- It writes a field only when the source has a non-empty value that differs from the
  stored one. It never clears a stored value.
- It skips rows whose source file is missing, unreadable or has broken frontmatter. It also
  skips rows whose body changed since the last index pass, which the next `update` handles.
  Each skip is counted, and none of them stop the run.
- Without `--apply` it is a dry run: it opens the index read-only and prints what it would
  change. `--apply` writes the fields and deletes every stored vector for each affected
  content hash, so the next `clawmem embed` re-embeds the whole document. Adding a
  frontmatter fragment shifts the fragment numbering, so all of the old vectors have to go.
- `--apply` takes the same lease as `clawmem embed`. If an embed is running, it refuses with
  exit 1 and writes nothing.
- `-c/--collection <name>` limits the scan to one collection. `--limit N` checks at most N
  rows, in collection then path order.
- When several paths share one content hash, each row gets its own fields. The hash is
  re-embedded only when the change is on the alias whose fields the embedder uses: the
  first `collection/path` in sort order. A change on any other alias is counted as
  `noncanonical_only_hashes`.

The last line of output is a `key=value` summary, for example
`backfill-meta: mode=dry-run scanned=… missing_source=… would_update_description=…
would_update_keywords=… rows_to_update=… hashes_to_invalidate=… vectors_to_delete=… … exit=0`.
After an `--apply` run, run `clawmem embed`. The Postgres reindex needs no backfill: it
re-reads frontmatter from the source on every run, and re-embeds a hash whenever its
fragment count changes.

## Vector compaction (`vec-compact`)

```bash
clawmem vec-compact --dry-run                  # Read-only: current vs projected chunk span per collection
clawmem vec-compact --dry-run --json -c docs   # Machine-readable; always include collection "docs"
clawmem vec-compact                            # Rewrite vectors_vec in collection-clustered order
```

The sqlite-vec table `vectors_vec` stores rows in chunks in insert order. After many
incremental re-embeds a small collection's vectors are scattered over most chunks, so a
collection-scoped `vsearch` reads far more chunk data than the collection owns.
`vec-compact` rebuilds the table with rows inserted in (collection, hash, seq) order, so
each collection spans about `ceil(n / chunk_size)` chunks.

- Ordering key per vector: the lexicographically first collection among active documents
  that own its content hash, then hash, then seq numerically. A vector shared by several
  collections is placed with the first one. Vectors with no active document go last.
- Every `(hash_seq, embedding)` pair is kept bit-identically (verified inside the
  transaction before commit). The dimension, `distance_metric=cosine` and any explicit
  `chunk_size` are preserved, and the table keeps its name.
- The rewrite is one `BEGIN IMMEDIATE` transaction (busy timeout at least 15 s). Any error
  rolls back and leaves the original table intact. Rows are copied SQL-side through a TEMP
  table, so SQLite spills about one table's worth of data to its temp directory (set
  `SQLITE_TMPDIR` if `/tmp` is small); the vectors are never loaded into process memory.
  Run it while no embed is running, because the write lock blocks writers for the duration.
- It refuses (exit 1, nothing written) when `vectors_vec` is missing or its schema is not
  the canonical clawmem shape.
- `--dry-run` opens the index read-only. It prints total vectors, total chunks, and for the
  20 largest collections plus any named with repeatable `-c`: the current chunk span and the
  span after compaction. A real run prints the same table with the measured span and the
  elapsed time. `--json` emits the same fields as one object.
- Vector rowids change, so long-lived read-only processes re-read their scoped caches on the
  next query (the data version changes); no restart is needed.

## Search (CLI)

```bash
clawmem search <query>          # BM25 search
clawmem search <query> --vec    # Vector search
clawmem search <query> --hybrid # BM25 + vector (default)
clawmem vsearch <query> -c <collection> -n 10 --min-score 0.3
```

CLI `vsearch` filters `--min-score` against raw vector cosine similarity (default 0.3).
Recency, confidence, and other metadata still affect result order and the displayed
composite `score`; `--json` exposes raw cosine as `searchScore`.

## Bootstrap

```bash
clawmem bootstrap <path> --name <name>   # One-command setup: init + collection + index + embed + hooks + mcp
```

## Watch

```bash
clawmem watch                   # Start file watcher (indexes on .md changes)
```

## Setup

```bash
clawmem setup hooks             # Install Claude Code hooks
clawmem setup hooks --remove    # Remove installed hooks
clawmem setup mcp               # Register MCP server
clawmem setup openclaw                   # Install OpenClaw memory plugin. v0.10.4+ delegates to `openclaw plugins install --force` when the CLI is on PATH (profile-aware via OPENCLAW_STATE_DIR; auto-enabled). Falls back to recursive copy honoring OPENCLAW_STATE_DIR when the CLI is absent.
clawmem setup openclaw --link            # Load-path mode: delegates `openclaw plugins install -l` when CLI is on PATH (records source in plugins.load.paths — NOT a filesystem symlink). In CLI-absent fallback, creates a real symlink (note: OpenClaw v2026.4.11+ discovery skips fallback symlinks).
clawmem setup openclaw --remove          # Uninstall. Tries `openclaw plugins uninstall clawmem --force` first; falls back to manual cleanup at the resolved extensions path for legacy unmanaged installs.
clawmem setup openclaw --help            # Print full flag + env-var reference (v0.10.4+).
clawmem setup curator                    # Install curator agent
```

### `setup openclaw` env vars (v0.10.4+)

Both the delegated and fallback paths honor:

| Env var | Effect |
|---------|--------|
| `OPENCLAW_STATE_DIR` | Override the OpenClaw config root. Plugin installs into `<OPENCLAW_STATE_DIR>/extensions/clawmem`. |
| `OPENCLAW_CONFIG_PATH` | Override the OpenClaw config file path; config root becomes `dirname(OPENCLAW_CONFIG_PATH)`. |
| `OPENCLAW_HOME` | Override the home directory used to resolve the default `~/.openclaw` root. |
| `HOME` / `USERPROFILE` | Standard home-dir env vars; consulted in that order when `OPENCLAW_HOME` is unset. |

```bash
# Install ClawMem into the `dev` profile (~/.openclaw-dev/extensions/clawmem)
OPENCLAW_STATE_DIR=~/.openclaw-dev clawmem setup openclaw
```

## Server

```bash
clawmem serve                            # Start REST API (localhost:7438)
clawmem serve --port 8080                # Custom port
clawmem serve --host 0.0.0.0             # Listen on all interfaces
```

Two environment variables restrict the server. `CLAWMEM_API_TOKEN` requires a bearer token. `CLAWMEM_SERVE_ROUTES` lists the only routes that answer, for example `POST /query,GET /health` ([route limit](rest-api.md#route-limit)).

## Hook execution (internal)

```bash
clawmem hook context-surfacing    # Execute a hook (reads JSON from stdin)
clawmem hook decision-extractor
clawmem hook handoff-generator
clawmem hook feedback-loop
clawmem hook precompact-extract
clawmem hook session-bootstrap
clawmem hook staleness-check
clawmem hook curator-nudge
```

## IO6 surface commands (daemon integration)

For non-hook integrations where a host process needs to inject context programmatically (e.g., daemon mode, custom orchestrators):

```bash
echo "user query" | clawmem surface --context --stdin     # Per-prompt context injection
echo "session-id" | clawmem surface --bootstrap --stdin    # Per-session bootstrap
```

## Analysis

```bash
clawmem reflect [N]             # Cross-session reflection (last N days, default 14)
clawmem consolidate [--dry-run] # Find and archive duplicate low-confidence documents
```

## Backup

```bash
clawmem backup                                 # Snapshot to ~/.cache/clawmem/backups/, keep 7
clawmem backup --dest /path/to/backups         # Custom destination directory
clawmem backup --keep 14                       # Custom retention count
```

**v0.10.8+ (master-harness-t5i0).** Prior to this there was no backup mechanism for
the ClawMem SQLite index at all — a scope-guard incident during unrelated testing hard
deleted 3566 pre-existing document rows with no recovery path available, because
nothing had ever snapshotted the DB. `clawmem backup` produces a consistent, compacted
copy of the live index at `<dest>/index-<timestamp>.sqlite` via SQLite's `VACUUM INTO`
(the `bun:sqlite`-native equivalent of `sqlite3 <db> ".backup <dest>"` — a single
transactional statement, no external `sqlite3` binary required, safe to run against a
live, in-use database). After each backup, files beyond the retention count (default
7, oldest first) are pruned automatically.

| Env var | Default | Description |
|---|---|---|
| `CLAWMEM_BACKUP_DIR` | `~/.cache/clawmem/backups` (or `$XDG_CACHE_HOME/clawmem/backups`) | Backup destination directory |

### Scheduling

`clawmem backup` does not install its own timer — run it periodically via systemd or
cron. Example systemd user timer (daily at 03:15):

```ini
# ~/.config/systemd/user/clawmem-backup.service
[Unit]
Description=ClawMem index backup

[Service]
Type=oneshot
ExecStart=%h/path/to/clawmem/bin/clawmem backup
```

```ini
# ~/.config/systemd/user/clawmem-backup.timer
[Unit]
Description=Daily ClawMem index backup

[Timer]
OnCalendar=*-*-* 03:15:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now clawmem-backup.timer
```

Or via cron:

```cron
15 3 * * * /path/to/clawmem/bin/clawmem backup >> ~/.cache/clawmem/backup.log 2>&1
```
## Lifecycle & retention

```bash
clawmem lifecycle status                    # Lifecycle stats + active policy
clawmem lifecycle sweep [--dry-run]         # Archive stale docs per policy (reversible)
clawmem lifecycle search <query>            # Search archived docs (FTS, no restore)
clawmem lifecycle restore --query <term> | --collection <name> | --all
```

`sweep` archives only; `restore` reverses it. **ClawMem physically deletes no document row
on any path** (v0.30.0) — `purge_after_days` is inert, and a sweep that sees it configured
says so. To reclaim disk space, act on the SQLite file out-of-band; that is deliberately
outside ClawMem's mutation contract.

## Causal witness migration (s342)

```bash
clawmem migrate causal-witnesses --preflight [--out <manifest.json>]
clawmem migrate causal-witnesses --resolve-unmaterializable keep-weight|retire-edge \
    --manifest <file> --edge <src>:<tgt> [--edge ...] [--note <text>] [--apply]
clawmem migrate causal-witnesses --restore-edge <src>:<tgt> [--apply]
```

Operator surface for pre-cut causal edges the writer refuses to touch (zero witness
sightings + metadata that cannot yield a valid witness). `--preflight` runs the census —
scoped to edges whose BOTH endpoints are observation-lane documents, so Beads dependency
edges and other producers never enter it — and classifies each edge as *materializable*
(valid old-writer metadata; resolves itself lazily, no action needed) or *unresolved*.
Run it (and resolve or accept the result) **before** setting `CLAWMEM_CAUSAL_WRITER=on`.

Resolution is explicit-selection only (`--edge` per edge; bulk "all qualifying" does not
exist), refuses *materializable* entries outright (valid old-writer evidence is never
retired here), and is manifest-bound: `--apply` recomputes each row's version-tagged
full-row fingerprint under the write lock and refuses rows that changed since the preview
(`STALE`). `keep-weight` writes the single operator-ratified legacy witness carrying the
edge's current weight; `retire-edge` moves the complete row into the non-pruned
`retired_causal_edges` archive and deletes it from the active graph in one transaction.
`--restore-edge` is the reversal: a plain fail-closed INSERT — if another edge now
occupies the key, the restore is refused and both the occupying edge and the archive row
stay untouched.

## Causal writer audit (s342)

```bash
clawmem causal-audit [--limit N] [--json]      # recent causal_runs (mode, outcome, counts, timing)
clawmem causal-audit --run <run_key> [--json]  # one run + its scoped events
```

Read-only inspection over `causal_runs`/`causal_run_events` — the shadow-mode calibration
surface. Every invocation in `shadow`/`on` writes one run row (no-call outcomes such as
`skipped_budget`/`no_candidates` included) with document/pair/write-scope events carrying a
named disposition per filter.

## Offline eval harness

```bash
clawmem eval run --gold <file.jsonl> [--profile query] [--limit N] [--min-examples N] [--audited] [--out <dir>] [--db <snapshot>] [--json]
```

Replays gold-labeled queries through the real `query` tool handler and scores retrieved documents against hand-labeled evidence (doc-level Jaccard, precision/recall@k, hit@k, MRR). Writes `run.json` + `report.md`; touches no retrieval, lifecycle, or telemetry state (normal inference caches may populate, as in any live query). Exits `1` when the trust gate fails (too few scored examples, unresolved gold refs, or no `--audited` label-audit attestation). Gold schema, trust gates, and A/B workflow: [docs/guides/eval-harness.md](../guides/eval-harness.md).

## Session focus topic (v0.9.0)

Per-session topic biasing for the context-surfacing hook. Writes a focus file at `~/.cache/clawmem/sessions/<session_id>.focus` that steers query expansion, reranking, snippet extraction, and applies a post-composite-score topic boost (1.4× match, 0.75× demote, NO-OP on zero matches). Session-scoped — never writes to SQLite or mutates any lifecycle column.

```bash
clawmem focus set "<topic>"                        # uses CLAUDE_CODE_SESSION_ID / CLAUDE_SESSION_ID / CLAWMEM_SESSION_ID env
clawmem focus set "<topic>" --session-id <id>      # explicit session id
clawmem focus show                                 # reads session id from env
clawmem focus show --session-id <id>
clawmem focus clear                                # uses env-resolved session id
clawmem focus clear --session-id <id>
```

The session ID is resolved from `--session-id <id>`, then `CLAUDE_CODE_SESSION_ID` (set by Claude Code), then `CLAUDE_SESSION_ID`, then `CLAWMEM_SESSION_ID`. `CLAWMEM_SESSION_FOCUS` env var is a debug-only override that does NOT provide per-session scoping on multi-session hosts. `CLAWMEM_FOCUS_ROOT` overrides the focus file root directory for hermetic testing.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `CLAWMEM_EMBED_URL` | `http://localhost:8088` | Embedding server |
| `CLAWMEM_EMBED_API_KEY` | — | API key for cloud embedding |
| `CLAWMEM_EMBED_MODEL` | `embedding` | Model name for embedding requests |
| `CLAWMEM_EMBED_MAX_CHARS` | *derived* | Max chars per embedding input. Unset = derived from the endpoint's advertised `context_length` (ollama `/api/show`) x `CLAWMEM_EMBED_CHARS_PER_TOKEN`; falls back to 2048 tokens when unavailable. Setting it pins the cap. |
| `CLAWMEM_EMBED_CHARS_PER_TOKEN` | `2` | Conservative chars-per-token used to convert the advertised token context into a char budget |
| `CLAWMEM_EMBED_CONTEXT_PROBE_TIMEOUT_MS` | `5000` | Deadline for the one-shot `/api/show` context probe (also capped by `CLAWMEM_REMOTE_FETCH_TIMEOUT_MS`) |
| `CLAWMEM_EMBED_TPM_LIMIT` | `100000` | Tokens-per-minute limit for cloud embedding pacing |
| `CLAWMEM_EMBED_DIMENSIONS` | — | Output dimensions for OpenAI `text-embedding-3-*` models |
| `CLAWMEM_LLM_URL` | `http://localhost:8089` | LLM server |
| `CLAWMEM_LLM_API_KEY` | — | Bearer token for an authenticated remote LLM endpoint |
| `CLAWMEM_LLM_MODEL` | `qwen3` | Model name sent to the configured LLM endpoint |
| `CLAWMEM_LLM_REASONING_EFFORT` | — | Optional top-level `reasoning_effort` field for Chat Completions endpoints that support it (for example OpenAI reasoning models). Leave unset for llama-server/vLLM unless explicitly supported. |
| `CLAWMEM_LLM_NO_THINK` | `true` | Append `/no_think` to remote prompts; set `false` for standard OpenAI models and other endpoints that reject or treat it as literal prompt text |
| `CLAWMEM_JUDGE_URL` / `_PROVIDER` / `_MODEL` / `_API_KEY` / `_NO_THINK` / `_STRUCTURED` | (none) | **v0.29.0.** The contradiction **judge** — task-scoped endpoint for contradiction classification (decision-extractor hook + merge-time gate), independent of the global `CLAWMEM_LLM_*` vars. Unset ⇒ contradiction analysis is disabled (audited no-op). Full table + lane semantics: [inference services](../guides/inference-services.md#contradiction-judge). |
| `CLAWMEM_RERANK_URL` | `http://localhost:8090` | Reranker server |
| `CLAWMEM_RERANK_API_KEY` | — | Bearer token for an authenticated remote reranker endpoint |
| `CLAWMEM_NO_LOCAL_MODELS` | `false` | Block node-llama-cpp auto-downloads |
| `CLAWMEM_PROFILE` | `balanced` | Performance profile: `speed` (BM25 only), `balanced` (BM25+vector), `deep` (BM25+vector+expansion+reranking) |
| `CLAWMEM_VAULTS` | — | JSON map of vault name to SQLite path |
| `CLAWMEM_API_TOKEN` | — | Bearer token for REST API auth |
| `CLAWMEM_OPEN_COLLECTIONS` | — | Comma-separated [closed collections](#closed-collections) that this process may read. Unset → none |
| `CLAWMEM_SERVE_ROUTES` | — | Allowlist of the routes `clawmem serve` answers, e.g. `POST /query,GET /health`. Unset → all |
| `CLAWMEM_ENABLE_AMEM` | enabled | A-MEM note construction during indexing |
| `CLAWMEM_ENABLE_CONSOLIDATION` | disabled | Background consolidation worker (light lane, 5-min interval). **v0.8.2:** every tick wraps in a `worker_leases` row (`light-consolidation` key) so dual-host (`clawmem watch` + `clawmem mcp`) is safe. Hosted by either `cmdWatch` (canonical, long-lived) or `cmdMcp` (per-session fallback). |
| `CLAWMEM_CONSOLIDATION_INTERVAL` | `300000` | Light-lane worker interval in ms |
| `CLAWMEM_HEAVY_LANE` | disabled | **v0.8.0.** Enable the quiet-window heavy maintenance lane (second consolidation worker with DB-backed lease + stale-first batching + `maintenance_runs` journaling). See [heavy maintenance lane](../concepts/architecture.md#heavy-maintenance-lane-v080). **v0.8.2:** canonical host is `clawmem watch`; `clawmem mcp` retains the same gate as a fallback host but emits a stderr warning advising operators to move heavy-lane hosting to the watcher because per-session stdio MCPs may never be alive during the configured quiet window. |
| `CLAWMEM_HEAVY_LANE_INTERVAL` | `1800000` | **v0.8.0.** Heavy-lane tick interval in ms (default 30 min, min 30 s). |
| `CLAWMEM_HEAVY_LANE_WINDOW_START` | — | **v0.8.0.** Start hour (0-23) of the quiet window. Unset → no window. |
| `CLAWMEM_HEAVY_LANE_WINDOW_END` | — | **v0.8.0.** End hour (0-23, exclusive). Supports midnight wrap (22→6). |
| `CLAWMEM_HEAVY_LANE_MAX_USAGES` | `30` | **v0.8.0.** Max `context_usage` rows in the last 10 min before the heavy lane skips with `reason='query_rate_high'`. |
| `CLAWMEM_HEAVY_LANE_OBS_LIMIT` | `100` | **v0.8.0.** Phase 2 stale-first observation batch size for the heavy lane. |
| `CLAWMEM_HEAVY_LANE_DED_LIMIT` | `40` | **v0.8.0.** Phase 3 stale-first deductive candidate batch size for the heavy lane. |
| `CLAWMEM_HEAVY_LANE_SURPRISAL` | `false` | **v0.8.0.** When `true`, seed Phase 2 with k-NN anomaly-ranked doc ids from `computeSurprisalScores` instead of stale-first ordering. Degrades to stale-first on vaults without embeddings. |
| `CLAWMEM_SESSION_FOCUS` | — | **v0.9.0 §11.4.** Debug-only override for the session focus topic. NOT session-scoped — do not use in multi-session deployments. Use `clawmem focus set <topic> --session-id <id>` instead. |
| `CLAWMEM_FOCUS_ROOT` | `~/.cache/clawmem/sessions` | **v0.9.0 §11.4.** Override directory for per-session focus files. Primarily for hermetic testing. |
| `CLAWMEM_BACKUP_DIR` | `~/.cache/clawmem/backups` | **v0.10.8+.** Destination directory for `clawmem backup`. See [Backup](#backup). |
| `INDEX_PATH` | `~/.cache/clawmem/index.sqlite` | Override default vault path |

The `bin/clawmem` wrapper sets endpoint defaults. Always use it instead of `bun run src/clawmem.ts` directly.
