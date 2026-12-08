#!/usr/bin/env node
// Standalone mock of the read-only history API v1 (mochi-fish/trillion-context#2)
// for client authors: no proxy, no store. It loads a corpus directory, folds
// every conversation into blocks of N messages (fixed template summaries),
// writes its own token file and serves health / search / expand with the
// exact contract — through the same code the proxy uses (src/history/).
//
//   node --import tsx tools/history-mock.mjs --corpus <dir> --state-dir <dir> [--port 0] [--block-size 16]
//
// Corpus: <dir>/sessions-v2.jsonl, one conversation per line:
//   { "id": "sess-01", "messages": [ { "ref": "m00001", "role": "owner|her|other",
//     "speaker": "…", "ts": "<ISO>", "text": "…" }, … ] }
// Roles map owner / other → "user", her → "assistant". `ts` is the message's
// first-sight stamp and its exact occurrence ({ at }). Refs in responses are
// the corpus strings ("m00001"; a gap with no message uses the store form).
// The expand text is "<speaker>：<text>". The token is written to
// <state-dir>/history-token; send it as the x-trillion-token header. Binds
// 127.0.0.1 only and applies the proxy's loopback Host / Origin rules. Prints
// one JSON line when listening.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSearchV2Settings } from "../src/search-cjk/settings.ts";
import { historyRouteOf, serveHistory } from "../src/history/http.ts";
import { writeHistoryTokenFile, removeHistoryTokenFile } from "../src/history/token.ts";

const ROLE = { owner: "user", other: "user", her: "assistant" };
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

function refNum(ref) {
    const m = /^m0*(\d+)$/.exec(String(ref));
    if (!m) throw new Error(`bad ref in corpus: ${String(ref).slice(0, 20)}`);
    return Number(m[1]);
}

/** Load <dir>/sessions-v2.jsonl into mock conversations. */
function loadCorpus(dir, blockSize = 16) {
    const text = readFileSync(path.join(dir, "sessions-v2.jsonl"), "utf8");
    const conversations = new Map();
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const s = JSON.parse(line);
        const msgs = (s.messages ?? []).map((m, i) => {
            const role = ROLE[m.role];
            if (!role) throw new Error(`unknown corpus role: ${String(m.role).slice(0, 20)}`);
            const at = Date.parse(m.ts);
            if (!Number.isFinite(at)) throw new Error("bad ts in corpus");
            return { seq: i, ref: refNum(m.ref), label: String(m.ref), role, speaker: String(m.speaker ?? ""), text: String(m.text ?? ""), at };
        });
        msgs.sort((a, b) => a.ref - b.ref);
        const blocks = [];
        for (let i = 0; i < msgs.length; i += blockSize) {
            const part = msgs.slice(i, i + blockSize);
            const start = part[0].ref;
            const end = part[part.length - 1].ref;
            blocks.push({
                blockId: `b${blocks.length + 1}`,
                tier: 1,
                start,
                end,
                refs: part.map((m) => m.ref),
                summary: `Mock block ${part[0].label}–${part[part.length - 1].label}.`,
                summarySearchable: true,
                createdAt: part[part.length - 1].at,
            });
        }
        conversations.set(String(s.id), { msgs, blocks, labels: new Map(msgs.map((m) => [m.ref, m.label])) });
    }
    return conversations;
}

