# trillion-context — agent rules

Fork of billion-context v0.1.213, maintained by mochi-fish (BBleae, ssamurias). We do not contribute upstream (no issues/PRs/comments there); upstream fixes come in through `scripts/upstream-port/` and the commit names the upstream sha. The code, its comments, the tests and `.github/workflows/ci.yml` are the source of truth — read them; CI enforces what it can.

## Ask a maintainer first, every time
- Pushing, merging, tagging, publishing, or changing `version` (only in a `release v{VERSION}` commit).
- A new or re-shaped config field / env var / CLI flag: write why the existing surface can't express it and the compat story, then wait. Don't build it first.
- Never print tokens. Security problems go to a private advisory, not public commits, until fixed.

## Judgment calls the machine can't check
- **Both compression modes.** Any wire change (rebuild, system/developer, tool injection, `acp_summary`, preflight, nudge) must be right in plugin mode AND proxy mode.
- **Bytes the host executes or verifies stay verbatim**: thinking / redacted_thinking / thoughtSignature blocks, tool-call arguments. Never filter, strip or re-lay them out.
- **Identity: msgid > order > hash.** One cell's mismatch never cascades; when unsure, the whole turn degrades to the legacy path — degrade, don't guess, never fuzzy-match.
- **Ref numbers are never reused in a session**; never shrink ref maps without keeping the high-water mark.
- **疏, not 堵**: fix the mechanism that produces the defect, not its trace in transit. Out of scope → fix your part, leave a boundary note.
- **可用性永远大于性能**: restore availability first; track the performance cost separately.
- Never silently clobber or drop user config; reject malformed input loudly. Fallbacks must be sane, and a fresher authoritative source beats a static one.
- Every gate/fallback/exemption is tested in both directions (fires when it should, stays quiet when it shouldn't).
- Permitlists (persona fingerprint, identity harvest) widen only with traffic evidence.
- **先定版本**: pin the reporter's version and read the code at that tag before analysing a bug. Symptom ≠ mechanism: check upstream logs before blaming compression.
- One change, one scope; no drive-by reformatting. Small typos/log wording: fix in place (小问题直接修).
- Done = evidence: a regression test that failed before the fix, and the changed behavior actually run.
- Tests are deterministic: no ambient home or temp dirs.
- Local runs are targeted files; the full-suite verdict is CI on the pushed head.
- Flag for a maintainer's second look: `kernel/**`, `src/update.ts` (a no-op release first), identity/session binding, wire or message shape, defaults/fallbacks, security, renames of names kept for compatibility.
- Messages for degenerate states must be honest.
