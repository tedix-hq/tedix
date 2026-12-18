import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";
import type { Receipt } from "./lane-receipts";
import { tryRunFolderLock } from "./lane-run-guard";
import { readReceipt } from "./lane-receipt-io";

export function deliveredOneOffSession(row: Receipt) {
	return (
		!!row.session &&
		row.oneOffSession === row.session &&
		!row.inheritedProviderSession &&
		!!row.attemptId &&
		row.resultDeliveredFor === row.attemptId &&
		row.phase === "settled" &&
		row.admissionState === "admitted" &&
		!row.pendingTurnEnd &&
		!row.approvalWait &&
		!row.completionPending &&
		!row.sessionArchiveRequested &&
		Array.isArray(row.usageTurns) &&
		row.usageTurns.length > 0 &&
		row.usageTurns.every(({ marker }) => typeof marker === "string" && !!marker)
	);
}

export function claimSessionArchive(
	directory: string,
	row: Receipt,
	holdsWork: (itemId: string) => boolean,
) {
	const lock = tryRunFolderLock(directory, row.itemId);
	if (!lock) return false;
	try {
		const path = join(directory, `${row.itemId}-${row.version}.json`);
		const current = readReceipt(path);
		if (
			holdsWork(row.itemId) ||
			current.itemId !== row.itemId ||
			current.version !== row.version ||
			current.attemptId !== row.attemptId ||
			current.session !== row.session ||
			!deliveredOneOffSession(current)
		)
			return false;
		// Persist before sending: after an uncertain write, retrying could
		// silently archive a conversation the person already restored.
		current.sessionArchiveRequested = true;
		writeFileSync(`${path}.tmp`, JSON.stringify(current), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
		return true;
	} finally {
		lock.release();
	}
}
