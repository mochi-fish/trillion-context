/** trillion-context: notices raised before the logger is configured (legacy
 *  directory / legacy env-name fallbacks, co-installed upstream detection).
 *
 *  paths.ts and env-compat.ts run at module-evaluation time — long before any
 *  entry calls configureLogger() — and must not import the logger (logger
 *  imports paths). They queue a notice here; logger.ts drains the queue in
 *  front of the next log line, so every notice lands exactly once in whichever
 *  process logs first. `loud` notices are also written to stderr immediately:
 *  they describe a state the user has to look at (data split across two
 *  directories), not routine compatibility. */

interface StartupNotice {
    level: "info" | "warn";
    msg: string;
}

const pending: StartupNotice[] = [];
const seen = new Set<string>();

/** Queue a notice. Deduplicated per process by message text. */
export function pushStartupNotice(level: "info" | "warn", msg: string, loud = false): void {
    if (seen.has(msg)) return;
    seen.add(msg);
    pending.push({ level, msg });
    if (loud) {
        try {
            process.stderr.write(`[trillion] ${msg}\n`);
        } catch {
            // stderr gone — the queued copy still reaches the log file
        }
    }
}

/** Take (and clear) every queued notice. */
export function takeStartupNotices(): StartupNotice[] {
    return pending.splice(0, pending.length);
}

/** Every notice raised in this process so far (status surfaces; not cleared). */
export function startupNoticeHistory(): string[] {
    return [...seen];
}

/** Test seam. */
export function _resetStartupNoticesForTest(): void {
    pending.length = 0;
    seen.clear();
}
