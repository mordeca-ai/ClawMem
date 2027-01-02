# ClawMem REST API reference

HTTP REST API for non-MCP clients, web dashboards, cross-machine access, and **OpenClaw agent tools**. Required for OpenClaw integration — the memory plugin serves 5 agent tools (search, get, session_log, timeline, similar) via this API. See the [OpenClaw plugin guide](../guides/openclaw-plugin.md) for details.

## Start the server

```bash
./bin/clawmem serve                          # localhost:7438, no auth
./bin/clawmem serve --port 8080              # custom port
CLAWMEM_API_TOKEN=secret ./bin/clawmem serve # with bearer token auth
CLAWMEM_SERVE_ROUTES="POST /query,GET /health" ./bin/clawmem serve # only these two routes
```

## Authentication

Set `CLAWMEM_API_TOKEN` to require `Authorization: Bearer <token>` on all requests. If unset, access is open (localhost-only by default).

## Route limit

Set `CLAWMEM_SERVE_ROUTES` to the routes this server should answer. Callers that only search need no `/export` and no write routes.

```bash
CLAWMEM_SERVE_ROUTES="POST /query,GET /health" clawmem serve
```

- Each entry is `METHOD /path`, separated by commas, spelled as in the tables below. A parameter stays a placeholder: `GET /documents/:docid`. `POST /query` is the `clawmem query` pipeline that `clawmem serve` adds to these routes.
- Unset: every route answers.
- Set: only the listed routes answer. Every other request gets `403` with a JSON error that names the setting. This covers `HEAD` and unknown methods and paths. The request body is not read.
- A request without a valid token still gets `401`, whether its route is open or not.
- A CORS preflight (`OPTIONS`) is answered as before. It returns no data and runs no route.
- An empty value or an unknown entry stops the start with a non-zero exit code.
- The start-up output lists the open routes, or `all`.

The [OpenClaw plugin](../guides/openclaw-plugin.md) agent tools need `POST /search`, `GET /documents/:docid`, `GET /sessions`, `GET /timeline/:docid` and `GET /graph/similar/:docid`. List them if that plugin uses this server.

## Closed collections

