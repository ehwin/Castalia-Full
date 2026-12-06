[中文](README.zh-CN.md) | **English**

# Castalia-Full — federation bus · global reflection · aggregate star map

> **The engine is not in this repo.** What lives here is the layer that turns several Castalia memory banks into one network: the bus process (cross-bank retrieval and member negotiation), global reflection (cross-bank LLM consolidation landing in a `reflect` master bank), and an aggregate star map that sees every bank.

The version comes from `VERSION` at the repo root (currently **1.27.0**, the same as Lite — the core is synced one-way by `scripts/sync_core.py`). `npm run build` first runs `scripts/gen_version.mjs` to generate `src/version.ts`; the `version` field in `package.json` is just package metadata.

---

## Three-line start

```bash
npm install && npm run build                    # build core + bus (dist/index.js, dist/fedServer.js)
python scripts/smoke_test.py                    # core CRUD self-check, no embedding needed
MCP_TOOLS=all node dist/index.js                # single-process full toolset; for the bus see §4.5 and §5
```

`dist/` is committed, so a clone runs as-is; re-run `npm run build` after editing source. **`MCP_TOOLS` defaults to `agent`, and `reflect_all` / `memory_search_all` are in the `admin` group** — if you never widen it, you simply will not see them, which is the number one reason people think "this repo's features are not working".

---

## 1. How this differs from Castalia (Lite)

| | **Castalia (Lite)** | **Castalia-Full (this repo)** |
|---|---|---|
| Role | Engine core source; ordinary memory bridges run it | **Bus interface layer**: core copied from Lite, plus bus / global reflection / aggregate view |
| MCP tool count | 32 | **34** (extra `reflect_all`, `memory_search_all`); the bus process adds `federation_members` |
| Engine source | The only authority | Copied from Lite by `scripts/sync_core.py`; **never hand-edit the core** |
| Code owned here | — | `src/index.ts`, `src/version.ts`, `src/fedServer.ts`, `src/reflectAll.ts`, `src/federation/` |
| Write scope | Its own banks | Its own banks + the `project=reflect` master bank (**source banks are always read-only**) |
| Front end | Consumer | `web/` is the **single front-end source**, pushed to every endpoint by `sync_frontend.py` |

One-line mnemonic: **Lite decides what a memory looks like; Full decides how several memories are seen together.** Use Lite for a single instance; you only need this repo for cross-bank retrieval, one consolidated view, or a star map over all banks.

## 2. Three repos

```
Castalia (Lite)  ──sync_core.py (one-way core copy)──▶  Castalia-Full
  engine core / ordinary memory bridge                  bus layer → run/Castalia-Federation
  · src/*.ts is the only authority                     ├─ 3314 bus (fedServer, MCP over HTTP)
  · VERSION is the version anchor                      ├─ dist/index.js = core + 2 bus tools
      │                                                └─ 3348 aggregate star map
      └──architecture backport (manual)──▶ Castalia-Anima  affect variant, own engine line and version
```

- **One-way core**: Lite → Full, driven only by `sync_core.py`. Editing `src/db.ts` or `src/search.ts` directly in Full gets overwritten by the next sync and flagged as drift by `check_parity.mjs`.
- **Anima is a reference column**: in `check_parity.mjs`, missing Anima entries only warn and do not affect `ok` — it has its own engine line and does not share Lite's version.
- **Output isolation**: global reflection writes to its own instance's `reflect` bank. It never overwrites source banks and never replaces a consumer's local reflection. Consumers (such as AIRI) read Full and Anima separately and keep their own provenance markers.

## 3. Runtime layout

| Process | Entry | Default port | Responsibility |
|---|---|---|---|
| Engine entry | `dist/index.js` (`bin: castalia`) | — (stdio) | Full core + `reflect_all` + `memory_search_all` |
| Bus process | `dist/fedServer.js` (`bin: castalia-federation`) | — (stdio) | `memory_search_all` + `federation_members`, **read-only** to members |
| Bus HTTP bridge | mcp-proxy wrapping `fedServer.js` | **3314** | MCP over HTTP for containers / remote / other processes |
| Web console | `web/server.mjs` (binds `127.0.0.1` only) | **3345** (`WEB_PORT`) | Per-scope star map / aggregate / bank management |
| Aggregate star map | same, `scope=federation` | conventionally **3348** | One process rendering every bank of every member |

