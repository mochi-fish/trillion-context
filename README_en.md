![trillion-context](docs/assets/banner.jpg)

<div align="center">

<sub>Banner artwork generated from the original "Big Fat Fish" character design and released under MIT.</sub>

<br>

<a href="./README.md">简体中文</a> ｜ **English** ｜ <a href="https://github.com/ranxianglei/billion-context">Upstream billion-context Docs</a>

<br>

<div>
<a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT_%2B_Attribution-2A78D6?style=flat-square" alt="License"></a>
<a href="https://github.com/ranxianglei/billion-context"><img src="https://img.shields.io/badge/Upstream-ranxianglei%2Fbillion--context-1BAF7A?style=flat-square&logo=github" alt="Upstream"></a>
<a href="https://github.com/mochi-fish/fish-sessionless"><img src="https://img.shields.io/badge/Paired_With-fish--sessionless-3F4F59?style=flat-square" alt="fish-sessionless"></a>
<a href="https://baka.studio/p/sessionless-architecture/"><img src="https://img.shields.io/badge/Design_Spec-sessionless--architecture-EB6834?style=flat-square" alt="Design Spec"></a>
</div>

<br>

<a href="#-core-shift-coding-task-compression-vs-companion-context-management">Coding vs. Companionship</a> ｜
<a href="#-five-companion-oriented-capabilities">Key Capabilities</a> ｜
<a href="#-install-from-npm">Install from npm</a> ｜
<a href="#-configuration-switches-at-a-glance">Config Switches</a> ｜
<a href="#-zero-intrusion-off-switch-guarantee">Byte-Identical Guarantee</a> ｜
<a href="https://baka.studio/p/sessionless-architecture/">Original Interactive Spec</a> ｜
<a href="#-license--upstream-attribution">License & Attribution</a>

</div>

---