/** A HistorySource over loaded mock conversations. */
function mockSource(conversations, scope = "mock") {
    const settings = resolveSearchV2Settings(undefined, undefined);
    return {
        scope,
        open(conversationId) {
            const c = conversations.get(conversationId);
            if (!c) return null;
            const signature = createHash("sha256").update(JSON.stringify(c.blocks.map((b) => [b.blockId, b.start, b.end]))).digest("hex");
            return {
                conversationId,
                sessionId: conversationId,
                settings,
                archived: false,
                blocks: c.blocks,
                signature,
                async load() {
                    const refs = new Map();
                    const docs = [];
                    for (const m of c.msgs) {
                        refs.set(m.ref, { roles: [m.role], seenAt: m.at, occurredAt: { at: m.at } });
                        docs.push({ ref: m.ref, seq: m.seq, role: m.role, lane: "main", laneLabel: "", kind: "talk", weight: 1, live: true, lines: [{ ref: m.ref, speaker: m.speaker, text: m.text }] });
                    }
                    return { docs, refs };
                },
                readRange(lo, hi) {
                    return c.msgs
                        .filter((m) => m.ref >= lo && m.ref <= hi)
                        .map((m) => ({ ref: m.ref, role: m.role, seenAt: m.at, occurredAt: { at: m.at }, text: m.speaker ? `${m.speaker}：${m.text}` : m.text }));
                },
                refBounds() {
                    if (c.msgs.length === 0) return null;
                    return { min: c.msgs[0].ref, max: c.msgs[c.msgs.length - 1].ref };
                },
                // the corpus spelling for refs it has; gaps use the store form
                refLabel(n) {
                    return c.labels.get(n);
                },
            };
        },
    };
}

function hostnameOf(value) {
    if (typeof value !== "string" || !value) return undefined;
    const v = value.trim().toLowerCase();
    if (v.startsWith("[")) {
        const end = v.indexOf("]");
        return end === -1 ? undefined : v.slice(1, end);
    }
    if ((v.match(/:/g) ?? []).length > 1) return v;
    const i = v.lastIndexOf(":");
    return i === -1 ? v : v.slice(0, i);
}

function loopbackRequest(req) {
    const ra = req.socket.remoteAddress ?? "";
    if (!(ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1")) return false;
    if (!LOOPBACK_NAMES.has(hostnameOf(req.headers.host) ?? "")) return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
        const u = new URL(origin);
        return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_NAMES.has(hostnameOf(u.host) ?? "");
    } catch {
        return false;
    }
}

/** Start the mock. Resolves once it listens on 127.0.0.1. */
export async function startHistoryMock({ corpusDir, stateDir, port = 0, blockSize = 16 }) {
    const conversations = loadCorpus(corpusDir, blockSize);
    const source = mockSource(conversations, `mock:${path.resolve(corpusDir)}:${blockSize}`);
    const { token, file } = writeHistoryTokenFile(stateDir);
    const deps = { token: () => token, ready: () => true, source: () => source };
    const json = (res, status, body) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
        if (!loopbackRequest(req)) return json(res, 403, { error: "forbidden", message: "Loopback clients with a loopback Host only." });
        const route = historyRouteOf(req.url);
        if (!route) return json(res, 404, { error: "not_found", message: "Not found." });
        serveHistory(route, req, res, deps).catch(() => {
            if (!res.headersSent) json(res, 500, { error: "internal_error", message: "Internal error." });
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
    });
    const bound = server.address().port;
    return {
        port: bound,
        url: `http://127.0.0.1:${bound}`,
        token,
        tokenFile: file,
        conversations: conversations.size,
        close: () =>
            new Promise((resolve) => {
                server.close(() => {
                    removeHistoryTokenFile(file, token);
                    resolve();
                });
                server.closeAllConnections?.();
            }),
    };
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const argv = process.argv.slice(2);
    const corpusDir = arg(argv, "--corpus");
    const stateDir = arg(argv, "--state-dir");
    if (!corpusDir || !stateDir) {
        console.error("usage: node --import tsx tools/history-mock.mjs --corpus <dir> --state-dir <dir> [--port 0] [--block-size 16]");
        process.exit(2);
    }
    const port = Number(arg(argv, "--port") ?? 0);
    const blockSize = Number(arg(argv, "--block-size") ?? 16);
    if (!Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(blockSize) || blockSize < 1) {
        console.error("--port must be 0-65535 and --block-size a positive integer");
        process.exit(2);
    }
    const mock = await startHistoryMock({ corpusDir, stateDir, port, blockSize });
    console.log(JSON.stringify({ listening: mock.url, tokenFile: mock.tokenFile, conversations: mock.conversations }));
    const stop = () => mock.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
}