All ports are configurable: the bus bridge port lives in the tray config's `federation` section, the star map is `WEB_PORT`. The bus process itself only speaks stdio — **wrap it in mcp-proxy yourself when you want HTTP**, mirroring the memory bridge.

## 4. Quick Start

### 4.1 Build

```bash
npm install
npm run build        # gen_version.mjs → tsc -p tsconfig.build.json
python scripts/smoke_test.py    # core CRUD round trip, no embedding service
```

`dist/` must contain both `index.js` (core) and `fedServer.js` (bus). With only the former it is just another Lite copy, and `deploy_runtime.py` rejects that artifact.

### 4.2 Align with Lite (after every Lite release)

```bash
py scripts/sync_core.py            # check only: core hashes + bus self-test, non-zero on drift
py scripts/sync_core.py --apply    # pull the core from ../Castalia
py scripts/port_bus_entry.py       # rebuild src/index.ts = Lite entry + the two bus tools
```

`sync_core.py` is this repo's gatekeeper: core drift means the bus is running a different engine; missing bus tools mean an empty shell. Both are failures.

### 4.3 Embedding service

```bat
scripts\start-embed.bat
```

Listens on `http://127.0.0.1:11436`, 1024 dims by default. Any Ollama-compatible `/api/embed` also works, `EMBED_MODE=api` uses an OpenAI-compatible endpoint, and `EMBED_MODE=none` needs no embedding service at all. Switching models only requires changing `embedding.dim` / `EMBEDDING_DIM`: on a dimension change the engine rebuilds the vec table and clears the embedding cache while `memory` / `facts` text and relationships stay untouched.

### 4.4 Wire it into an MCP client

```json
{
  "mcpServers": {
    "castalia-full": {
      "command": "node",
      "args": ["/abs/path/Castalia-Full/dist/index.js"],
      "env": { "MEMORY_DB_DIR": "/abs/path/banks/full", "REFLECT_DIR": "/abs/path/banks/full",
               "MCP_TOOLS": "all", "REFLECT_LLM_API_KEY": "sk-..." }
    }
  }
}
```

Or generate one with `python scripts/setup.py claude|opencode|cursor|vscode|codex|hermes`.

> ⚠️ `MCP_TOOLS` defaults to `agent` (7 read-only tools). **`reflect_all` and `memory_search_all` are in the `admin` group** and stay invisible unless you widen it.

### 4.5 Start the bus

Member list (`FEDERATION_MEMBERS`):

```jsonc
[
  { "id": "lite-a", "transport": "local-dir", "target": "/abs/path/banks/a" },
  { "id": "full",   "transport": "local-dir", "target": "/abs/path/banks/full" },
  { "id": "anima",  "label": "Castalia Anima", "variant": "anima",
    "capabilities": ["emotion"], "target": "http://127.0.0.1:<port>/mcp" }
]
```

```bash
MEMORY_DB_DIR=/abs/path/banks/full \
FEDERATION_MEMBERS="$(cat members.json)" \
  node dist/fedServer.js
```

### 4.6 Start the star map

```bash
cd web && npm install
WEB_PORT=3348 FEDERATION_MEMBERS="$(cat members.json)" node server.mjs
```

Open `http://127.0.0.1:3348/?scope=federation`. The aggregating instance's own bank may be empty — all data comes from members. When the URL omits `scope`, the server infers it from whether federation members are configured, so you never get an empty zero-node graph by accident.

---

## 5. Bus interface

### 5.1 Member registration (three sources, stackable)

