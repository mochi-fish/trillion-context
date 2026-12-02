# Git / PR Reference

> **Not auto-loaded.** On-demand mechanics for [`AGENTS.md` §4](../AGENTS.md#4-git-safety-rules-mandatory).
> The prohibitions (never force-push `fish/main`, never merge, never publish, never push
> without a maintainer's go, never contribute upstream, never print tokens, version only
> in a release commit) stay there.

## Branches

`fish/main` is the default and only long-lived branch of `mochi-fish/trillion-context`.
Work goes on a short-lived branch (`YYYY-MM-DD_short-title`) and reaches `fish/main`
through a PR a maintainer merges, or as a maintainer's direct commit. CI runs on PRs into
`fish/main` and on pushes to it (`.github/workflows/ci.yml`).

## Opening a PR

Only after a maintainer has said the branch may be pushed:

```bash
git push origin HEAD
gh pr create --repo mochi-fish/trillion-context --base fish/main --head <branch> \
  --title "fix: short summary" --body-file pr-body.md
```

The body says what changed, why, and how it was verified (typecheck / targeted suites /
build). A PR touching `kernel/**` carries a `kernel-change: <reason>` line (CI
`kernel-guard`). Without the `gh` CLI, the REST endpoint is
`POST https://api.github.com/repos/mochi-fish/trillion-context/pulls` with
`{"title", "head", "base": "fish/main", "body"}`; keep the token in a shell variable,
never print it. Merging stays human-only.

## Porting an upstream fix

Upstream (`ranxianglei/billion-context`) is read, never written to. To bring a fix over:
take the upstream commit's patch, map it onto this fork's names with
`scripts/upstream-port/port-patch.mjs` (see `scripts/upstream-port/README.md`), apply it on
a branch, and name the upstream commit in the commit message.

## External contributors' PRs — fix directly, don't replace

Small fixes are pushed as **additive commits to the contributor's PR branch**; no
rebase-and-replace with a new PR, no closing a still-mergeable contribution in favor of a
new one — the contributor's commits, diff and authorship stay in the merged history.

- **A deleted head branch does NOT kill an open PR.** GitHub freezes the PR head at
  `refs/pull/N/head`; check `mergeable`/`mergeStateStatus` first.
- **`BEHIND` is not a blocker.** The PR does not need to contain the latest `fish/main`.

## Supplements after a merge — follow-up PR, never the merged PR

When something is missing or wrong after a PR was merged, the supplement goes into a small
follow-up PR whose body references the original PR number — never pushed into, rebased
onto, or appended to the merged PR.
