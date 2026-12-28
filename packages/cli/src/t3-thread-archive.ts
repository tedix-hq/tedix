import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { AgentUnavailable } from "./agent-unavailable";
import type { Receipt } from "./lane-receipts";
import { deliveredOneOffSession } from "./lane-session-archive";
import type { T3ThreadRow } from "./t3";

/** Archives per sweep; the T3 host's store fails statements under heavy write load. */
export const T3_ARCHIVE_BATCH = 200;
/** How long a refused thread waits before a later sweep asks the host again. */
export const T3_ARCHIVE_RETRY_MS = 10 * 60_000;
/** When the host refused each thread of a `refused` set. */
const refusalTimes = new WeakMap<Set<string>, Map<string, number>>();

function realPath(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Whether a path is in one of this runner's run folders that no run uses any more. */
function endedRunFolder(context: {
	directory: string;
	holdsWork: (itemId: string) => boolean;
}) {
	const runs = join(realPath(context.directory), "runs") + sep;
	return (path: string) => {
		if (!path.startsWith(runs)) return false;
		const folder = path.slice(runs.length).split(sep)[0] ?? "";
		// Run folders are `<work id>-<version>`; a Work id is a UUID.
		return folder.length >= 36 && !context.holdsWork(folder.slice(0, 36));
	};
}

/**
 * Archive ended runs' threads, at most one batch. An unavailable T3 host stops the
 * batch for a later sweep; a thread T3 refuses (one with running delegated
 * tasks) is added to `refused` and skipped for `T3_ARCHIVE_RETRY_MS`.
 */
export async function archiveEndedT3Threads(
	store: {
		list(): Promise<T3ThreadRow[]>;
		archive(
			threadId: string,
			turns: NonNullable<Receipt["usageTurns"]>,
			claim: () => boolean,
		): Promise<boolean>;
	},
	context: {
		directory: string;
		receipts: readonly Receipt[];
		holdsWork(itemId: string): boolean;
		refused: Set<string>;
		claim(row: Receipt): boolean;
	},
	batch = T3_ARCHIVE_BATCH,
) {
	const sessions = new Map<string, Receipt | null>();
	for (const row of context.receipts) {
		if (!row.session?.startsWith("t3:")) continue;
		const id = row.session.slice("t3:".length);
		sessions.set(id, sessions.has(id) ? null : row);
	}
	const refusedAt =
		refusalTimes.get(context.refused) ?? new Map<string, number>();
	refusalTimes.set(context.refused, refusedAt);
	for (const [id, at] of refusedAt)
		if (Date.now() - at >= T3_ARCHIVE_RETRY_MS) context.refused.delete(id);
	const ended = endedRunFolder(context);
	const due = (await store.list()).flatMap((thread) => {
		const row = sessions.get(thread.id);
		if (
			!row?.repo ||
			!deliveredOneOffSession(row) ||
			thread.busy ||
			thread.pinned ||
			!thread.worktreePath ||
			!ended(thread.worktreePath) ||
			realPath(resolve(row.repo)) !== realPath(resolve(thread.worktreePath)) ||
			context.holdsWork(row.itemId) ||
			context.refused.has(thread.id)
		)
			return [];
		return [{ thread, row }];
	});
	let archived = 0;
	let tried = 0;
	for (const { thread, row } of due.slice(0, batch)) {
		try {
			if (
				await store.archive(thread.id, row.usageTurns!, () =>
					context.claim(row),
				)
			)
				archived++;
		} catch (error) {
			if (error instanceof AgentUnavailable) throw error;
			refusedAt.set(thread.id, Date.now());
			context.refused.add(thread.id);
		}
		tried++;
	}
	return { archived, remaining: due.length - tried };
}