| Method | Variable | Description |
|---|---|---|
| Declarative | `FEDERATION_MEMBERS` | `[{id,label,variant,capabilities,transport,target}]`, recommended |
| Legacy | `FEDERATION_DIRS` | `[{name,dir}]`; each entry becomes a `local-dir` member, behaviour unchanged |
| Star-map registry | `GRAPH_MEMBERS_FILE` | Defaults to `<MEMORY_DB_DIR>/../federation-viz.json`; written by the Members page, **host-only** (checks remote address / Host / Origin / `sec-fetch-site`) |

`transport` is inferred from target when absent: `http(s)` → `mcp-http`, anything else → `local-dir`. A bad config (not an array, broken JSON) prints one stderr line and is treated as "no members" — **it never stops the service from starting**. If transport and target shape disagree, target wins with a warning.

- `local-dir`: reads same-machine bank files directly (`<project>/<memType>/memory.sqlite`, plus legacy `project-<name>.sqlite`); microsecond cost.
- `mcp-http`: any MCP endpoint exposing `memory_search` — **zero changes on the remote side**; Lite instances and other memory implementations both work.

### 5.2 The two tools

**`memory_search_all`** — cross-member retrieval. Parameters: `query`, `topK` (default 5, max 50, **counted per member**), `members` (restrict to given ids). Each hit carries `instance` / `member` / `project` / `memType` / `id` / `score`. Any member failure goes into `errors[]` and **is never disguised as "no hits"**. Results are not merged with local engine logic — the semantics of interop belong to the caller.

