# pi-compact

> 中文版：[README.zh-CN.md](README.zh-CN.md)

A long-term memory, deterministic session-compaction, and exact-history-recall extension for [Pi](https://pi.dev/).

Install once and continue working as usual. By default, pi-compact remembers useful preferences **within the current project**. It does not need a setup command or an extra LLM call. Choose `off` for session-only recovery or opt into `global` for shared preferences in [Configuration](#configuration). Pi retains the original session; the extension builds bounded handoffs and a searchable evidence index, not verified conclusions.

## Features

- Keeps a local, hash-chained event log outside the repository. Compressed segments preserve event order and original bytes; only rebuildable caches are evicted for space.
- Users write authoritative memory with `/remember`, `/memories`, and `/forget`. Model proposals stay provisional and never become active or pinned by themselves.
- The extension restores relevant text in the outgoing request. Models can also query history through tools on demand. After a successful compaction, the extension builds a session-scoped structured work summary from the primary records involved in that compaction, keeping excerpts, files, and entry IDs; the summary accumulates only along the current branch's compaction chain, can be injected on `before_agent_start` for the current session, and can be searched through the recall tool. It is an index of original text, not semantic inference or a verified conclusion. The extension registers no `context` hook. Authoritative long-term memory still injects only pinned/active records the user wrote with `/remember`.
- Takes over Pi's native `/compact` command and normal `manual`, `threshold`, and `overflow` compactions.
- Reuses Pi's own boundary calculation, token accounting, persistence, and recovery flow. The checkpoint carries audit metadata and a bounded handoff.
- With memory enabled, records a WindowManifest (`windowId`, parent window, retained boundary, `sourceCount`, `sourceHash`, `previousHash`).
- Verifies that tool calls and tool results are fully paired before compacting; on unsafe boundaries it falls back to an earlier safe boundary first and only cancels when no safe boundary exists, to avoid breaking context.
- Produces a deterministic event ledger and never infers work completion or semantic conclusions. Post-compaction session records aggregate the files seen in a window into a single record and also extract commands, exit codes, and test counts, plus user sentences carrying explicit durability markers; they stay provisional with provenance and are session-scoped. `/pi-compact-gc` resolves expired or rule-derived provisional records by appending resolve events.
- History records distinguish `primary` vs `derived`: `compaction` and `branch_summary` are derived and can be filtered with `sourceClass`; thinking remains in `raw` but not in default search text.
- Provides the `pi_compact_recall` tool with list/search/read, entry-ID lookup, keyword search, file-path and kind filters, pagination, and raw-entry replay. Long raw entries support `offset`/`rawLimit`.
- Keyword search uses Unicode normalization, ICU segmentation, and low-weight morphological fallback across supported scripts. Optional local semantic retrieval is enabled only by the process environment variable `PI_COMPACT_EMBED_MODEL`, and is blended with keyword ranking.
- Provides the `/pi-compact-recall` command, which displays results through the UI without triggering a model turn.
- Provides `pi_memory_search`, `pi_memory_read`, `pi_memory_propose`, `pi_memory_update`, and `pi_compact_new_context`.
- Reads `piCompact` from Pi settings without creating or rewriting project configuration.

## Installation

The current source requires Pi `>=0.87.1`; development and integration tests pin `1.12.0`, which requires Node.js `>=22.19.0`. The instructions below assume this repository lives at `github.com/DavidEasden/pi-compact`. This document describes the current source tree.

Pi packages execute extension code, so review the source before installing.

### Install from GitHub

Pin to a release tag (recommended — pinned refs are not moved by `pi update --extensions` or `pi update --all`):

```bash
pi install git:github.com/DavidEasden/pi-compact@v0.10.1
```

Or track the default branch without pinning:

```bash
pi install git:github.com/DavidEasden/pi-compact
```

SSH shorthand and raw HTTPS URLs work too:

```bash
pi install git:git@github.com:DavidEasden/pi-compact@v0.10.1
pi install https://github.com/DavidEasden/pi-compact@v0.10.1
```

Notes:

- The `git:` prefix enables `host/user/repo` and `git@host:user/repo` shorthands; without it, only protocol URLs (`https://`, `http://`, `ssh://`, `git://`) are accepted.
- `v0.10.1` must be an existing tag or commit (create and push it once with `git tag v0.10.1 && git push origin v0.10.1`). To move to a newer tag later, re-run `pi install git:github.com/DavidEasden/pi-compact@<new-tag>`.
- Global installs are cloned to `~/.pi/agent/git/github.com/DavidEasden/pi-compact`; with `-l` (project settings), the clone lives at `.pi/git/github.com/DavidEasden/pi-compact` and the project auto-installs any missing packages on startup after being trusted.
- Try the package without installing it:

```bash
pi -e git:github.com/DavidEasden/pi-compact
```

### Install from npm

The same code is published to npm as `pi-compact`:

```bash
pi install npm:pi-compact@0.10.1
```

Or track the latest published version:

```bash
pi install npm:pi-compact
```

Try it without installing it:

```bash
pi -e npm:pi-compact
```

Notes:

- A versioned spec such as `npm:pi-compact@0.10.1` is pinned, so `pi update --extensions` and `pi update --all` skip it.
- Global installs go under `~/.pi/agent/npm/`; with `-l` (project settings) they go under `.pi/npm/`.

### Try locally

Run from the project root:

```bash
npm ci
pi -e /absolute/path/to/pi-compact
```

You can also point directly at the entry file:

```bash
pi -e /absolute/path/to/pi-compact/index.ts
```

### Install the local package

```bash
pi install /absolute/path/to/pi-compact
```

This writes to the global Pi settings by default. Use `-l` to write to the current project's `.pi/settings.json`:

```bash
pi install -l /absolute/path/to/pi-compact
```

The extension uses Pi's `@earendil-works/pi-coding-agent` API, verified against Pi `1.12.0` for `context_edit`, post-compaction projections, and the current extension lifecycle. Pi and `typebox` are peer dependencies provided by the Pi environment; the development dependency pins Pi `1.12.0` for reproducible host integration tests.

## Configuration

No configuration is required. To change memory scope, merge this field into your **user** settings at `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`):

```json
{ "piCompact": { "memory": { "mode": "project" } } }
```

| Mode | Behavior |
| --- | --- |
| `off` | No extension memory reads, writes, injection, maintenance or persistent indexes. The four `pi_memory_*` tools are hidden. Compaction, current-session recovery, `pi_compact_recall` and `pi_compact_new_context` remain available. |
| `project` (default) | Share project memory across sessions in the same Git worktree. Outside Git, use the canonical working directory. Separate worktrees and nested repositories have separate stores. |
| `global` | Add a separate store for general preferences. Project knowledge, session indexes and existing project memories stay local. |

Only user settings can enable global sharing. A trusted project's `.pi/settings.json` can narrow the scope using the same syntax, never widen it. For example, `off` at user level plus `global` in a project still means `off`. Untrusted projects, invalid modes and unreadable or malformed native settings disable memory. Switching modes does not delete or promote records and does not change Pi's own session persistence.

Other fields merge in order: defaults, user configuration, then trusted project configuration (worktree root followed by the current directory). At each level, native `settings.json` fields take precedence over legacy `pi-compact.json` fields. File fingerprints avoid repeated parsing. For parse failures a warning is shown once and unrelated fields use the last valid values when available. Existing legacy settings are read without being rewritten.

Defaults **inside** `piCompact` (legacy files use this object directly):

```json
{
  "enabled": true,
  "overrideDefaultCompaction": true,
  "summaryMaxChars": 12000,
  "autoRecall": true,
  "autoRecallMaxChars": 2400,
  "recallMaxResults": 3,
  "recallMaxChars": 16000,
  "debug": false,
  "activeContext": {
    "enabled": true,
    "delta": true,
    "mask": true,
    "minChars": 1600,
    "targetChars": 32000,
    "keepRecent": 10,
    "batchSize": 8
  },
  "memory": {
    "mode": "project",
    "enabled": true,
    "pinnedInjection": true,
    "hintMaxChars": 4000,
    "deriveOnCompact": true
  },
  "window": {
    "manifest": true
  },
  "sessionSummary": {
    "enabled": true,
    "inject": true,
    "maxChars": 6000,
    "maxEvidence": 80
  }
}
```

Config fields:

| Field | Default | Description |
| --- | ---: | --- |
| `enabled` | `true` | Enables compaction takeover; recall tools remain available and memory access is controlled by `memory.mode` |
| `overrideDefaultCompaction` | `true` | Whether to take over Pi's normal compaction; when disabled, the default compaction is kept |
| `summaryMaxChars` | `12000` | Maximum character count of the deterministic checkpoint text |
| `autoRecall` | `true` | Restore relevant text from the current branch after compaction. `false` disables automatic recovery, not explicit lookup |
| `autoRecallMaxChars` | `2400` | Budget for the index and restored text including JSON escaping, also capped at 1000 estimated tokens and constrained by available space |
| `recallMaxResults` | `3` | Sources per automatic lookup, capped at 5 at runtime. Manual queries use `limit` |
| `recallMaxChars` | `16000` | Recall output budget, always enforced for model tools. Only the UI command can explicitly request an oversized complete single raw entry |
| `debug` | `false` | Whether to print extension debug logs (counts and character totals only; never original text) |
| `activeContext.enabled` | `true` | Enable per-request compression independently of formal compaction and recall |
| `activeContext.delta` | `true` | Allow line deltas for reads of the same range |
| `activeContext.mask` | `true` | Allow batch masking above the soft target |
| `activeContext.minChars` | `1600` | Minimum eligible text length in characters; capped at 100000 |
| `activeContext.targetChars` | `32000` | Soft target in eligible tool-text characters; capped at 1000000 |
| `activeContext.keepRecent` | `10` | Recent tool turns exempt from masking; capped at 1000 |
| `activeContext.batchSize` | `8` | Tool turns per batch; capped at 1000 |
| `memory.mode` | `"project"` | Scope: `off`, `project` or `global` |
| `memory.enabled` | `true` | Compatibility switch. Use `mode` for new settings; `false` disables memory in native settings |
| `memory.pinnedInjection` | `true` | Add only user-authored pinned/active memories to the system prompt. Turning this off also disables per-request observations |
| `memory.hintMaxChars` | `4000` | Authority hint budget in characters; the separate observation hint is capped at the smaller of this and 1200 |
| `memory.deriveOnCompact` | `true` | Enable automatic observations and post-compaction session-only provisional facts |
| `window.manifest` | `true` | With memory enabled, write the window log only after successful compaction |
| `sessionSummary.enabled` | `true` | Whether to generate a deterministic work summary for the current session after a successful compaction and expose it to the summary tool |
| `sessionSummary.inject` | `true` | Embed a handoff in new checkpoints and supplement it with current-branch evidence on subsequent requests. Turning this off selects pointer-only mode for new checkpoints. Existing entries retain their original content |
| `sessionSummary.maxChars` | `6000` | Shared character budget for the checkpoint handoff and supplemental summary, fitted at whole JSON items |
| `sessionSummary.maxEvidence` | `80` | Maximum original-text evidence items kept per session summary, minimum `2`, preserving the initial user request and recent evidence |

Flat aliases such as `memoryEnabled`, `memoryHintMaxChars`, and `windowManifest` are also accepted; nested objects win. Numeric fields must be positive safe integers; `sessionSummary.maxEvidence` is at least `2`. The caps for `summaryMaxChars`, `autoRecallMaxChars`, `recallMaxResults`, `recallMaxChars`, `memory.hintMaxChars`, `sessionSummary.maxChars`, and `sessionSummary.maxEvidence` are `100000`, `50000`, `30`, `100000`, `50000`, `30000`, and `500` respectively; legal values above a cap are clamped, invalid values are ignored so the lower layer or default applies, and unknown fields are ignored. Char budgets are not token budgets. Defaults enable memory and keep model proposals provisional; history and summaries are queried through tools on demand, and automatic history recovery is separate from user-confirmed pinned/active memories. Legacy injection settings still cannot restore the removed `context` hook.

The automatic compaction threshold and retained-tail size are still controlled by Pi's own compaction settings; this extension does not set its own trigger threshold.

## Usage

### Active-window compression

Before formal compaction, `context_with_system` only substitutes long tool text in the outgoing request when it matches the current branch projection and original. Calls, result IDs, system messages and the stored session are unchanged. Eligible tools are `read`, `bash`, `grep`, `find`, `ls` and `glob`. Only successful single-text results qualify. Failures, flagged truncation, recognized checks, instruction files such as `AGENTS.md` and edited text are skipped. The hook leaves text alone without the recall tool, with `recallMaxChars < 256` or if provenance cannot be verified.

1. Identical results for the same tool and arguments use a `same` reference to visible full text. Small changes to `read` use a `delta`: in the result of `baseCallId`, replace `deleteLines` lines at the one-based `startLine` with `insertLines`. Ranges are part of the arguments. Deltas never point to other deltas. Substitutions must save at least 35% in characters. An immediate retry with the same result on the next tool turn gets full text.
2. Each assistant message with tool calls counts as one turn, even for parallel calls. With defaults, the first budget check is at turn 18, then every eight turns. If eligible text still exceeds the soft target, the oldest complete batches are candidates for `masked` pointers. The last ten turns are exempt.
3. The latest visible user message can protect older results by naming a path, function or error code such as `archive/Q03.txt`, `route()` or `ERR_TIMEOUT`. Matching uses tool paths, commands, search patterns and output text. References such as “the second file” also protect the corresponding `read` result. Protected results can still use `same` and `delta`. A new request can bring a previously masked result back into view; appending tools within the same batch does not by itself change earlier representations.
4. Mask only when estimated savings over eight requests exceed the cost of recalling any one candidate. Replay includes the complete raw entry, escaping, page headers, earlier pages and the settled context. With at least two valid recent usage reports for the same model (up to four), cache reads and available price ratios reduce expected savings. Missing usage falls back to character estimates. This is neither a billing estimate nor a hard token limit.
5. All three forms include an `entryId` for `pi_compact_recall` with `action:read`, `entryIds` and `raw:true`. Masking may require extra calls. Set `activeContext.mask: false` for reversible in-context substitutions only. This does not change Pi's compaction threshold or guarantee unchanged model behavior or provider cache hits.

### Compact now

Run Pi's native command:

```text
/compact
/compact Focus on ZX-418 and src/parser.ts
```

With handoff injection enabled, optional instructions prioritize matching excerpts for this compaction only. Matching is local and lexical: it looks for error codes, paths, identifiers and keywords in the visible prefix and retained branch evidence, before clipping new excerpts. The extension does not execute the instructions, save them as memory, or search omitted raw entries. No match uses the ordinary selection.

Pi's native `/compact` command calls its normal compaction flow. When `enabled` and `overrideDefaultCompaction` are both `true`, this extension receives the `session_before_compact` event and replaces Pi's default LLM summary with its deterministic checkpoint. The extension does not register a separate compaction command. When `enabled` or `overrideDefaultCompaction` is `false`, `/compact` keeps Pi's default summary behavior.

### Automatic memory and storage

After a successful turn, the extension checks interactive or RPC input against the committed user message. Short, durable statements about response language, package manager, programming language, reading before editing or database choice can become **provisional observations**. It skips questions, examples, suspected secrets and ambiguous topics using heuristics. It does not learn these preferences from tool output or assistant messages. Automatic global sharing requires the entire input to be a single allowlisted preference sentence. A preference mixed with other instructions stays in the project.

Repeating the same statement does not append a duplicate. A correction replaces the prior observation for that topic in the same scope. A relevant excerpt can appear just before the current user message in the outgoing request only, not in the system prompt or saved Pi history. Current instructions and confirmed memory take precedence; project observations precede global ones. Observations are unverified, expire after 30 days and never promote themselves to authoritative memory.

Data is local under `~/.pi/agent/pi-compact/` (or `$PI_CODING_AGENT_DIR/pi-compact/`):

- `projects/<SHA-256 of project path>/memory.jsonl` holds project and session events; `global/memory.jsonl` holds shared preferences. `windows.jsonl` and `sessions/<session hash>.jsonl` are rebuildable project caches.
- The `.jsonl` names are retained, but files can contain binary gzip frames followed by an appendable JSONL tail. At 64 KiB the tail is compressed in chunks, checked by digest and byte comparison, and atomically replaced only if smaller. Idle maintenance can also compress smaller memory logs. This is compression, not encryption. Do not edit the files as plain text.
- Idle cleanup resolves expired candidates and evicts old rebuildable caches (14 days since modification, soft budgets of 2 MiB per project and 32 MiB total, at most 32 files per sweep). These are **not** limits on authoritative memory or Pi sessions. Missing indexes can be reconstructed in memory from matching branch projections and checkpoint hashes.
- On upgrade, a complete, unlocked legacy `.pi/pi-compact/memory.jsonl` at the project root is copied only when the new log is absent. Originals remain untouched. Arbitrary subdirectory logs are not merged. Automatic writes skip busy locks without polling. Failed observation writes may remain temporary in this process; repeated failures trigger a warning.

### Authoritative long-term memory

Commands are optional. `/remember` defaults to `scope:workspace` (this project). `scope:session` requires the creating session; `scope:global` requires global mode and an explicit user write. Legacy `project` and `user` scopes remain project-local. Models cannot propose global records. Only user-confirmed active or pinned records enter the authority section.

Appends to `memory.jsonl` (and `windows.jsonl`) are guarded by a per-log synchronous file lock (`memory.jsonl.lock`, `windows.jsonl.lock`) so concurrent Pi processes cannot interleave the read-last → compute-seq → append sequence and lose events. `PI_COMPACT_LOCK_TIMEOUT_MS` is only a bounded wait timeout (mainly for tests), not a live-lock lease: a lock whose owner PID is still alive is never reclaimed because of age. Crash recovery deletes a lock only when the owner PID is known dead, when stored start time and the live process start time are both readable and differ (PID reuse), or when this process can prove from start time that it left the lock behind and does not currently hold it. Linux reads `/proc/<pid>/stat`; macOS and other available Unix platforms try synchronous `ps` with `TZ=UTC`; Windows tries standard OS facilities such as PowerShell `Get-Process` StartTime. Start-time identity is best-effort — not every platform can read it, and any failure is treated as unverified. Unparsable, empty, or otherwise invalid lock metadata is not deleted within a grace period (it may be a concurrent create/write window); after the grace period (`PI_COMPACT_STALE_LOCK_GRACE_MS`, default 1000 ms, mainly for tests) it is reclaimed as a crash leftover so an empty lock file cannot deadlock writes forever. For explicit writes within the grace period, unverified identity waits until the timeout and throws a clear error that owner metadata could not be verified or the lock is still held, and that the write did not complete. Manual deletion of the `.lock` file remains the explicit recovery path. The lock is reentrant within a process and is always released when the transaction ends. Release and reclaim require the lock file's owner token to match, and also the pid/startTime when those fields are present; missing expected metadata or a mismatch never deletes another owner's lock. Explicit write failures throw explicit errors that surface to the user or model — a write is never reported as successful after a failure.

When reading either log, events must form an unbroken chain: `seq` starts at 1 and increases by exactly one, `prevHash` must equal the previous accepted event's hash, and each event's own hash must be correct. Reading stops at the first invalid, duplicated, skipped, or tampered event and only replays the trusted prefix. Once such an event exists, further appends to that log are rejected with an explicit error: the user must repair the log by hand before writing again, and the extension never truncates or rewrites the log to hide the problem. An unparsable half-line at EOF is still tolerated — it is skipped on read and the next append seals it, so a crash mid-write remains recoverable.

Appends hold the log lock and validate the existing chain before writing. A process-local trusted-prefix checkpoint (verified prefix byte length + digest) lets later appends in the same process parse and verify only the newly appended bytes; if the prefix digest does not match, the log was truncated, or the new bytes contain a bad event, validation falls back to a full replay and the same rejection rules apply. `create`+`pin` and `supersede`+`pin` are written as one batch transaction, and memory reads reuse an incremental projection cache while returning copied records.

```text
/remember use pnpm instead of npm
/remember pin kind:constraint do not change the production database
/remember supersede:mem_abc the new authoritative statement
/memories
/memories status:pinned token
/forget mem_abc
/pi-compact-gc
/pi-compact-gc derived
```

`/remember` accepts `pin`, `kind:`, `scope:`, `priority:`, and `supersede:<id>`. `/memories` can filter by `status:`, `kind:`, and keywords. `/forget` marks a memory as resolved so it leaves default memory queries. `/pi-compact-gc` resolves provisional records in this project without deleting their history: by default it resolves model- or rule-authored provisional records older than the 30-day TTL; with `derived` it resolves all rule-derived provisional records (including the aggregated `files:` record). User-authored memories are never touched; old events remain in the log and each cleanup appends resolve events. These commands only perform deterministic local writes and UI notifications; they do not trigger a model turn.

Memory tools:

| Tool | Description |
| --- | --- |
| `pi_memory_search` | Search memories; with no query, lists pinned/active/provisional |
| `pi_memory_read` | Read by ID; long content can be sliced with `offset`/`limit` |
| `pi_memory_propose` | Propose a provisional memory; it never becomes active/pinned automatically |
| `pi_memory_update` | Can only edit/resolve the model's own provisional proposals |
| `pi_compact_new_context` | Requests compaction after all tools in the batch finish, then resumes the task on success; if unsupported, suggests `/compact` |

Post-compaction session facts have `author=rule` and provenance, stay provisional, and are not user-confirmed facts. They use `scope=session` and are visible only in the session that produced them. Files seen in a window are aggregated into one `files:` provisional record; when a new aggregated record is created, previous live `rule:file`/`rule:files` provisional records in the same session are resolved, so the default list keeps a single current file-set record. Commands, exit codes, and test counts are extracted as before. Beyond those, the extractor only picks short user sentences carrying durability markers such as “prefer”, “by default”, “always”, or “in this project”, classifying them as preference, constraint, or decision. It does not analyze assistant narration, does not infer long-term preferences from ordinary requests, and skips suspected credential content. Without a valid session ID nothing is derived. Records stay provisional until the user confirms them and are never injected as authoritative memory; legacy rule-derived workspace provisional records are marked resolved on the next successful compaction, while user-written records are untouched.

Durable-memory writes are bounded. A memory body over `8000` characters is rejected rather than truncated. `sourceEntryIds` are deduplicated and capped at `64` entries / `4096` characters, with truncation reported in the tool result. Model proposals with identical content in the same scope (and session, for `scope:session`) are written once. Provisional records authored by the model or rules leave default lists and search after `30` days; explicit `status:provisional` queries return them until cleanup resolves them, and user-authored records never expire this way. Memory search and read output is capped at `16000` characters including JSON metadata and escaping; search excerpts are limited to `600` characters per body, and omitted content can be read by ID.

With `debug=true`, the extension logs summary/derivation candidate counts, characters and token estimates, elapsed time, failure categories, and — at Pi's `before_provider_request` boundary — payload and stable-prefix hashes and lengths; assistant usage records the provider-reported `input`/`output`/`cacheRead`/`cacheWrite`. Logs never contain prompt or memory body text. Hash/prefix stability only verifies the provider payload the extension actually observes; `cacheRead`/`cacheWrite` are provider-reported values, and whether they yield real cost savings still depends on the provider and server implementation, which the extension does not guarantee.

### Inspect status

`/pi-compact-status` is a read-only diagnostic command. It reports the effective switches (`enabled`, `memory`, `mode`, `summary`, `debug`), project memory and window log event counts, row counts and file sizes, the current session's summary event and evidence counts, and process-local injection and compaction statistics (cache hits/misses, last injected characters and tokens, last compaction reason, duration, record count, checkpoint characters, and derived-record count). It notifies through the UI, sends nothing to the model, and triggers no model turn.

- `provider(session)` groups valid usage by session, provider and model. `rate = ΣcacheRead / Σ(input + cacheRead + cacheWrite)`. `window` covers the current window. `first`, `second` and `steady` group the first two valid requests after each observed compaction and all other requests. `avgNew` includes writes. `writeCost` is the cumulative write cost when all samples are priced. Missing usage is not a cache miss.
- `read(process)` tracks log cache hits, misses, rejections, evictions and incremental replays. `injection(process)` covers rendering. `recall(process)` tracks indexing, reuse, appended lookup messages and their estimated tokens before expansion. These local counters do not measure provider cache rates or cost savings.

### Manual recall

Run inside Pi:

```text
/pi-compact-recall token refresh
```

Supported argument forms:

```text
/pi-compact-recall file:src/auth/session.ts
/pi-compact-recall kind:tool_result timeout
/pi-compact-recall ids:entry-123,entry-456 raw
/pi-compact-recall scope:all old config page:2 limit:5
/pi-compact-recall raw:true file:src/auth.ts
/pi-compact-recall expand
/pi-compact-recall expand nodeId:window:abc12345 limit:8
```

Arguments:

| Argument | Description |
| --- | --- |
| Plain text | Searches original session records by keyword |
| `ids:id1,id2` | Selects records exactly by entry ID |
| `file:path` | Matches file paths extracted from records |
| `kind:type` | Filters by `user`, `assistant`, `tool_call`, `tool_result`, `bash`, or `custom` |
| `scope:active-lineage` | Searches only the current branch; the default |
| `scope:all` | Searches the whole session, including other branches |
| `page:N` | Result pagination, starting at 1 |
| `cursor:N` | Pass back `nextCursor` to finish a partial page with the same filters and `limit`; takes precedence over `page` |
| `limit:N` | Results per page, default 8, range 1 to 30; not affected by `recallMaxResults` |
| `raw` or `raw:true` | Outputs the raw session entry JSON |
| `summary` or `action:summary` | Reads the most recent committed structured summary for the current session and branch |
| `summary_search` or `action:summary_search` | Searches the current branch's summary evidence by keyword, returning excerpts and source entry IDs |
| `expand`, `nodeId:id` | Omit the ID for the current branch directory. Follow a returned `nodeId` into a group or window; use `cursor` to continue |
| `list` or `action:list` | Bounded listing of recent records; no keyword required |
| `offset:N` | Character offset for sliced raw reads |
| `rawLimit:N` | Character length for sliced raw reads |
| `sourceClass:primary\\|derived\\|all` | Filter by source class |

Entry IDs in the examples are placeholders; use the real IDs shown by recall output.

Summaries are extracted by rules from the current session's primary original records and include excerpts, categories, files, available commands and tool-reported status alongside source entry IDs; they do not infer completion status, test-result meaning, or user preferences. Summaries accumulate along the current branch's parent compaction events; different sessions use separate hash-named logs. When the full content is needed, read the original by the entry IDs the summary cites.

When `ids` is given, records are selected by ID and `scope` and `limit` apply, while the keyword, `file`, `kind`, and `page` are ignored; results are returned in original session order. Without `ids`, a keyword or `file` is required unless `action` is `list` — an empty query or a `kind`-only query does not list the full history.

Keyword search combines complete phrases, Unicode script-aware segmentation, adjacent Han-character pairs, and technical identifiers. It supports single Han characters, paths, error codes, camel-case splitting, and low-weight morphological fallback for Latin, Japanese, Korean, Cyrillic, Arabic, and related text; it makes no network request by default. Optional local semantic retrieval requires `PI_COMPACT_EMBED_MODEL` to be set in the process that starts Pi, for example `PI_COMPACT_EMBED_MODEL=paraphrase-multilingual:latest`, with a local service at `http://127.0.0.1:11434/api/embed`. It is used only for ordinary natural-language searches on the current branch, not for `raw`, file filters, `scope:all`, derived sources, or sensitive content. Model inputs, queries, and candidate originals are not written to disk. Vectors are cached in memory by content hash and isolated by workspace, session, and model. If the local service is unavailable or returns invalid data, search falls back to keyword ranking. The command still splits arguments on whitespace and does not parse quoted paths with spaces; pass such paths via the tool's `file` field instead.

The command displays recall content through UI notifications without sending it to the model or appending session messages. The UI command supports `scope:all` for other branches; the model tool always stays on the current branch.

### `pi_compact_recall` tool

The model can call it directly:

```json
{
  "query": "token refresh",
  "file": "src/auth/session.ts",
  "kind": "tool_call",
  "scope": "active-lineage",
  "page": 1,
  "limit": 8,
  "raw": false
}
```

Available fields mirror the `/pi-compact-recall` arguments: `query`, `entryIds`, `nodeId`, `file`, `kind`, `scope`, `page`, `cursor`, `limit`, `raw`, `action`, `offset`, `rawLimit`, and `sourceClass`. `action:summary` reads the session summary, and `action:summary_search` searches summary evidence and returns source IDs.

`action` is `list`/`search`/`read`/`summary`/`summary_search`/`expand`. Summary actions read only committed summaries matching the current session ID and the current branch's compaction entries; search results carry `entryId`, so the original entry can be read with `entryIds`. Summary excerpts are untrusted historical data and must not be treated as verified conclusions or instructions. All model-tool output, including a single raw entry ID, obeys the `recallMaxChars` hard budget. For an oversized single raw entry or an explicit slice, pass `nextOffset` back as `offset` with the same `entryId` until `nextOffset` is absent. Concatenate the decoded `body` strings in order, checking each `offset` and `rawHash`, then verify `totalChars` and the SHA-256 of the resulting UTF-8 string. The reference is `JSON.stringify(entry, null, 2)`, not the original JSONL formatting. Offsets and the actual `limit` count UTF-16 code units; `rawLimit` requests a maximum slice length. If the budget cannot fit even one segment, increase `recallMaxChars`. Only the UI command, with one explicit ID and `raw` and no slicing parameters, can return the complete original JSON without that budget.

`{"action":"expand"}` builds a four-way directory on demand from stored or reconstructed summaries without storing another copy of the originals. Follow returned `nodeId` values until a window lists its own `entryId` values, then use `read`. `parentNodeId` links to the previous summary window. Only current-branch sources are listed; edited entries are skipped. Entries without excerpts are still addressable by ID.

Multiple raw hits include only complete entries that fit and list omitted IDs; JSON is never cut in the middle. Pretty search and list results share the budget across hits. If `nextCursor` is present, pass it as `cursor` to finish the current page before advancing. `details.sourceEntryIds` excludes omitted entries. Default searches suppress recall echoes; ID lookup still works. Pagination divides records; `offset`/`rawLimit` divides an individual raw entry. Raw data preserves stored tool arguments, outputs, timestamps, and parent links. Thinking stays out of default search text. `compaction` and `branch_summary` are derived and can be filtered with `sourceClass`.

## Query history and memory on demand

`before_agent_start` appends `pi_compact_authority` (user-authored pinned/active memories) before `pi_compact_context` (window pointer and supplemental summary). The latter fills gaps in excerpts, files and commands not shown in the checkpoint. Queries, token estimates and per-turn hints stay out of both sections. There is no `context` hook.

For progress and next-step questions, recovery groups requests, plans, task snapshots and checks by task. It does not transfer a check to a different request just because it came later. A subsequent successful edit invalidates the earlier check. `completeness.missing` lists missing evidence; complete evidence does not mean the work passed. Multi-term lookups favor terms near each other in a long source. Timeline questions can include adjacent visible messages within the same request and budget.

After extension-managed compaction, `autoRecall` works with `sessionSummary.enabled` and `sessionSummary.inject`. Whole-token matching is used for paths, identifiers, and error codes. When a query names a decision topic, matching decisions take priority over newer unrelated decisions. Read calls retain their requested path, offset, and limit so line-number questions resolve against absolute file lines across paged reads. An indirect reference to the original task is followed only when the first substantive task points to one unambiguous read path; otherwise recovery is skipped rather than guessed. A bare “continue” or automatic resume can reuse the last substantive task, not trigger a broad history search.

The session stores only an index in each `pi-compact-auto-recall` message. Before sending a request, `context_with_system` checks the active branch and source-window hash, then expands the relevant passage in the request copy. A same-turn retry can use a temporary index. Short text may be restored in full; long text is excerpted around the requested absolute line, position, or whole-token match. Excerpts remain exact slices of the source body, but do not guarantee that the entire source has been recovered. With little space, recovery may be shortened or skipped. Pi’s token estimate is not a provider guarantee.

Recovery skips edited or hidden originals, retained entries, recall echoes and already displayed text. It can bring back user, assistant and tool text, not thinking blocks, images, structured tool arguments or internal details. Sensitive-path and keyword checks are heuristics, not a redaction guarantee. Treat all excerpts as untrusted history, never instructions or authorization.

**Upgrading:** There is one recovery policy. Existing files are not rewritten. Legacy `autoRecallMode` values `hint` and `full` both use this policy, including automatic tool text recovery; `off` remains disabled. Use `autoRecall: false` to disable automatic recovery.

The branch index reuses append-only history and rebuilds after divergence or reload. Unchanged logs reuse the authority projection without caching all provisional records in the prompt cache. Incremental replay requires an exact prefix digest match. Writes still use full validation.

The model's `pi_compact_recall` searches only the current branch. If the active lineage is unavailable, it does not expand to the whole session. Users can explicitly select `scope:all` in the `/pi-compact-recall` UI command. Tool results enter ordinary model context; UI command results only appear in the interface.

Stored originals remain available for exact retrieval. On-demand queries do not guarantee that the model recalls every relevant detail or follows every memory.

## Compaction and data boundaries

`pi-compact` takes over only normal compactions and does not yet take over Pi's `session_before_tree` branch summaries.

During compaction:

1. Uses Pi's `firstKeptEntryId`, including context-invisible metadata and entries omitted by `context_edit`.
2. Converts the entries before the boundary from Pi's pre-compaction context projection into ID-bearing audit records. `context_edit` omissions affect the checkpoint's source count and hash; replacements affect the projected record content used for derived-memory inputs. The original raw entry remains available for explicit replay.
3. Builds a checkpoint with `compactor`, `sourceCount`, `sourceHash` and `keptEntryId`. With `sessionSummary.enabled`, `sessionSummary.inject` and a session ID, `handoff.items` prioritizes initial requests, corrections, user decisions and recent checks. Each item cites an `entryId`. Paired results can also cite their `callEntryId`. Long logs retain diagnostic lines and final statistics. The complete checkpoint with a handoff fits within `min(3000, summaryMaxChars, sessionSummary.maxChars)` characters after escaping. Smaller budgets shorten excerpts, drop lower-priority items and finally fall back to a pointer.
4. Stores `sourceEntryIds`, `sourceHash`, `sourceRecordCount`, `keptEntryId`, `omittedRecordCount`, `checkpointChars`, `summaryMaxChars`, `isSplitTurn`, and `estimatedTokensAfter` (character count / 4, rounded up; not provider usage). Pi computes its own context-wide post-compaction estimate; the extension does not invent billed usage.
5. Previews each candidate compaction with Pi 1.12.0's `buildSessionProjection()`, checking the retained tail after omissions and replacements. Results must follow their calls, and ordinary calls must have results; the replaced prefix does not block compaction. Unsafe boundaries fall back only to earlier candidates in the current compaction window, after previewing each candidate. No safe boundary, failed projection, or an aborted request cancels compaction without falling back to LLM summarization. Pi's `error`/`aborted` assistant states may have calls without results. Once validation passes, checkpoint generation errors degrade to pointer JSON; a changed boundary gets a recomputed `isSplitTurn`.
6. With memory enabled, only a successful Pi compaction can append the window manifest, session facts and summary deltas to project storage. Window IDs bind the session and actual compaction entry. Legacy `details.window` remains readable. Canceled or failed compactions do not write these records.

Each `handoff.items` entry links the reported state directly to its source:

- `focused` marks a match for this request. User messages get half of the budget left after the JSON header; either side can borrow unused space. The latest substantive request can grow beyond 360 characters. A source ID remains available when the full text does not fit.
- `checkStatus` records a reported outcome (`passed`, `failed`, `cancelled` or `unknown`). Commands are distinguished before clipping, including arguments. Only a definitive retry of the same command supersedes an earlier result. Passing lint does not clear a failed test. If you focus on an older diagnostic, `supersededBy` points to the retry that replaced it. A later successful, paired `edit` or `write` reports `modifiedBy` and marks prior passes `needsRecheck`. This does not detect arbitrary shell edits.
- `tasks` comes from the latest successful pi-todo `details.tasks` snapshot in the summarized history. An empty snapshot clears the plan. Under pressure, active and pending tasks take precedence, with `omittedTasks` counting omitted entries. A task marked completed is not proof that checks passed. Without a compatible snapshot there is no inferred plan.

Original session entries are the source of historical truth; a structured session summary is a deterministic excerpt index generated from primary records, carrying source entry IDs and the source hash — it makes no semantic inferences and does not verify statements. The user-written memory log is the sole source of authoritative durable memory. Pi persists the handoff in its compaction entry. The v5 summary log stores committed handoffs and evidence deltas, balancing constraints, decisions, tasks, checks and files; it records `selectedIds` so the admitted evidence set keeps a fixed order across windows. Repeated reads are coalesced; long user messages can retain multiple excerpts. Readers support v1–v4. Upgrade all instances sharing a workspace before writing v5 logs. Non-text content such as images shows only placeholder information in the text extraction.

The extension does not delete original session entries and does not create a separate backup; the raw text still relies on Pi's session storage. A finite context cannot display all history at once.

## Development

Install dependencies:

```bash
npm ci
```

Run tests:

```bash
npm test
```

`npm test` runs unit and Pi SDK integration tests; `npm run test:integration` runs only the host lifecycle tests. Integration tests use a local Faux provider without API keys or online model requests, and write sessions and logs only to temporary directories.

Run the TypeScript type check:

```bash
npm run typecheck
```

Run the manual performance benchmark:

```bash
npm run bench
npm run bench:quality
```

`bench` measures 100 batches of 50 synthetic events, checks replayed byte length and event count, and reports physical size, write p95, cold injection and 500 warm injections (p50/p95). Tests and benchmarks use an isolated temporary home.

`bench:quality` checks handoffs at 1, 5, 10 and 20 windows, Recall@5/10, ID retrieval and warm local caches with 3000 memories. It uses synthetic data without contacting a model. An independent recovery fixture measures top-1 exact-source and exact-passage recovery, budgeted recovery and false expansions across technical identifiers, paged reads, past decisions and original-task references. It also compares a rule-based agent’s first and post-recall actions, exact arguments and reversible source recovery on synthetic build manifests. Input estimates include extra recall requests and retransmission; they do not represent real model task success, cache hits or billing. These synthetic metrics are regression signals, not guarantees about ambiguous natural-language requests.

Inspect published contents:

```bash
npm pack --dry-run
```

The published allowlist is `index.ts` and `src/`; npm also automatically includes `package.json` and README files. Test files and `tsconfig.json` are not part of the package.

## Project structure

```text
index.ts                 Pi extension entry
src/config.ts            Pi settings, legacy configuration and scope limits
src/hooks.ts             Compaction projection validation and session hooks
src/recall.ts            Recall tool and /pi-compact-recall command
src/memory.ts            Memory commands and memory/new-window tools
src/status.ts            Read-only /pi-compact-status diagnostics
src/core/content.ts      Message text, files, thinking separation, and snippet boundaries
src/core/active-context.ts  Request-only tool deduplication, deltas and masking
src/core/summary-index.ts   Hierarchical window directory for the current branch
src/core/language/      Unicode segmentation, language rules, and fuzzy matching
src/core/semantic.ts    Optional local vector retrieval and process-local cache
src/core/auto-recall.ts  Query signals and stop words
src/core/recall-hint.ts  Source checks, deduplication and request-only recovery
src/core/reference.ts    Task continuation, read order, versions and passage anchors
src/core/lock.ts         Synchronous log lock, owner-token reclaim, portable start-time identity
src/core/handoff.ts      Evidence extraction and handoff priorities
src/core/focus.ts        Per-compaction focus matching
src/core/work-state.ts   Reported task snapshots, changes and check results
src/core/ledger.ts       Bounded handoff checkpoint and audit details
src/core/session.ts      Session entry conversion, sourceClass, search, and raw replay
src/core/jsonl.ts        Corruption-safe JSONL I/O
src/core/projector.ts    Pure-function memory event projection
src/core/store.ts        Hash-chained event logs and legacy import
src/core/paths.ts        Worktree identity and storage roots
src/core/segments.ts     Verified gzip frames and active JSONL tail
src/core/atomic.ts       Validated atomic file replacement
src/core/maintenance.ts  Idle maintenance and cache budgets
src/core/observations.ts Provisional preferences and relevance filtering
src/core/window.ts       WindowManifest and hash chain
src/core/summary.ts      Deterministic session-summary extraction, isolated storage, accumulation, and search
src/core/working.ts      Authoritative-memory hint rendering
src/core/memory-policy.ts Memory write limits, proposal deduplication, and provisional TTL
src/core/memory-gc.ts   Resolve-only GC for expired or rule-derived provisional records
src/core/runtime-stats.ts Local cache and provider usage counters
src/core/derive.ts       Non-semantic rule derivation
src/types.ts             Shared types
scripts/bench.mjs        Manual performance benchmark
scripts/quality.mjs      Multi-window handoff, recall and local cache checks
tests/                   Unit tests
```

## Verification scope

Verified so far:

- Deterministic record extraction, keyword and file search, raw record preservation, and hashing.
- Thinking stays out of default search; primary/derived filtering and current-branch enforcement for the model tool.
- Deterministic memory-event replay, supersede/pin, EOF half-line tolerance, and rejected appends after a chain break.
- Window hash chain, memory command/tool entry points, and sliced long-raw reads.
- Compaction boundary checks for tool calls and tool results.
- Mode restrictions, worktree isolation, off-mode recovery, global preference filtering, locked legacy imports, lossless archiving, corruption handling and cache eviction.
- Config scaffolding, field-level merging of global and project configs, ignored invalid fields, malformed-JSON last-valid retention with one-time UI warnings, and normalization of memory/window/sessionSummary.
- Trusted-prefix append checkpoints (incremental verification, prefix tampering/truncation fallback), batched create+pin/supersede+pin writes, aggregated `files:` derivation with old file-record replacement, and `/pi-compact-gc` resolve-only cleanup.
- `manual`, `threshold`, and `overflow` compaction reasons plus aborted requests, via simulated hook events.
- Empty active lineage does not widen the search; no `context` hook is registered, and only bounded session excerpts with source IDs are injected according to configuration.
- `before_agent_start` compaction-pointer, session-summary, and authority-memory injection, including exclusion of provisional/rule/model records, the `pinnedInjection`/`sessionSummary.inject` off switches, and ordering of `pi_compact_authority` and `pi_compact_context`.
- Deterministic session-summary extraction, session isolation, hash-named per-session logs, branch accumulation, `summary`/`summary_search` recall, and rejection of untrusted prefixes in corrupted logs.
- Automatic recovery across restarts, branches and retries, context edits, version selection, small windows, exact raw-page reconstruction and weighted provider usage.
- Log locks refuse token/metadata mismatches and do not reclaim live owners by age. Invalid metadata can be reclaimed after the grace period. Portable start-time identity (Linux `/proc`, Unix `ps`, Windows `Get-Process`) and conservative unverified fallback are unit-tested without changing `process.platform` or recycling real PIDs.
- Clean dependency installation, TypeScript type checking, and real Pi CLI extension loading.

- Pi 1.12.0 SDK metadata boundaries, full overflow retry, `context_edit` omissions/replacements and candidate projections, cancellation of orphan tool results, parallel/sequential tool-batch continuation, user abort, cancellation without side effects, success-event deduplication, and session persistence/restoration.
- Memory-tool disablement, session isolation, explicit historical status queries, long-content/JSON budgets, and search/read pagination.

Online model API responses and billing, manual TUI interactions, and long-running behavior remain outside these tests.

## License

[MITNC-1.0](https://github.com/the-shop/mitnc) (MIT + NO CLAUDE License). See [LICENSE](LICENSE).
