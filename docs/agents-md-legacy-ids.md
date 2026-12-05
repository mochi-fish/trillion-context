# Legacy AGENTS.md rule ids

Code comments and docs cite rules by their old `AGENTS.md` numbers (`KDD #9`, `§7.3`). `AGENTS.md` no longer numbers its rules; this table says where each one lives now. `tests/agent-rules.test.ts` fails when the repo cites an id that has no row here.

| Id | Rule | Where it lives now |
|---|---|---|
| KDD #1 | the kernel is bundled inline; `dist/index.js` is self-contained | `tsup.config.ts` (`noExternal`), `scripts/check-dist-thin-install.mjs` (CI), `tests/agent-rules.test.ts` (no kernel runtime deps) |
| KDD #2 | ACP tags are XML; in source the angle brackets are written `\x3c` / `\x3e` | `tests/agent-rules.test.ts` (literal tags in source) |
| KDD #7 | two compression modes with different summary carriers | `AGENTS.md` ("Both compression modes") |
| KDD #8 | nudge cadence is a flat 50K for every window size | `tests/golden/wire-contract/kernel.json`, checked by `tests/wire-contract-golden.test.ts` |
| KDD #9 | hosts reusing one id across personas get id + system-hash keys; permitlists widen only with traffic evidence | `AGENTS.md` ("Permitlists"), `src/session-id.ts` |
| KDD #10 | thinking-family blocks are signature-verified; never rewrite them | `AGENTS.md` ("Bytes the host executes or verifies stay verbatim") |
| KDD #11 | identity: msgid > order > hash | `AGENTS.md` ("Identity: msgid > order > hash") |
| KDD #18 | identity channels: every lane feeds one harvest seam; consumers never read client storage | `docs/identity-channels.md` |
| §7.2 | review discipline: deterministic tests; the full-suite verdict is CI | `AGENTS.md`, `tests/agent-rules.test.ts` (no fixed ports) |
| §7.3 | correctness guardrails: wire fidelity, never clobber user config, honest output, the wire ledger only grows | `AGENTS.md`; the wire ledger: `tests/agent-rules.test.ts` |
| §7.4 | merge gate: a maintainer merges; what needs a maintainer's second look | `AGENTS.md`, `.github/workflows/ci.yml` (`kernel-guard`, `version-guard`) |