**`federation_members`** — the member roster: transport, variant, declared capabilities, bank count and memory totals, for capability negotiation (for example taking only members with `capabilities:["emotion"]`) and for debugging. Adding a new member kind means adding a provider under `src/federation/` (implement `FedProvider`'s `available()` / `describe()` / `search()`, plus `libraries()` if it can read files directly).

### 5.3 Global reflection `reflect_all`

Scans the active memories of **all** members → feeds batches to an LLM → dedupe / merge / distil → writes into the `project=reflect` master bank. Parameters: `dryRun`, `projects` (only these banks), `maxTotal` / `maxPerLib` (explicit sampling budgets; full scan by default), `all` (ignore the ledger and rescan everything — expensive).

Boundaries: only active rows in the `memory` table are scanned (**conversation logs are not analysed**), source banks are opened read-only, and a single bank's failure only affects that bank.

### 5.4 Long jobs and receipts

A full global reflection is not something one HTTP request can carry. Measured: 85 banks / 2395 active memories ≈ 200 batches at 13–45s each is 1–1.5 hours per round. The old implementation sat behind a 300s request timeout, so **normal work got recorded as "reflection failed"**.

The current contract:

- `POST /api/reflect/run` returns a `jobId` immediately; the job runs in the background.
- `GET /api/reflect/job/:id` polls progress and results; at most 20 jobs are kept in memory, evicting non-running ones first.
- The timeout is now only a backstop: **3 hours** by default (`REFLECT_JOB_TIMEOUT_MS`), no longer a failure criterion.
- Scripts that want the old synchronous behaviour can pass `sync: true` (same 3-hour backstop). Every round's result is appended to `reflect-history.jsonl` — failure reasons are written there instead of vanishing into a toast.

## 6. Cost controls for reflection and global reflection

| Mechanism | Persisted to | Purpose |
|---|---|---|
| **Incremental ledger** | `reflect-ledger.sqlite` (`REFLECT_LEDGER_FILE` relocatable) | Keyed by `instance+project+id+content hash`; by default only rows never covered by any round are processed. Changed content changes the hash and gets re-covered |
| **Batch cache** | `reflect-batch-cache.sqlite` (`REFLECT_CACHE_FILE`) | Key = system+user+model; a hit reuses the previous LLM output. TTL 168h by default (`REFLECT_CACHE_TTL_HOURS`) |
| **Failure backoff** | `reflect-state-<project>.json` | After an automatic reflection failure, wait at least 1h (`REFLECT_FAIL_BACKOFF_HOURS`); explicit tool calls are not throttled. Prevents "every bridge restart retries the same batch" |
| **LLM retries** | — | 3 attempts, 180s timeout per call (`REFLECT_LLM_RETRIES` / `REFLECT_LLM_TIMEOUT_MS`); half-open connections count as retryable |

Batch size: 12 records (`REFLECT_ALL_BATCH_RECORDS`), with 3 recently reflected rows per bank attached as context (`REFLECT_ALL_CONTEXT_ROWS`). The master bank location comes from `REFLECT_DIR` (unset = this instance's `MEMORY_DB_DIR`). Consolidation has its own hard gate: `CONSOLIDATE_MIN_INTERVAL_HOURS` defaults to 6h so every startup does not rerun that 20k-token job.

## 7. Web console

Three pages, one process (all writes are same-origin checked: Host / Origin / `sec-fetch-site`, blocking DNS rebinding and cross-site CSRF):

| Page | Path | Purpose |
|---|---|---|
| Per-scope star map | `/` | 3D star map; `scope=local\|federation`, `instance=` switches domains |
| Memory aggregate | `/aggregate.html` | Overview of all member banks, memory/fact totals, cross-bank search index, global reflection trigger and history |
| Bank management | `/manage.html` | Bank-level operations and config push, member management |

### 7.1 Star map: edge rules (important)

- **Cluster-internal edges only**: similarity edges inside one bank (one constellation). **Not a single edge crosses clusters or domains** — every cluster needs internal lines, nothing connects outward.
- Generator: no bank-size limit; each node keeps at most its **2** nearest neighbours, dropping similarity **< 0.65**; vectors are normalised first and only best1/best2 are tracked instead of building full `{id,sim}` objects; the event loop yields every 32 rows so `/api/status` is not blocked.
- The old code had a hard `<= 400 rows` cap that left large banks with **no edges at all** — bigger bank, emptier map. That was the real cause of "no lines in the big bank", not metadata and not the front end. Relational edges (`leads_to` / `sequence` / `context` / `same_subject`) come from metadata and are a separate system from similarity edges.

### 7.2 Star map: speed and progress

- **Whole-response cache**: the signature only looks at each bank file's `size:mtime` (including `-wal`; under WAL mode omitting WAL makes freshly written data look unchanged). A hit returns the cached JSON directly (ETag + gzip); `?fresh=1` forces a rebuild; up to 4 views are cached.
- **Incremental layout**: old coordinates stay put and new nodes are inserted in place; a full relayout only happens when new nodes exceed 40% or no layout file exists (`GRAPH_LAYOUT_REUSE=0` disables it). The aggregate view measured 4306 nodes — these two features are why "tens of seconds on every open" became "instant response".
- **Layout runs on worker_threads**: UMAP's kNN + SGD is a synchronous CPU loop that, on the main thread, blocks `/api/status` for over a second (which the tray health probe reads as "offline"). Only when the worker is unavailable or times out (`GRAPH_WORKER_TIMEOUT`, default 180s) does it fall back to the main thread, with a notice.
- **Real progress**: `/api/graph/progress` reports the stage and percentage (read banks → relational edges → semantic projection → geometry → encode/transfer); concurrent requests for the same snapshot share one build. Constellations default to folders (`memType`); `GRAPH_CONSTELLATION=category` or `GRAPH_CATEGORY_INSTANCES=airi` re-groups specific domains by `category`.

## 8. Deployment and gates

```bash
python scripts/sync_frontend.py           # Full/web → each runtime (--check verifies only)
python scripts/deploy_runtime.py          # dist → run/*, refuses without fedServer.js
node   scripts/check_parity.mjs --strict  # Lite vs Full source markers; Anima is reference only
python scripts/release.py --check         # version consistency + build + regressions, no deploy
python scripts/release.py                 # all of the above + deploy + drift check
```

- **Single front-end source**: `Castalia-Full/web/` is the only source; `sync_frontend.py` copies `public/` + `routes/` to every endpoint. `server.mjs` differs per endpoint and is **not synced**; `vendor/` is only reference-checked, never moved. Extra instances are declared with `AIRI_VIZ_DIR`; the public repo never hardcodes local paths.
- **Deployment**: code only — no banks, keys or instance config — with import preflight, hashing and rollback. Targets: `run/Castalia` (Lite main bridge), `run/Castalia-Federation` (this repo), `run/Castalia-Anima`.
- **Version gate**: Lite and Full share a version; Anima is only checked for internal consistency.
- **Regressions**: `regression_engine.mjs`, `regression_reflection.mjs`, `regression_embed_dim.mjs`, `regression_cjk_recall.mjs`, `regression_context.mjs`, `smoke_test.py` — 20 `.mjs` files under `scripts/` in total, and these are the ones usable directly as acceptance tests.

## 9. Environment variables (grouped by layer)

**Core engine** (the full list is in the Lite README; only what the bus cannot avoid is repeated here)

| Variable | Default | Description |
|---|---|---|
| `MEMORY_DB_DIR` | `./memory` | Bank root; when the bus process sets it, this instance also joins as a `local-dir` member |
| `CHAR_ID` / `CASTALIA_PROJECT` | `default` | Instance partition / default project namespace |
| `MCP_TOOLS` | `agent` | `agent`(7) / `harness`(12) / `admin`(15, including both bus tools) / `all` / comma list |
| `OLLAMA_URL` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` | `:11434` / `yuan-embedding-2.0-zh` / `1024` | Embedding channel |
| `EMBED_MODE` | `ollama` | `ollama` / `api` / `none` |
| `REFLECT_LLM_URL` / `_API_KEY` / `_MODEL` | — | LLM2: reflection and consolidation |
| `TRIAGE_LLM_URL` / `_API_KEY` / `_MODEL` | falls back to `REFLECT_*` | LLM1: inbound triage + progressive reflection |

**Bus**: `FEDERATION_MEMBERS` / `FEDERATION_DIRS` (member declarations) · `GRAPH_MEMBERS_FILE` (star-map registry) · `CASTALIA_INSTANCE_ID` / `_LABEL` (how this service identifies itself in results) · `MCP_LOG_TOOLS=1` (print tools skipped by the profile to stderr).

**Global reflection**

| Variable | Default | Description |
|---|---|---|
| `REFLECT_DIR` | this instance's `MEMORY_DB_DIR` | Which instance holds the master bank (`project=reflect`) |
| `REFLECT_LEDGER_FILE` | `<memdir>/reflect-ledger.sqlite` | Incremental ledger |
| `REFLECT_CACHE_FILE` / `REFLECT_CACHE_TTL_HOURS` | `<memdir>/reflect-batch-cache.sqlite` / `168` | Batch cache and its lifetime |
| `REFLECT_ALL_BATCH_RECORDS` / `REFLECT_ALL_CONTEXT_ROWS` | `12` / `3` | Records per batch / context rows attached per bank |
| `REFLECT_FAIL_BACKOFF_HOURS` | `1` | Backoff after an automatic reflection failure |
| `REFLECT_LLM_RETRIES` / `REFLECT_LLM_TIMEOUT_MS` | `3` / `180000` | Per-call retries and timeout |
| `REFLECT_JOB_TIMEOUT_MS` | `10800000` (3h) | Backstop timeout for background jobs |

**Star map**

| Variable | Default | Description |
|---|---|---|
| `WEB_PORT` | `3345` | Console port (aggregate instances often use 3348) |
| `AGGREGATE_DIRS` | federation config fallback | Which banks the aggregate page covers |
| `GRAPH_SCOPE` | `federation` when members are configured | Default scope when `scope` is omitted |
| `GRAPH_LAYOUT_REUSE` | `1` | Incremental layout switch |
| `GRAPH_WORKER_TIMEOUT` | `180000` | Layout worker timeout |
| `GRAPH_CONSTELLATION` / `GRAPH_CATEGORY_INSTANCES` | `memtype` / empty | Constellation grouping rule |
| `VIZ_LAYOUT_DIR` | user cache directory | Where layout files are written |
| `CASTALIA_MCP` / `ANIMA_DIR` / `NODE_BIN` | — | Which engine / variant / node binary the console uses |

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `reflect_all` / `memory_search_all` missing from the tool list | `MCP_TOOLS` defaults to `agent`. Set `all` (or at least `admin`) and restart the client |
| The bus only sees itself | Member config was not parsed. Look for `[federation] 配置不是数组` / JSON parse failures on stderr; invalid config is ignored by design so the service still starts |
| `memory_search_all` is missing half its members | Look at the returned `errors[]` — per-member failures are recorded there and never degrade to "no hits" |
| A large bank's star map has no lines at all | Old-version bug (the `<=400` early exit). Confirm that cap is gone from `web/routes/graph.js`; if still empty, check whether every similarity is below 0.65 |
| The star map has cluster-internal lines only, nothing between clusters | **By design**: no edges cross clusters or domains. For cross-bank relationships use the aggregate page |
| `/api/status` does not answer while the star map builds | Layout fell back to the main thread. Check the star-map process stderr for `worker 不可用` / `layout worker 超时` |
| Global reflection "fails by timeout" | You are on the old synchronous path. Use `POST /api/reflect/run` and poll `jobId` |
| A global reflection round writes nothing new | Check `dryRun` first, then the ledger — incremental by default, only new records enter a batch |
| Deployment rejected / version mismatch | Deployment: `dist/fedServer.js` is missing, run `npm run build`. Version: `VERSION` at the repo root is authoritative; `package.json` plays no part at runtime |

## 11. Known limitations

| # | Limitation | Status |
|---|---|---|
| 1 | **Core source does not evolve here**: `src/db.ts`, `src/search.ts` etc. are overwritten from Lite by `sync_core.py` | **By design.** Change the engine in Lite; direct edits here get overwritten by the next sync and flagged as drift by `check_parity.mjs` |
| 2 | **Global reflection is linear cost**: a full round is banks × batches LLM calls (measured 85 banks ≈ 1–1.5 hours) | **Mitigated** by the incremental ledger and batch cache (§6). The first full scan or an `all` rescan is still expensive; narrow with `projects` / `maxPerLib` |
| 3 | **Federation only aggregates retrieval, never writes**: `memory_search_all` does not merge local engine logic, so interop semantics belong to the caller | **By design.** Cross-bank consistency and conflict resolution are not the bus layer's job |
| 4 | **No retry for a single failed member**: `memory_search_all` records the failure in `errors[]` and continues | **By design.** One offline member must not stall a whole round; the caller decides based on `errors[]` |
| 5 | **Global reflection does not analyse conversation logs**: only active rows in the `memory` table | **By design.** Organising conversation logs is each instance's own local reflection |
| 6 | **`dist/` is committed**: the repo contains both source and build output, so `dist/` can lead `src/` by several uncommitted changes | **Deliberate**, so a clone runs out of the box. Re-run `npm run build` after editing source; CI can guard with `git diff --exit-code dist/` |
| 7 | **Optional domain extensions are not in this repo**: some deployments attach extra domain modules that depend on the deployer's bank layout and prompts | **Handled as a boundary.** This repo ships the generic bus; without those modules the service starts normally |

Install and native-module notes live in [`INSTALL.md`](INSTALL.md); architecture and data model in [`docs/TECHNICAL.md`](docs/TECHNICAL.md).

## 12. Credits

- **[Castalia](https://github.com/ehwin/Castalia)** — the engine core (Lite). This repo's core comes from it byte for byte, with `sync_core.py` as the only entry point.
- **[Castalia-Anima](https://github.com/ehwin/Castalia-Anima)** — affect variant with its own engine line and version; this repo forwards affect fields as ordinary metadata and makes no semantic assumptions about them.
- **Claude Code** (Anthropic) — closed memory types, MEMORY.md indexing, progressive session maintenance, consolidation sub-agents, snapshot warnings (implemented in the core layer; this repo only consumes them).
- **engram** / **memory-os** / **cognitive-memory** — reference points for profile-based tool exposure, setup scripts, and local vector storage and federated retrieval.

License: MIT, see `LICENSE`.
