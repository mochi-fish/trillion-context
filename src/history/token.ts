/**
 * The history API's token file (mochi-fish/trillion-context#2):
 * `<stateDir>/history-token`, one line of 64 lowercase hex chars, a fresh
 * value at every proxy start. Written to a temp file in the same directory
 * and renamed over the old one, POSIX mode 0600. Removed at shutdown only if
 * it still holds this process's token (a newer instance may own it by then).
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HISTORY_TOKEN_FILE = "history-token";

export function writeHistoryTokenFile(dir: string): { token: string; file: string } {
    const token = randomBytes(32).toString("hex");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, HISTORY_TOKEN_FILE);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
        fs.writeFileSync(fd, `${token}\n`);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(tmp, file);
    } catch (err) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // the temp file is already gone
        }
        throw err;
    }
    if (process.platform !== "win32") {
        try {
            fs.chmodSync(file, 0o600);
        } catch {
            // best effort: the file was created 0600 already
        }
    }
    return { token, file };
}

/** Delete `file` only while it still holds `token`. Never throws. */
export function removeHistoryTokenFile(file: string, token: string): void {
    try {
        if (fs.readFileSync(file, "utf8").trim() === token) fs.unlinkSync(file);
    } catch {
        // gone already, or unreadable: leave it
    }
}

/** Constant-time comparison of a presented header value with the token. */
export function historyTokenMatches(expected: string | null, presented: unknown): boolean {
    if (expected === null || typeof presented !== "string") return false;
    const a = Buffer.from(presented, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
}