While a [collection is closed](cli.md#closed-collections) in the index and `CLAWMEM_OPEN_COLLECTIONS` does not open it for this server:

- `POST /query` leaves its documents out. A request that names it, with `collection` or through the focus of its `session_id`, gets `403`. The server goes on.
- An unscoped `POST /query` under a short `CLAWMEM_QUERY_VEC_DEADLINE_MS` or `CLAWMEM_QUERY_BUDGET_MS` answers from words only, on every call: the vector stage has to read all open vectors each time, and the deadline ends it. The answer is marked `degraded`. Name the collection to get vector results.
- `GET /health`, `GET /lifecycle/status`, `POST /reindex`, `POST /graphs/build` and the `pin`, `snooze` and `forget` routes answer as before.
- Every other route gets `403`, and the server does not start (exit 3) with one of them open. Limit the routes with `CLAWMEM_SERVE_ROUTES`.

## Endpoints

### Health & stats

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness probe — returns status, version, doc count |
| GET | `/stats` | Full index statistics with collection list |

### Search & retrieval

| Method | Path | Description |
|--------|------|-------------|
| POST | `/search` | Direct search with mode selection |
| POST | `/retrieve` | Smart retrieve with auto-routing |

**POST /search**

```json
{
  "query": "authentication decisions",
  "mode": "hybrid",
  "collection": "notes",
  "compact": true,
  "limit": 10
}
```

Modes: `auto`, `keyword`, `semantic`, `hybrid`.

`hybrid` (and `auto` for queries longer than three words) runs the same fusion+rerank pipeline as CLI `clawmem query`, minus LLM query expansion: BM25 and vector legs are RRF-fused, the top `max(limit, 30)` candidates are reranked through the configured reranker, and the two signals are blended (since v0.36.25; before that it was an un-reranked max-score merge).

**POST /retrieve**

```json
{
  "query": "why did we choose JWT",
  "mode": "auto",
  "compact": true,
  "limit": 10
}
```

Modes: `auto`, `keyword`, `semantic`, `causal`, `timeline`, `hybrid`.

Auto-routing classifies the query (shared signal set with the MCP classifier since v0.32.0 — phrasings like "why were" and "because we" route causal on both surfaces):
- Causal queries → the shared intent-aware causal pipeline: intent-weighted RRF anchors, a bounded one-hop causal traversal in both directions, adaptive graph traversal, MPFP, and reranking (through v0.31.0 this route was anchor-only RRF)
- Timeline queries → session history
- Short keyword queries → BM25
- Conceptual queries → vector
- Everything else → hybrid (BM25 + vector, RRF-fused and reranked, same as `/search` `mode=hybrid`)

The REST surface filters nothing internally: `/retrieve` returns `_clawmem` system documents in every mode, including graph-discovered ones on the causal route. Entity co-occurrence expansion does not run on REST (its only home is the MCP `intent_search` tool). A REST-wide visibility option may arrive in a later release.

```bash
# Example: causal query
curl -X POST http://localhost:7438/retrieve \
  -H 'Content-Type: application/json' \
  -d '{"query": "why did we switch to JWT", "compact": true}'

# Example: keyword search
curl -X POST http://localhost:7438/search \
  -H 'Content-Type: application/json' \
  -d '{"query": "CLAWMEM_EMBED_URL", "mode": "keyword"}'
```

### Documents

| Method | Path | Description |
|--------|------|-------------|
| GET | `/documents/:docid` | Single document by 6-char hash prefix |
| GET | `/documents?pattern=...` | Multi-get by glob pattern |

```bash
curl http://localhost:7438/documents/a1b2c3
curl http://localhost:7438/documents?pattern=notes/*.md
```

### Timeline & sessions

| Method | Path | Description |
|--------|------|-------------|
| GET | `/timeline/:docid` | Temporal neighborhood (before/after) |
| GET | `/sessions` | Recent session history |

```bash
curl http://localhost:7438/timeline/a1b2c3?before=3&after=3
curl http://localhost:7438/sessions?limit=5
```

### Graph traversal

| Method | Path | Description |
|--------|------|-------------|
| GET | `/graph/causal/:docid` | Directed causal edge records with fact-pair witnesses |
| GET | `/graph/similar/:docid` | k-NN semantic neighbors |
| GET | `/graph/evolution/:docid` | Document evolution timeline |
| POST | `/graphs/build` | Build temporal backbone and/or semantic graph |

```bash
curl http://localhost:7438/graph/causal/a1b2c3?direction=both&depth=3
curl http://localhost:7438/graph/similar/a1b2c3?limit=5
```

**GET /graph/causal/:docid** returns `{ docid, direction, depth, count, truncated,
links }` where each link is a directed edge record: invariant
`sourceDocId`/`targetDocId`, separate traversal provenance
(`predecessorDocId`/`depth`/`direction`), `weight`, `evidenceCount`, and up to 3
fact-pair `witnesses` (ordinals, fact snapshots, reasoning, confidence,
`strongestAt`/`lastSeenAt`, `legacy`). One combined 50-edge budget spans both
directions, and the complete JSON body is capped at 64 KiB with whole-edge
truncation (`truncated: true`). Multi-hop chain quality is experimental — depth
> 1 records are per-edge evidence, not a verified chain.

**POST /graphs/build**

```json
{ "graph_types": ["all"], "semantic_threshold": 0.7 }
```

Response (v0.28.0+):

```json
{ "temporal": 12, "semantic": 43, "temporalTotal": 541, "semanticTotal": 3878 }
```

`temporal` / `semantic` are edges **newly written by this call** — inserts are idempotent, so a
rebuild over an unchanged corpus correctly returns `0`. `temporalTotal` / `semanticTotal` are
edges of that type **currently in the active graph** (both endpoints active). `0 new` does not
mean the graph is empty; read the total.

Unlike the MCP `build_graphs` tool, which returns only the graph types you requested, this
endpoint always emits all four keys — that is its pre-existing shape, kept so existing callers
do not break.

### Lifecycle

| Method | Path | Description |
|--------|------|-------------|
| GET | `/lifecycle/status` | Active/archived/pinned/snoozed counts |
| POST | `/lifecycle/sweep` | Archive stale docs (dry_run default). Archives only — never deletes |
| POST | `/lifecycle/restore` | Restore archived docs |

### Document mutations

| Method | Path | Description |
|--------|------|-------------|
| POST | `/documents/:docid/pin` | Pin/unpin a document |
| POST | `/documents/:docid/snooze` | Snooze until a date |
| POST | `/documents/:docid/forget` | Deactivate a document |

### Maintenance

| Method | Path | Description |
|--------|------|-------------|
| GET | `/collections` | List all collections |
| GET | `/profile` | Get user profile |
| POST | `/reindex` | Trigger re-scan |
| POST | `/graphs/build` | Rebuild temporal + semantic graphs |
| GET | `/export` | Full vault export as JSON |

## Response format

All responses are JSON. Search/retrieve responses include:

```json
{
  "query": "authentication",
  "mode": "hybrid",
  "reranked": true,
  "count": 3,
  "results": [
    {
      "docid": "a1b2c3",
      "path": "notes/auth.md",
      "title": "Authentication Decision",
      "score": 0.847,
      "contentType": "decision",
      "snippet": "We chose JWT for authentication because..."
    }
  ]
}
```

`reranked` appears only on hybrid responses. It is `true` when the reranker scored the candidates. It is `false` when the reranker threw or returned only degenerate (near-zero) scores; the results are then in fused order, and `rerankFallback` gives the reason (`error: ...` or `degenerate`). A reranker failure never turns into a 500.

When `compact=false`, results include `modifiedAt`, `confidence`, and full `body` instead of `snippet`.

## Running as a systemd service

For production deployments (especially OpenClaw), run the REST API as a persistent service instead of relying on the plugin's `spawnBackground()`:

```bash
cat > ~/.config/systemd/user/clawmem-serve.service << 'EOF'
[Unit]
Description=ClawMem REST API server
After=default.target

[Service]
Type=simple
ExecStart=%h/clawmem/bin/clawmem serve --port 7438
Restart=on-failure
RestartSec=5
Environment=CLAWMEM_API_TOKEN=your-secret-here

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now clawmem-serve.service
```

When running as a systemd service, set `enableTools: true` and `servePort: 7438` in the OpenClaw plugin manifest — the plugin will connect to the existing server instead of spawning its own.

For remote GPU setups, add environment overrides (same pattern as the [watcher service](../guides/systemd-services.md#remote-gpu)):

```ini
Environment=CLAWMEM_EMBED_URL=http://gpu-host:8088
Environment=CLAWMEM_LLM_URL=http://gpu-host:8089
Environment=CLAWMEM_LLM_MODEL=qwen3
Environment=CLAWMEM_RERANK_URL=http://gpu-host:8090
```

## CORS

The server allows `localhost:*` origins for local frontend development.
