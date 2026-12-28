import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import { hasSettledOutcome } from "./lane-retry-state";

export function receiptArchive(directory: string, itemId: string) {
	return join(directory, "receipt-archive", itemId);
}

/** A same-revision pickup must see the original receipt before it can admit work. */
export function activeReceiptPath(
	directory: string,
	id: string,
	version: number,
) {
	const name = id + "-" + version + ".json";
	const path = join(directory, name);
	if (!existsSync(path)) {
		const saved = join(receiptArchive(directory, id), name);
		if (existsSync(saved)) renameSync(saved, path);
	}
	return path;
}

/** Preserve the full receipt, including its session, outside periodic scans. */
export function archiveReceipt(
	directory: string,
	row: Receipt,
	superseded: boolean,
	now: number,
) {
	const { itemId, version } = row;
	if (
		!(
			hasSettledOutcome(row) ||
			(superseded && row.phase === "deferred" && row.outcome === "expired")
		) ||
		row.pendingCommitProof !== undefined ||
		row.pendingObservation !== undefined ||
		row.completionPending ||
		row.held ||
		row.pendingTurnEnd ||
		row.approvalWait ||
		row.sessionRecovery === "pending" ||
		row.liveCheckouts?.length ||
		row.unpushedCommits?.length ||
		row.waitingForLanding ||
		(row.laneResult?.outcome === "waiting_on_user" &&
			!row.waitResponseId &&
			row.waitReleasedAt === undefined) ||
		(row.pid && alive(row.pid)) ||
		(row.repo && existsSync(row.repo)) ||
		existsSync(join(directory, "runs", itemId + "-" + version)) ||
		existsSync(join(directory, "runs", itemId))
	)
		return;
	const name = itemId + "-" + version + ".json";
	const source = join(directory, name);
	// All revisions supply the runner's weekly quota and daily spend estimates.
	const cutoff = now - 7 * 86_400_000;
	if (
		statSync(source).mtimeMs >= cutoff ||
		(row.retentionSettledAt ?? 0) >= cutoff ||
		Date.parse(row.telemetry?.finishedAt ?? "") >= cutoff
	)
		return;
	const folder = receiptArchive(directory, itemId);
	const target = join(folder, name);
	if (existsSync(target)) return;
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	renameSync(source, target);
	return name;
}
