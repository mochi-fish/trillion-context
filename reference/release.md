# Release Workflow Reference

> **Not auto-loaded.** On-demand mechanics for [`AGENTS.md` §5](../AGENTS.md#5-release-workflow).
> The hard rules (a maintainer starts every release, Agents never tag or publish,
> version only in a release commit, updater changes need a no-op release first) stay there.

trillion-context releases are **tags on `fish/main`**. Pushing a tag `v{VERSION}` runs
`.github/workflows/release-npm-trillion.yml`, which builds, tests, packs and publishes
`@mochi-fish/trillion-context` with npm trusted publishing (OIDC) and provenance. There
are no release branches, release PRs, bugfix lanes, one-click workflows or kernel releases
in this repo; those upstream workflows were not carried over.

## Steps

An Agent may do steps 1–3 locally and propose the release; steps 4–5 are a maintainer's.

1. **Start from current `fish/main`** with a clean tree; confirm the last CI run on it is green.
2. **Release commit** (one isolated commit, nothing else in it):
   ```bash
   npm version --no-git-tag-version <VERSION>        # changes package.json (+ package-lock.json)
   node scripts/sync-codex-plugin-version.mjs        # plugin manifest versions follow package.json
   git commit -am "release v<VERSION>"
   ```
   Versions are plain `X.Y.Z` (this fork's own line, `1.0.0` on); the workflow rejects
   anything else, prereleases included. When the code moves to a newer upstream base,
   update `trillion.upstreamBase` in `package.json` in the same release commit.
3. **Pre-flight** on that commit: `npm run typecheck`, the targeted suites for what changed
   since the last tag, `npm run build`. Optionally run the workflow by hand
   (`workflow_dispatch`, `publish` unchecked) on the branch: it does everything except the
   real publish (`npm publish --dry-run`).
4. **Push the commit to `fish/main`** and wait for CI.
5. **Tag and push the tag**: `git tag v<VERSION> && git push origin v<VERSION>`.
   The workflow checks that the tag equals the package.json version, the package identity
   (name, bins `trillion` / `trillion-proxy`, repository) and the manifest sync, runs the
   tests this fork added or changed since the upstream base tag (`v` + `trillion.upstreamBase`, and the changed kernel tests), builds,
   packs, smoke-tests the tarball in an empty directory, and hands the tarball to a separate
   `publish` job (environment `npm`, `id-token: write`) that only verifies its checksum and
   publishes it.

## First publish of a package name

npm can only attach a trusted publisher to a package that exists. The first version of a new
name (`@mochi-fish/trillion-context` itself, or a companion such as
`@mochi-fish/trillion-context-advisories`) is published once by a maintainer by hand, from a
tarball built and checked the same way; then, on npmjs.com, the package gets
`mochi-fish/trillion-context` + `release-npm-trillion.yml` + environment `npm` as its trusted
publisher, and publishing access is set to require 2FA and disallow tokens. Versions after
that come only from the workflow (with provenance).

## Companion feeds

The updater, advisory and release-notes checks read companion packages
(`@mochi-fish/trillion-context-advisories`, `@mochi-fish/trillion-context-release-notes`). All three checks
default to off in this fork (`autoUpdate`, `advisoryCheck`, `releaseNotesCheck` are `false`);
nothing needs publishing for a normal release.

## Auto-update testing

To test that a running older version updates itself to a newer registry version (only
meaningful with `autoUpdate` turned on):

```bash
# 1. Install the older version
npm install -g @mochi-fish/trillion-context@<OLD>
# 2. Publish the newer version (maintainer: tag → workflow)
# 3. Start the older version with autoUpdate on
trillion start --port 19195
# Within ~10s (startup check) it detects the new version and installs it, logging:
#   [update] new version found: <OLD> → <NEW>, downloading…
#   [update] installed <OLD> → <NEW>. Restart to finish.
```

## Releasing changes to the auto-update mechanism itself

**`src/update.ts` is load-bearing for every future upgrade.** A release with a broken
updater leaves every install that takes it unable to update again, and most users never
notice. Therefore any change to the download / extract / install / version-check logic is
validated with a **no-op release first**:

1. Ship a no-op release (version bump only; the commit message says it is a validation
   release). This proves the *existing* upgrade path works end to end: the installed
   version updates to the no-op release using the old code.
2. Only after the no-op release is on npm (`npm view @mochi-fish/trillion-context version`)
   AND a real upgrade has been observed (`[update] installed OLD → NEW` in the log), ship the
   updater change as a separate later release.
3. If the no-op upgrade fails, stop and fix the existing path first.

(Upstream learned this with its v0.1.22: the Windows updater fix was held back until a
no-op release proved the running version could still update itself.)