**`trillion-context`** is a **companion-oriented context management proxy** forked from **[`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context)**, serving as one of the four single-responsibility pillars in **[`mochi-fish/fish-sessionless`](https://github.com/mochi-fish/fish-sessionless)** alongside **[`mochi-fish/dsh-fish`](https://github.com/mochi-fish/dsh-fish)**.

📐 **[Read the Original Interactive Design Specification (baka.studio)](https://baka.studio/p/sessionless-architecture/)** — Explains how `trillion-context` acts as the immutable verbatim store, water-level controller (`W`), Chinese conversational recall & date-anchoring layer (`G2`), and evidence-ledger manifest writer (`P0`).

<p align="center">
  <img src="docs/assets/pipeline.svg" alt="trillion-context Companion Context Management Pipeline" width="100%">
</p>

## 🎯 Core Shift: Coding Task Compression vs. Companion Context Management

**Upstream `billion-context` is built primarily for coding, debugging, and bounded engineering tasks; `trillion-context` is built for long-term AI companion context management.**

When a single session is no longer a ticket you close once tests pass — but a companion's **entire continuous life timeline** spanning months or years — what must be preserved, who writes summaries, and how memories are recalled change fundamentally:

| Dimension | Upstream `billion-context` (Coding & Task Agents) | `trillion-context` (Long-Term Companion Context Management) |
|---|---|---|
| **Goal of a Session** | **Task closure**: once a feature or bugfix ships, intermediate trial-and-error can be aggressively compacted away | **One continuous life history**: everyday chats, shared experiences, moods, and multi-month promises never "close out" |
| **Who Writes Summaries** | Auxiliary background models may summarize turns or aggressively truncate tool outputs to maximize throughput | **Never ghostwrite (`noGhostwrite`)**: auxiliary-model summaries erase her voice and leak private turns to side models; crossing the water level only nudges her to fold blocks in her own words |
| **What Folds Preserve** | Optimized around file diffs, error resolutions, and engineering next steps | **Paired Chinese `fish` rule pack**: date-headed entries preserving speakers, spoken promises, and open questions — while raw turns stay untouched in the verbatim store |
| **How Old Turns Are Recalled** | Tuned for high-entropy code symbols, file paths, stack traces, and English substring matching | **Tuned for everyday Chinese conversation**: strips channel envelopes, downweights frequent address terms, and runs **CJK unigram+bigram BM25 (`cjk`)** with overlapping sliding windows, `around` expansion, and `promiseFlip` ("you ↔ I") lookup |
| **Temporal Grounding** | Cares about current repo state; "let's deploy next Wednesday" from weeks ago needs no conversion | **Execution-time relative-date notes (`dateNotes`)**: recalling "next Wednesday" or "in three days" attaches `(=YYYY-MM-DD)` inline while skipping quotes, hypotheticals, and past-tense narratives |
| **Identity & Model Hops** | Static system prompts; single sessions rarely hop across heterogeneous model providers | **Protects the latest trailing identity/wake system prompt**, plus per-model input-budget windows, post-switch truncation hold, stale-thinking strip-retry, and OpenAI/vLLM reasoning preservation |
| **Privacy & Auditability** | Local single-developer CLI sessions | **Out-of-band Evidence Ledger (`fishLedger`)**: writes zero-plaintext request-manifest hashes and real/estimated usage rows to `fish-sessionless` |

## ✨ Five Companion-Oriented Capabilities

1. **🌊 Water Level & Self-Written Folding (`W`)** — Per-session water level (e.g., `256k`), `noGhostwrite` (never delegating summaries to side models), `requireUsageSampleForTruncate` (never cutting/locking on unverified estimates), trailing system-prompt protection, `epochMajorityGuard`, and host-file image folding with path placeholders (`foldHostFileImages` / `foldHostFileImagePaths`).
2. **🔍 Everyday Chinese Verbatim Recall & Hierarchical Decompress (`G2` + `0.4.3` Pack)** — Envelope-stripped CJK unigram+bigram BM25 (`engine: "cjk"`), `UTC+9` occurrence date headers (`includeDateHeader`), unfolded recent-tail search (`includeUnfoldedTail`, fail-closed on non-owner turns when `readers` are unmatched), built-in CJK synonyms (`builtinSynonyms`), `around` & `promiseFlip`, plus `decompressHierarchy` (`T2`/`T3` child-block directories, inline `offset`/`limit` leaf pagination without `toFile` temp spills, endogenous `turnReaders <= rowReaders` `"owner"`/`"cat"`-compatible audience & tombstone self-filtering), chronological `acp_status` (`acpStatusChronological` / `summaryAnchorBlockId`), and the bundled Chinese rule pack [`packs/fish.json`](packs/fish.json) (`0.4.3`, the same release as [`fish-pack-zh`](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-pack-zh)). The pack is off by default; to use it, put `"compress": { "promptPack": "fish" }` in the config file — no file to copy (your own `<config dir>/packs/fish.json` wins if there is one). That setting alone switches the how-to-read-summaries text, the nudges and three tool descriptions; the four rule texts for writing summaries and merging tiers 2 and 3 stay at the defaults. To switch those too, follow [the fish-pack-zh steps](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-pack-zh#启用中文压缩规则) and also set `compress.prompts` and `compress.acknowledgePromptsRisk`.
3. **📅 Execution-Time Relative Date Annotations (`fish.dateNotes` · `reldate v3`)** — Inline `(=YYYY-MM-DD)` resolution on `search_context` and `decompress` outputs without mutating stored text or invalidating request-time cache IDs; skips quotes, reported speech, hypotheticals, and past narratives such as "三天后悔了" while preserving genuine future plans such as "三天后生日".
4. **🔄 Multi-Model Switching & L1 Outbound Wire Guards** — Per-model input water levels (`limitMode: "input"` + `modelWindows`), `#2490` / `#4079` soft-window false-`413` fix (sizing catastrophic byte ceilings against `Math.max(limit, nativeWindow ?? 0, MIN_ASSUMED_WINDOW_TOKENS)`, excluding unbilled/sanitized completed prior-turn reasoning, and preventing soft-cap `localRefusals` from poisoning larger native windows), `emptyTurnPolicy: "allow_after_tool"`, L1 DeepSeek-only `outboundSanitizePriorThinking` (`"strip_loops"` / `"drop_completed"`, hard no-op on Anthropic & Google/Gemini), L1 `tombstonesDir` recall masking, `outboundCompactOldToolResults`, `foldHostFileImageHint`, `truncateHoldAfterSwitch`, `strip_retry`, and `openaiReasoningAliases`.
5. **📒 Out-of-Band Evidence Ledger & Offline Slice Export (`fishLedger` / `trillion fish-export`)** — Emits zero-plaintext outbound `request-manifest` hashes and usage rows to [`fish-sessionless`](https://github.com/mochi-fish/fish-sessionless), and provides `trillion fish-export` for read-only incremental `m`-cursor offline slicing (hard-refusing any live runtime path with `REFUSE_LIVE_PATH` / exit `2`).

## 📦 Install from npm

```bash
npm install -g @mochi-fish/trillion-context
trillion --version
```

- **Package and command**: the npm package is `@mochi-fish/trillion-context`; the command is `trillion` (with the alias `trillion-proxy`). It does not claim upstream's `bili`, and its help, logs, hints and panels say `trillion`.
- **As a DSH plugin**: `dsh plugin --profile <name> add @mochi-fish/trillion-context`, or `trillion plugin install dsh` once the CLI is installed. The shipped [`dsh.bundle.patch.yml`](dsh.bundle.patch.yml) mounts the entries `trillion-context` (`@mochi-fish/trillion-context`) and `trillion-context-compaction-gate` (`@mochi-fish/trillion-context/dsh-compaction-gate`) by the npm name; the browser module id and the settings panel use the same name. The same file also sets `retryPolicy` on the `llm-deepseek` and `llm-deepseek-account` rows (DSH's default retryable codes plus `MALFORMED_RESPONSE`), which applies to every request in the profile that goes through those two providers; to choose your own retries, set them in the profile's own `cordis.patch.yml`, which DSH applies after every bundle layer, so it wins.
- **No remote feeds by default**: auto-update (`autoUpdate`), advisory checks (`advisoryCheck`) and release-notes checks (`releaseNotesCheck`) are off unless you turn them on — `"autoUpdate": true` / `"advisoryCheck": true` / `"releaseNotesCheck": true` in the config file, or `ACP_AUTO_UPDATE=1` / `TRILLION_ADVISORY_CHECK=1` / `TRILLION_RELEASE_NOTES_CHECK=1` in the environment. Even then they only consult this project: `@mochi-fish/trillion-context` on npm (plus the `@mochi-fish/trillion-context-advisories` and `@mochi-fish/trillion-context-release-notes` feed packages), the update policy and announcements on this repository's `fish/main`, and this repository's Releases. **They never "update" you to upstream `billion-context`.** The two feed packages are not published yet; until they are, turning `advisoryCheck` / `releaseNotesCheck` on only logs that the feed is unreachable (both fail open).
- **Versions**: this fork has its own release line from `1.0.0` on; the upstream release the code is based on (now `0.1.213`) is recorded as `trillion.upstreamBase` in `package.json` and reported by `/__trillion/health` as `upstreamBase`. Earlier builds were numbered `0.1.213-fish.<MMDD>`.
- **How it is built**: since `1.0.0` the source itself is the `@mochi-fish/trillion-context` package — `npm run build` and `npm pack` give the published tarball, and the [`release-npm-trillion`](.github/workflows/release-npm-trillion.yml) workflow publishes it through npm trusted publishing, with provenance. Releases up to `0.1.213-fish.1129` were built under upstream's package name `billion-context` and renamed only for npm; a profile that installed one of those tarballs under the old name has to swap the dependency (remove `billion-context`, add `@mochi-fish/trillion-context`). Config and data are picked up where they are (see below).

### Relationship to upstream `billion-context`

- **Two different packages**: upstream is `billion-context` (command `bili`); this one is `@mochi-fish/trillion-context` (command `trillion`). The code is forked from upstream (MIT plus an attribution term, see below).
- **Directories**: a fresh install uses `~/.config/trillion-context/trillion-context.json`, `~/.local/share/trillion-context`, `~/.local/state/trillion-context` (log `trillion.log`) and `~/.cache/trillion-context` (or wherever the `XDG_*` variables point). Each of the four is decided once at start: when only the `billion-context` directory exists — left by upstream or by an earlier release of this fork — it is used in place, with its `billion-context.json` and `bili.log`, and a log line says so. When the new directory exists but is empty while the old one holds data, the old one is used and the log says so loudly. Nothing is ever copied, moved or deleted; to settle on the new names, move the contents yourself while nothing is running. `TRILLION_CONFIG_FILE` (or the inherited `BILI_CONFIG_FILE`) still points at any file directly. Session data (the folded blocks and the originals `decompress` needs) lives under `sessions/` in the data dir and is reused in place with it, unconverted; after switching from upstream, one `search_context` call in an old conversation shows the old blocks are recognised. Data written by upstream versions after `0.1.213` has not been checked version by version, so back the data dir up before switching. To try it without touching live data, set `TRILLION_HOME=<dir>`: all four roots go there, with no XDG lookup and no reuse of the old dirs.
- **Environment variables and routes**: variables are named `TRILLION_<X>` and `TRILLION_CONTEXT_<X>`; the inherited spellings `BILI_<X>` and `BILLION_CONTEXT_<X>` are still read. When both are set the `TRILLION_` name wins, and a log line notes when only the old names are in use. `ACP_*` variables are unchanged. The HTTP routes `/__trillion/…` and `/trillion/<upstream>` are accepted alongside `/__bili/…` and `/bili/<upstream>`.
- **Do not run both**: when upstream `billion-context` is also enabled in the same DSH profile, `trillion-context` stands down for that run, leaves compression to the upstream copy, and says so in the log, `/acp` and the settings page («同一个 profile 里还装着上游 billion-context，两个压缩插件不能同时用»); remove one of the two and restart. If upstream is only listed as a dependency and not enabled, `trillion-context` keeps working and just reminds you to remove it. For other hosts the conflict scan lists upstream as a conflicting compressor, and a proxy that answers as upstream is never adopted or shut down. A few host slots keep upstream's names so that installs line up — the OpenCode plugin directory, the Kimi and Hermes plugin id and the Codex plugin name `billion-context`, the MCP server name `bili` — so installing this package there replaces upstream's entry.
- **One compressor per profile**: once installed, it owns every session in that DSH profile (passthrough ones included) and DSH's own compaction is refused; there is no per-session switch between companion, engineering or hands-off, and installing it next to another compression plugin (wanjuan, for example) is not supported. To keep a companion and work apart, use two profiles.
- **Names in the source**: the code uses trillion's own names (`TrillionMessage`, `TRILLION_*` constants, `trillion_gate_*` error codes). The inherited `bili` spellings stay only where something outside the running process reads them: the `x-bili-*` headers and `/__bili/`, `/bili/<upstream>` routes (an older proxy may still be answering; the trillion spellings are accepted too), the `bili` MCP server, markers and ids written into conversations (`<bili_output_steering>`, `[bili-compress-decision]`, `msg_bili_…`), files and data on disk, the `bili_throttle_*` codes another instance reads, the web panel's browser-storage keys (`bili-language` and the like; a `trillion-*` spelling is read when the old key is absent, never written), and the ids of the DSH settings section, Context tab and banner (`bili`, `bili-context`, `bili-upstreams`). `scripts/upstream-port/` maps an upstream patch onto these names before it is applied.
- **Three security issues tracked publicly upstream are fixed here**: `decompress` `toFile` writes only into the proxy's own export directory (`<state dir>/decompress`) — paths outside it and links leading out are refused, and an existing file is never overwritten (a numbered sibling is written instead) (upstream #6333); the `/bili/` tunnel's loopback-to-loopback management exemption also requires a loopback-form inbound `Host`, so a DNS-rebinding page cannot reach another instance's management plane (upstream #6334); the proxy's own `x-bili-*` / `x-trillion-*` request headers no longer reach the model endpoint (only the `x-bili-hop`, `x-bili-tunnel` and `x-bili-ws-lane` chain markers ride on), and a plugin host's session id is no longer sent as `x-session-id` unless `promptCache.routing` is `auto` / `enabled` (upstream #6335).
- **Going back to upstream**: back up the directories above, uninstall this package, and install `billion-context`. Upstream only reads the `billion-context` directories, and config keys added by this fork are not recognized there.

### Using it with other plugins

Every one of these is optional. Replace `<your profile>` with your own, and restart DSH after installing:

```bash
dsh plugin --profile <your profile> add @mochi-fish/trillion-context
```

| Installed with | What you get | What to watch for |
|---|---|---|
| Nothing else | When a session in this profile is nearly full, old turns are folded into summaries. The model gets four tools — `compress`, `decompress`, `search_context`, `acp_status` — to fold and to look up the original words. `/acp` shows the state; the settings page has a panel | Nothing to set |
| [dsh-fish](https://github.com/mochi-fish/dsh-fish) | Her session is folded too, normally with summaries she writes herself | dsh-fish only gives her the tools on its list. Versions after 1.4.6 allow `compress` and `acp_status` automatically; on 1.4.6 and earlier, add both yourself under 设置 → 大肥鱼 → 插件 → 她能用的工具 (`tools.allow` in the config). Without `compress` she cannot fold: the proxy writes the summary for her, and with `noGhostwrite` on the session stays full and ends in a 413. `search_context` and `decompress` can bring back any old turn, so they are allowed automatically only when fish-bridge is installed; without the bridge you can add them yourself, but then she also has them on turns started by other people |
| [fish-ledger](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-ledger#readme) | The ledger also records what each request really sent and the usage the provider reported; no conversation text | Create a `proxy` directory inside the ledger directory and put an empty file named `enabled` in it. If the ledger is not in `~/.dsh-fish-ledger`, or `DSH_HOME` or `DSH_FISH_HOME` is set, also set `FISH_LEDGER_DIR` to the ledger's full path for the process that starts DSH |
| [fish-bridge](https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-bridge#readme) | QQ and Telegram messages go into her session, which is folded the same way | On group and visitor turns the bridge blocks `search_context` and `decompress`, so old turns are not shown to other people. That is intended; leave it |
| Upstream `billion-context` | Nothing; keep only one per profile | Remove upstream first: `dsh plugin --profile <your profile> remove billion-context`, then restart DSH. While both are enabled, compression is left to the upstream copy |

- **Model lines that are not compressed**: Bedrock requests in DSH cannot be picked up and are not compressed; use another provider for long conversations. Codex normally uses a WebSocket; while the proxy is up it is switched to HTTP and compressed, with nothing to set. A socket opened before the proxy was up is reused for a while; to switch at once, start a new session or set that provider's `transport` to `sse`. When requests bypass the proxy, the log, `/acp` and the settings page name the model line.
- **Behind a network proxy**: if DSH was started with `HTTPS_PROXY` or similar, the compression proxy uses it for model requests too, and honours `NO_PROXY`. To keep it direct, set `"upstreamProxyMode": "direct"`; see [`CONFIGURATION.md`](CONFIGURATION.md#proxy).
- **Turning it off**: switch off the whole `@mochi-fish/trillion-context` bundle on DSH's plugins page, or run `dsh plugin --profile <your profile> remove @mochi-fish/trillion-context`, then restart. Do not switch off only its `trillion-context` row: in profiles without the web page, DSH's own auto-compaction would still be off, so nothing would compress. To turn it off for one run, start DSH with `TRILLION_CONTEXT_PLUGIN=0`; DSH's own compaction then works as usual.
- **`sdk-minimal` is not supported**: that profile has no command service, so the plugin never starts, and the retry settings this package writes for `llm-deepseek` replace that row's own settings.

## ⚙️ Configuration Switches at a Glance

All companion extensions live behind explicit **default-off** flags:

| Config Key | Default | Effect When Enabled |
|---|---|---|
| `compress.sessions[<id>].noGhostwrite` | `false` | Nudges self-written folding over water level; forbids ghostwritten summaries |
| `compress.sessions[<id>].requireUsageSampleForTruncate` | `false` | Requires verified provider usage readings before emergency truncation |
| `compress.sessions[<id>].limitMode` + `compress.modelWindows` | `"window"` | `"input"` computes per-model input water levels after output headroom |
| `compress.sessions[<id>].truncateHoldAfterSwitch` | `0` | Holds new emergency cuts for `1–8` requests after switching models/windows |
| `compress.sessions[<id>].anthropicThinkingBinding` | off | `"strip_retry"` strips mismatched thinking blocks and retries on `400` |
| `compress.sessions[<id>].openaiReasoningAliases` | `false` | Preserves `reasoning` / `reasoning_text` on OpenAI-compatible lanes |
| `compress.search.engine` | `"substring"` | `"cjk"` enables Chinese unigram+bigram BM25 sliding-window recall |
| `compress.emptyTurnPolicy` (all sessions) / `compress.sessions[<id>].emptyTurnPolicy` | `"default"` | `"allow_after_tool"` finishes pure-thinking STOP turns cleanly after `>= 1` tool call; a zero-tool empty turn that is still empty after its one retry no longer ends in `the turn degenerated again after the continuation nudge` |
| `compress.sessions[<id>].outboundSanitizePriorThinking` | `"off"` | `"strip_loops"` / `"drop_completed"` strips prior-turn thinking filler loops on DeepSeek L1 wire |
| `compress.sessions[<id>].outboundCompactOldToolResults` | `false` | Pointerizes older large tool results on L1 wire while protecting companion tools |
| `compress.sessions[<id>].foldHostFileImageHint` | `false` | Appends `read_image` recovery hint onto folded host-attachment blocks on L1 wire |
| `compress.sessions[<id>].decompressHierarchy` / `enforceAudience` | `false` | Enables `T2`/`T3` child directories, inline `offset`/`limit` pagination & audience filtering |
| `compress.sessions[<id>].acpStatusChronological` / `summaryAnchorBlockId` | `false` | Sorts `acp_status` blocks chronologically / tags `[Compressed conversation section] [bN]` |
| `compress.search.around` / `promiseFlip` / `builtinSynonyms` | `false` | Neighborhood expansion / bidirectional promise lookup / built-in CJK synonyms |
| `compress.search.includeDateHeader` / `includeUnfoldedTail` | `false` | Prepends occurrence date headers / searches unfolded tail (fail-closed on non-owner turns) |
| `fish.tombstonesDir` / `fish.readersLedgerDir` | off | Masks recalled messages and enforces per-message `readers` audience subset checks |
| `fish.dateNotes` | off | Attaches `reldate v3` `(=YYYY-MM-DD)` notes on `search_context` / `decompress` |
| `fish.dateNotes.tzOffsetMin` | `540` | Time zone, in minutes, for the dates above. The default is UTC+9 and does not follow this machine's zone; set your own elsewhere, for example `480` for Beijing. Decide it before turning `fish.dateNotes` on |
| `fishLedger` | off | Emits zero-plaintext request manifests and usage rows to `fish-sessionless` |
| `autoUpdate` / `advisoryCheck` / `releaseNotesCheck` | `false` | Turns on the npm update check / advisory watcher / release-notes feed (this project's sources only) |

## 🔒 Zero-Intrusion Off-Switch Guarantee

- **Byte-Identical When Off**: With all switches at their defaults, `E0-wire` (multi-protocol wire replay) and `E0-golden` (thousands of retrieval comparisons) enforce **zero byte diffs** in outbound requests, ledger rows, `search_context` outputs, `session_ext`, and session metadata against the upstream baseline.
- **Read-Only History API Changes Nothing**: `/__trillion/v1/history/*` (on by default; `history.enabled` / `TRILLION_HISTORY=0` turns it off; discover the live proxy via `<stateDir>/instances/*.json` — pid alive and latest in the same `lane`, with `proxy-origin` as compatibility fallback only — see [`PLUGIN.md`](PLUGIN.md) §9) only reads the unified store with plain queries — no session loads, locks, dirty marks, writes or temp files. On or off, outbound request bytes, ledger rows, `search_context` results, `session_ext` and session stats are byte-identical (`tests/history-endpoint.test.ts` checks the store tables and change counter before and after, and that no session was loaded).
- **Fail-Safe Config Degradation**: Invalid extension config blocks log a warning and fall back cleanly to upstream behavior.

## 🌿 Upstream Docs & License Attribution

- For **coding-agent setup** (Claude Code, Codex, OpenCode, Gemini CLI, etc.) and general CLI commands (`trillion sessions`, `trillion storage gc` — upstream writes them as `bili …`), see this repository's [`CLIENTS.md`](CLIENTS.md) and [`CONFIGURATION.md`](CONFIGURATION.md) (upstream's own docs at [`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context) write the same commands as `bili …`); `trillion --help` lists every command.
- **Session store backup & repair**: `trillion storage backup [--keep N]` writes a verified `index.db` snapshot into `backups/` under the sessions directory, safe while the proxy runs, 3 kept by default; `trillion storage repair --from <backup.db>` restores one, and without `--from` it salvages the damaged file row by row. Stop the proxy before a repair; the damaged files are renamed and kept in place.
- **Benchmarks & quality checks**: `npm run bench` drives the real proxy with synthetic conversations and reports the wait added per turn, whether the prompt-cache prefix survives, and whether anything is lost after folding; results can be saved as a baseline and compared later. What each case means, how to compare and what is not covered: [`bench/README.md`](bench/README.md) (Chinese).
- **Branches & Releases**: `fish/main` is the companion line grown from upstream `v0.1.213`. Tag `v0.1.213-fish.1120` (`c8142155`) marks the initial squashed baseline; **`v0.1.213-fish.1129`** shipped `reldate v3`, `emptyTurnPolicy`, L1 `outboundSanitizePriorThinking` & tombstone masking, hierarchical `decompress`, enhanced CJK `search_context`, bundled [`packs/fish.json`](packs/fish.json) (`0.4.0`), and the `#2490` soft-window false-`413` fix; **`v1.0.0`** renames the package, the commands, the directories and everything people or models see to `trillion-context`, keeping every upstream name that history, running instances and host configs recognize, and starts this fork's own version line; **`v1.0.1`** fixes the proxy watchdog: when the host process is still alive and only its heartbeats stall (common on a busy Windows desktop, around 20 s at a time), the proxy no longer takes the host for gone and shuts itself down under the in-flight turn, which was then refused locally (`the bili proxy died and no replacement came up`); the heartbeat window goes from 15 s to 10 minutes, and a host that really exits is still caught by the pid liveness check within seconds. `master` mirrors upstream.
- Licensed under the **[MIT License (with one additional attribution term)](LICENSE)**:

> **Attribution**  
> This repository is forked from and built upon **[ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)** (and its kernel **[ranxianglei/acp-kernel](https://github.com/ranxianglei/acp-kernel)**). Per the **Additional Term** in [`LICENSE`](LICENSE), any user-facing product or service using this software must state that it uses `billion-context` with a link back to [`https://github.com/ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context) in its home page, documentation, or About/Credits page.

Independent community project; not affiliated with DeepSeek or DSH. Please report security issues privately via GitHub Security Advisories.

<br>

<div align="center">

_Coding tasks finish and move on; a companion's life story stays whole — folded in her own words, with every verbatim memory still waiting underneath._

<br>

<a href="https://github.com/mochi-fish">
  <img src="https://avatars.githubusercontent.com/u/359321332?v=4" width="56" alt="mochi-fish" />
</a>

</div>
