# Porting an upstream fix

trillion-context renamed billion-context's names (1.0.0). An upstream
patch still says `BiliMessage`, `BILI_*`, `bili tool …`, `kernel/src/wire/bili-message.ts`;
`port-patch.mjs` rewrites it into our names first, so applying it stays mechanical.

```sh
# in a trillion-context checkout that has the upstream remote fetched
git format-patch -1 <upstream-sha> --stdout > up.patch
node scripts/upstream-port/port-patch.mjs up.patch > ours.patch
git am -3 ours.patch          # or: git apply -3 ours.patch
```

Exit code 3 means the patch was mapped but some lines use a bare `bili` or `BILI` in
code (a variable the rename renamed, or the `bili` MCP key / a `BILI` env-name prefix
that stays): they are listed on stderr, check them by hand. Inside a string or a
comment they are left alone and not listed. Exit code 0 means nothing needed a look.

What it does, in order, for every context / removed / added line of the patch:

1. **Line memory.** When the checkout has the rename commits (`renameRange` in
   `rename-map.json`), every line the rename changed only by its names — messages,
   log text and docs included — is remembered as old line → new line. A patch line
   equal to an old line (indentation aside) becomes our line verbatim.
2. **Name tables** for everything else (`rename-map.json`): literal names and
   prefixes (`bili-message`, `__BILI__`, `bili-mcp-`), whole identifiers
   (`BiliMessage` → `TrillionMessage`), upper-case `BILI_*` / `BILLION_CONTEXT_*`
   names → `TRILLION_*` / `TRILLION_CONTEXT_*`, and file paths.

Never touched: names something outside the running process reads — the `x-bili-*`
headers and `/__bili/`, `/bili/<upstream>` routes, the `bili` MCP server, markers
written into conversations, files on disk (the `bili-proxy-<port>.log` port log too),
`bili_throttle_*` codes, `Symbol.for("billion-context.*")` keys, the web panel's
localStorage / sessionStorage keys (`bili-language`, `biliConflictDismiss`, …) and the
DSH slot ids (`bili`, `bili-context`, `bili-upstreams`) — and Bilibili's `bili_*` tools. Comment prose
that says bili was left as upstream wrote it, so those lines port unchanged.

`notes` in `rename-map.json` lists the few renames no table can express (bare
`"bili"` values renamed by hand, the pi footer status key that shares the pi
package's name, test temp-dir stems).
