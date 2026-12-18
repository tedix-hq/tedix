import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { beginFileLock } from "./local-file-lock";
import { readReceipt } from "./lane-receipt-io";
import { awaitsRetry, isSettlementOutcome } from "./lane-retry-state";
import { alive, type EndedReceiptTime } from "./lane-retention-runs";
import { UUID_RE } from "./work-identity";

// Retries can reuse a checkout from an earlier revision of the same Work.
export function tryRunFolderLock(dispatcher: string, itemId: string) {
	const lock = beginFileLock(join(dispatcher, "run-folder-locks", itemId));
	try {
		if (lock.ready()) return lock;
	} catch (error) {
		lock.release();
		throw error;
	}
	lock.release();
}

/**
 * A dead child or an old directory does not mean result validation finished.
 * With `evictRetry` (disk pressure), a checkout kept only for a retry counts
 * as settled: eviction saves its work in Git, and the retry restores it.
 */
export function runFolderSettled(
	runDir: string,
	evictRetry = false,
	endedTime?: EndedReceiptTime,
): boolean {
	return runRecordState(runDir, evictRetry, endedTime) === "settled";
}

/**
 * A run record still needs this run's files: it is unsettled, awaits
 * retry, or cannot be read. Archives and expired folders whose receipt was
 * already pruned have no record left to protect them.
 */
export function runRecordOpen(runDir: string): boolean {
	return runRecordState(runDir) === "open";
}

function runRecordState(
	runDir: string,
	evictRetry = false,
	endedTime?: EndedReceiptTime,
): "settled" | "open" | "none" {
	const name = basename(runDir);
	const dispatcher = dirname(dirname(runDir));
	const item = UUID_RE.test(name)
		? name
		: /^([a-f\d-]{36})-\d+$/i.exec(name)?.[1];
	if (!item) return "none";
	let settled = false;
	try {
		const files = readdirSync(dispatcher).filter(
			(file) =>
				file.startsWith(`${item}-`) &&
				/^\d+\.json$/.test(file.slice(item.length + 1)),
		);
		for (const file of files) {
			const path = join(dispatcher, file);
			const row = readReceipt(path);
			if (row.itemId !== undefined && row.itemId !== item) return "open";
			if (
				file !== `${name}.json` &&
				!(row.repo && resolve(dirname(row.repo)) === resolve(runDir))
			)
				continue;
			if (
				(!!row.pid && alive(row.pid)) ||
				row.admissionState === "unknown" ||
				(!evictRetry && awaitsRetry(row)) ||
				// A pending observation is telemetry; it never reads the checkout.
				(row.outcome !== "expired" && row.pendingCommitProof !== undefined) ||
				!(
					row.phase === "settled" ||
					row.phase === "failed" ||
					(row.phase === "deferred" && isSettlementOutcome(row.outcome)) ||
					endedTime?.(path, {
						...row,
						name: file.slice(0, -5),
						mtimeMs: statSync(path).mtimeMs,
					}) !== undefined
				)
			)
				return "open";
			settled = true;
		}
	} catch {
		return "open";
	}
	return settled ? "settled" : "none";
}
