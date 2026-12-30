import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { beginFileLock } from "./local-file-lock";
import { readReceipt } from "./lane-receipt-io";
import type { Receipt } from "./lane-receipts";
import { awaitsRetry, isSettlementOutcome } from "./lane-retry-state";
import { alive, type EndedReceiptTime } from "./lane-retention-runs";
import { UUID_RE } from "./work-identity";

const UNCONFIRMED_CHECKOUT_MS = 60 * 60_000;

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
	const state = runRecordState(runDir);
	return state === "open" || state === "unconfirmed";
}

/** Releases only the checkout; the receipt and evidence may still be needed. */
export function checkoutSettlementTimedOut(checkout: string): boolean {
	const runDir = dirname(checkout);
	if (!runItemId(runDir)) return false;
	const cutoff = Date.now() - UNCONFIRMED_CHECKOUT_MS;
	try {
		const stat = lstatSync(checkout);
		if (!stat.isDirectory() || stat.mtimeMs > cutoff) return false;
		const state = runRecordState(runDir, true, undefined, cutoff);
		return state === "unconfirmed" || state === "none";
	} catch {
		return false;
	}
}

function runItemId(runDir: string) {
	const name = basename(runDir);
	const item = name.replace(/-\d+$/, "");
	if (UUID_RE.test(name)) return name;
	if (item !== name && UUID_RE.test(item)) return item;
}

function receiptCheckouts(row: Receipt) {
	return [
		row.repo,
		...(row.liveCheckouts ?? []).flatMap(({ repo, retryRepo }) => [
			repo,
			retryRepo,
		]),
	];
}

function* runFolderReceipts(runDir: string) {
	const name = basename(runDir);
	const dispatcher = dirname(dirname(runDir));
	const item = runItemId(runDir);
	if (!item) return;
	for (const file of readdirSync(dispatcher)) {
		if (
			!file.startsWith(`${item}-`) ||
			!/^\d+\.json$/.test(file.slice(item.length + 1))
		)
			continue;
		const path = join(dispatcher, file);
		const row = readReceipt(path);
		if (row.itemId !== undefined && row.itemId !== item)
			throw new Error("Run receipt has a different Work Item ID");
		if (
			file === `${name}.json` ||
			receiptCheckouts(row).some(
				(repo) => repo && resolve(dirname(repo)) === resolve(runDir),
			)
		)
			yield { path, row };
	}
}

/** A retry receipt names its replacement. Settlement can still need that
 * checkout, but no receipt or retained turn should need an older sibling.
 * The caller holds the run folder lock against concurrent preparation.
 */
export function checkoutSuperseded(checkout: string): boolean {
	const run = dirname(checkout);
	const target = resolve(checkout);
	try {
		let replacement = false;
		for (const { path, row } of runFolderReceipts(run)) {
			if (
				(row.pid && alive(row.pid)) ||
				row.admissionState === "unknown" ||
				!["deferred", "settling", "settled", "failed"].includes(row.phase) ||
				receiptCheckouts(row).some((repo) => repo && resolve(repo) === target)
			)
				return false;
			if (basename(path) === `${basename(run)}.json` && row.repo)
				replacement = true;
		}
		return replacement;
	} catch {
		return false;
	}
}

/** Only a single, never-launched preparation may release its older siblings. */
export function deferredPreparation(runDir: string) {
	try {
		const records = [...runFolderReceipts(runDir)];
		const row = records[0]?.row;
		if (
			records.length === 1 &&
			row?.phase === "deferred" &&
			row.admissionState === "not_sent" &&
			!row.attemptId &&
			!row.retainedAttemptId &&
			!row.t3Turn &&
			!row.pid &&
			row.repo &&
			dirname(row.repo) === runDir &&
			row.sourceRepo
		)
			return { repo: row.repo, source: row.sourceRepo };
	} catch {
		// An unreadable receipt cannot establish ownership.
	}
}

/** Recheck all receipts pointing here under the run folder lock. */
export function runFolderDeferred(
	runDir: string,
	sessionBusy: (receipt: { session?: string }) => boolean,
): boolean {
	let deferred = false;
	try {
		for (const { row } of runFolderReceipts(runDir)) {
			if (
				(row.pid && alive(row.pid)) ||
				!!row.liveCheckouts?.length ||
				sessionBusy(row) ||
				row.admissionState === "unknown" ||
				row.sessionRecovery === "pending" ||
				row.pendingTurnEnd !== undefined ||
				row.pendingCommitProof !== undefined
			)
				return false;
			if (row.phase === "deferred") deferred = true;
			else if (row.phase !== "settled" && row.phase !== "failed") return false;
		}
	} catch {
		return false;
	}
	return deferred;
}

function runRecordState(
	runDir: string,
	evictRetry = false,
	endedTime?: EndedReceiptTime,
	unconfirmedBefore?: number,
): "settled" | "unconfirmed" | "open" | "none" {
	let settled = false;
	let unconfirmed = false;
	try {
		for (const { path, row } of runFolderReceipts(runDir)) {
			if (
				(!!row.pid && alive(row.pid)) ||
				!!row.liveCheckouts?.length ||
				row.admissionState === "unknown" ||
				(!evictRetry && awaitsRetry(row)) ||
				// A pending observation is telemetry; it never reads the checkout.
				(row.outcome !== "expired" && row.pendingCommitProof !== undefined)
			)
				return "open";
			if (
				row.phase === "settled" ||
				row.phase === "failed" ||
				(row.phase === "deferred" && isSettlementOutcome(row.outcome)) ||
				endedTime?.(path, {
					...row,
					name: basename(path, ".json"),
					mtimeMs: statSync(path).mtimeMs,
				}) !== undefined
			) {
				settled = true;
			} else if (
				unconfirmedBefore !== undefined &&
				(row.phase === "deferred" ||
					(row.phase === "settling" && isSettlementOutcome(row.outcome))) &&
				row.sessionRecovery !== "pending" &&
				row.pendingTurnEnd === undefined &&
				(row.startedAt ?? 0) <= unconfirmedBefore
			) {
				unconfirmed = true;
			} else {
				return "open";
			}
		}
	} catch {
		return "open";
	}
	return unconfirmed ? "unconfirmed" : settled ? "settled" : "none";
}
