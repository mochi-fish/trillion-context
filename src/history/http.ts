/**
 * HTTP half of the read-only history API v1 (mochi-fish/trillion-context#2):
 * token check, method, a small body cap, validation, and the fixed error
 * bodies `{ "error": "<code>", "message": "<short fixed English>" }` (raw
 * exception text is never echoed). The proxy mounts it on its admin surface
 * after the admin gates (loopback, tunnel header, Host / Origin);
 * tools/history-mock.mjs mounts it on its own loopback server.
 *
 *   GET  /__trillion/v1/history/health
 *   POST /__trillion/v1/history/search
 *   POST /__trillion/v1/history/expand
 *   POST /__trillion/v1/history/aggregate
 *
 * (`/__bili/v1/history/…` is the same route: the proxy rewrites the prefix.)
 */

import type http from "node:http";
import { aggregateHistory, expandHistory, HISTORY_API_VERSION, HistoryStoreError, parseAggregateRequest, parseExpandRequest, parseSearchRequest, searchHistory, type HistorySource } from "./core.js";
import { historyTokenMatches } from "./token.js";

type HistoryRoute = "health" | "search" | "expand" | "aggregate";

const ROUTE_RE = /^\/__(?:bili|trillion)\/v1\/history\/(health|search|expand|aggregate)(?:\?[^#]*)?$/;

/** The history route a request URL names, or null. */
export function historyRouteOf(url: string | undefined): HistoryRoute | null {
    if (url === undefined) return null;
    const m = ROUTE_RE.exec(url);
    return m ? (m[1] as HistoryRoute) : null;
}

/** Request bodies above this are refused with 413. */
const BODY_MAX_BYTES = 64 * 1024;
/** After a 413 the rest of the body is read and dropped up to this size, so
 *  the client gets the answer instead of a reset; past it the socket is cut. */
const DRAIN_MAX_BYTES = 1024 * 1024;

interface HistoryHttpDeps {
    /** This process's token; null = none issued (every request is 401). */
    token(): string | null;
    /** False until the server has finished starting. */
    ready(): boolean;
    /** Throws HistoryStoreError when the store cannot be read at all. */
    source(): HistorySource;
}

let lastIndexState: "ready" | "degraded" = "ready";

function send(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
    res.end(JSON.stringify(body));
}

const fail = (error: string, message: string): { error: string; message: string } => ({ error, message });

function presentedToken(req: http.IncomingMessage): unknown {
    // the proxy renames x-trillion-* request headers to x-bili-* before routing
    return req.headers["x-trillion-token"] ?? req.headers["x-bili-token"];
}

type BodyRead = { ok: true; text: string } | { ok: false; reason: "too_large" | "aborted"; seen: number };

function readBody(req: http.IncomingMessage): Promise<BodyRead> {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > BODY_MAX_BYTES) return Promise.resolve({ ok: false, reason: "too_large", seen: 0 });
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = (r: BodyRead): void => {
            if (done) return;
            done = true;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            resolve(r);
        };
        const onData = (c: Buffer): void => {
            size += c.length;
            if (size > BODY_MAX_BYTES) {
                chunks.length = 0;
                req.pause();
                finish({ ok: false, reason: "too_large", seen: size });
            } else chunks.push(c);
        };
        const onEnd = (): void => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
        const onError = (): void => finish({ ok: false, reason: "aborted", seen: size });
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
    });
}

/** Answer 413. The rest of the body is read and dropped first (up to
 *  DRAIN_MAX_BYTES): closing a socket with unread input resets it, and the
 *  client would see the reset instead of the answer. */
function refuseTooLarge(req: http.IncomingMessage, res: http.ServerResponse, seen: number): void {
    const body = fail("payload_too_large", `The body is larger than ${BODY_MAX_BYTES} bytes.`);
    let answered = false;
    const answer = (cut: boolean): void => {
        if (answered) return;
        answered = true;
        if (cut) res.on("finish", () => req.destroy());
        send(res, 413, body, { connection: "close" });
    };
    req.on("error", () => {});
    const declared = Number(req.headers["content-length"]);
    if ((Number.isFinite(declared) && declared > DRAIN_MAX_BYTES) || req.readableEnded) return answer(!req.readableEnded);
    let n = seen;
    req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > DRAIN_MAX_BYTES) answer(true);
    });
    req.on("end", () => answer(false));
    req.resume();
}

function storeFail(res: http.ServerResponse, err: HistoryStoreError): void {
    send(res, 503, fail(err.code, err.code === "storage_busy" ? "The store is busy; retry shortly." : "The history store cannot be read."));
}

/** Serve one history request (the caller has matched the route). */
export async function serveHistory(route: HistoryRoute, req: http.IncomingMessage, res: http.ServerResponse, deps: HistoryHttpDeps): Promise<void> {
    if (!historyTokenMatches(deps.token(), presentedToken(req))) return send(res, 401, fail("unauthorized", "Missing or invalid token."));
    const method = route === "health" ? "GET" : "POST";
    if (req.method !== method) return send(res, 405, fail("method_not_allowed", `Use ${method}.`), { allow: method });
    if (route === "health") {
        if (!deps.ready()) return send(res, 503, { ready: false, reason: "starting" });
        try {
            deps.source();
        } catch (err) {
            if (err instanceof HistoryStoreError) return send(res, 503, { ready: false, reason: err.code });
            return send(res, 500, fail("internal_error", "Internal error."));
        }
        return send(res, 200, { v: HISTORY_API_VERSION, ready: true, indexState: lastIndexState });
    }
    const body = await readBody(req);
    if (!body.ok) {
        if (body.reason === "aborted") return;
        return refuseTooLarge(req, res, body.seen);
    }
    let json: unknown;
    try {
        json = JSON.parse(body.text);
    } catch {
        return send(res, 400, fail("bad_request", "The body is not valid JSON."));
    }
    try {
        if (route === "search") {
            const p = parseSearchRequest(json);
            if (!p.ok) return send(res, p.fail.status, fail(p.fail.error, p.fail.message));
            if (!deps.ready()) return send(res, 503, fail("index_unavailable", "The proxy is still starting."));
            const out = await searchHistory(deps.source(), p.value);
            lastIndexState = out.indexState;
            return send(res, 200, out);
        }
        if (route === "aggregate") {
            const p = parseAggregateRequest(json);
            if (!p.ok) return send(res, p.fail.status, fail(p.fail.error, p.fail.message));
            if (!deps.ready()) return send(res, 503, fail("index_unavailable", "The proxy is still starting."));
            const out = await aggregateHistory(deps.source(), p.value);
            lastIndexState = out.indexState;
            return send(res, 200, out);
        }
        const p = parseExpandRequest(json);
        if (!p.ok) return send(res, p.fail.status, fail(p.fail.error, p.fail.message));
        if (!deps.ready()) return send(res, 503, fail("index_unavailable", "The proxy is still starting."));
        const out = expandHistory(deps.source(), p.value);
        if (!out.ok) return send(res, out.fail.status, fail(out.fail.error, out.fail.message));
        return send(res, 200, out.value);
    } catch (err) {
        if (err instanceof HistoryStoreError) return storeFail(res, err);
        return send(res, 500, fail("internal_error", "Internal error."));
    }
}
