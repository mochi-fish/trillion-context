# history-corpus-v2

Evaluation corpus for the read-only history API (`/__trillion/v1/history/*`).

- Source: https://gist.github.com/ssamurias/7976c41417a809cd9720af4971e4c3ef (author: ssamurias)
- License: MIT (see `LICENSE`).
- Everything in it is fictional: the conversations, the people, the places and the dates.

`sessions-v2.jsonl` and `questions-v2.jsonl` are the gist's files with one
character swapped throughout: the CJK character for "cat" (U+732B) became 狗
(U+72D7), because this repository keeps that character out of public text.
The swap is the same width in UTF-8, so byte counts are unchanged; it touches
only pets in the fictional chats and the questions about them.
`manifest-v2.json` pins the swapped bytes. The gist's own sha256 were
sessions-v2.jsonl e90bd7ca76ea9fba7a9867b94056b6ccba59e4fd173e0fad745e12f6ac32933a,
questions-v2.jsonl 08c47b3132f3bdc43a3ea95fe1e433033bd361c9e79c2ce2e5a8f7d152c60441.

`scenarios.json` is the gist's file with its
top-level `note` replaced by a neutral line; the scenarios themselves are
unchanged. `tests/history-corpus-eval.test.ts` adapts the scenario requests to
the v1 contract (path, top-level `since` / `until`, `audience`).
