import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { beginFileLock } from "./local-file-lock";
import { isSettlementOutcome, readReceipt } from "./lane-receipts";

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

/** A dead child or an old directory does not mean result validation finished. */
export function runFolderSettled(runDir: string): boolean {
	const name = basename(runDir);
	const dispatcher = dirname(dirname(runDir));
	const item = /^([a-f\d-]{36})-\d+$/i.exec(name)?.[1];
	if (!item) return false;
	let settled = false;
	try {
		for (const file of readdirSync(dispatcher)) {
			if (
				!file.startsWith(`${item}-`) ||
				!/^\d+\.json$/.test(file.slice(item.length + 1))
			)
				continue;
			const row = readReceipt(join(dispatcher, file));
			if (row.itemId !== undefined && row.itemId !== item) return false;
			if (
				file !== `${name}.json` &&
				!(row.repo && resolve(dirname(row.repo)) === resolve(runDir))
			)
				continue;
			if (
				row.admissionState === "unknown" ||
				(row.outcome !== "expired" &&
					(row.pendingCommitProof !== undefined || row.pendingObservation)) ||
				!(
					row.phase === "settled" ||
					row.phase === "failed" ||
					(row.phase === "deferred" && isSettlementOutcome(row.outcome))
				)
			)
				return false;
			settled = true;
		}
	} catch {
		return false;
	}
	return settled;
}
