import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { AgentUnavailable } from "./agent-unavailable";
import { isSettlementOutcome, type Receipt } from "./lane-receipts";
import type { T3ProjectRow, T3ThreadRow } from "./t3";

/** Archives per sweep; the T3 host's store fails statements under heavy write load. */
export const T3_ARCHIVE_BATCH = 200;

function realPath(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * The Attempt behind this receipt has ended, so its thread is never sent to
 * again: the T3 host starts a fresh thread per Attempt and only a live Attempt adopts
 * its old one. A receipt without an Attempt keeps an unstarted thread for its
 * retry.
 */
function finished(receipt: Receipt) {
	return (
		!!receipt.attemptId &&
		receipt.admissionState !== "unknown" &&
		["settled", "deferred", "failed"].includes(receipt.phase) &&
		isSettlementOutcome(receipt.outcome)
	);
}

/**
 * Which of the T3 host's unarchived threads belong to runs that have ended.
 *
 * A thread in this runner's `runs/` is archived once no live or preparing
 * run holds its Work and every receipt naming it has ended. Threads from an
 * earlier Attempt of the same Work are no longer on any receipt. A thread in
 * another dispatcher's `runs/` is left to that dispatcher unless its checkout
 * is gone, after which no run can use it.
 */
export function archivableT3Threads(
	threads: readonly T3ThreadRow[],
	context: {
		directory: string;
		receipts: readonly Receipt[];
		holdsWork: (itemId: string) => boolean;
		exists?: (path: string) => boolean;
	},
) {
	const ended = endedRunFolder(context);
	const sessions = new Map<string, Receipt[]>();
	for (const receipt of context.receipts) {
		if (!receipt.session?.startsWith("t3:")) continue;
		const id = receipt.session.slice("t3:".length);
		sessions.set(id, [...(sessions.get(id) ?? []), receipt]);
	}
	return threads.filter((thread) => {
		if (thread.busy || !thread.worktreePath) return false;
		const run = ended(thread.worktreePath);
		return run === "own"
			? (sessions.get(thread.id) ?? []).every(finished)
			: run === "elsewhere";
	});
}

/**
 * Whether a path is in a run folder that no run uses any more: `own` for one
 * of this runner's run folders whose Work no live or preparing run holds,
 * `elsewhere` for another dispatcher's run folder whose checkout is gone.
 */
function endedRunFolder(context: {
	directory: string;
	holdsWork: (itemId: string) => boolean;
	exists?: (path: string) => boolean;
}) {
	const exists = context.exists ?? existsSync;
	const directory = realPath(context.directory);
	const runs = join(directory, "runs") + sep;
	const dispatchers =
		basename(dirname(directory)) === "dispatchers"
			? dirname(directory) + sep
			: undefined;
	return (path: string): "own" | "elsewhere" | undefined => {
		if (path.startsWith(runs)) {
			const folder = path.slice(runs.length).split(sep)[0] ?? "";
			// Run folders are `<work id>-<version>`; a Work id is a UUID.
			return folder.length < 36 || context.holdsWork(folder.slice(0, 36))
				? undefined
				: "own";
		}
		if (!dispatchers || !path.startsWith(dispatchers)) return undefined;
		const [, folder] = path.slice(dispatchers.length).split(sep);
		return folder === "runs" && !exists(path) ? "elsewhere" : undefined;
	};
}

/**
 * Archive ended runs' threads, at most one batch. An unavailable T3 host stops the
 * batch for a later sweep; a thread T3 refuses (one with running delegated
 * tasks) is added to `refused` and skipped until the runner restarts.
 */
export async function archiveEndedT3Threads(
	store: {
		list(): Promise<T3ThreadRow[]>;
		archive(threadId: string): Promise<void>;
	},
	context: Parameters<typeof archivableT3Threads>[1] & {
		refused: Set<string>;
	},
	batch = T3_ARCHIVE_BATCH,
) {
	const due = archivableT3Threads(await store.list(), context).filter(
		(thread) => !context.refused.has(thread.id),
	);
	let archived = 0;
	let tried = 0;
	for (const thread of due.slice(0, batch)) {
		try {
			await store.archive(thread.id);
			archived++;
		} catch (error) {
			if (error instanceof AgentUnavailable) throw error;
			context.refused.add(thread.id);
		}
		tried++;
	}
	return { archived, remaining: due.length - tried };
}

/**
 * Remove the T3 host's projects rooted in ended run folders. Runs share the
 * project of the runner repository's main checkout; an older runner registered
 * each run folder as its own project, which outlived the folder. Removing a
 * project keeps the folder, and the T3 host refuses one that still has
 * threads: that project is added to `refused` and kept.
 */
export async function removeRunT3Projects(
	store: {
		listProjects(): Promise<T3ProjectRow[]>;
		removeProject(projectId: string): Promise<void>;
	},
	context: Parameters<typeof endedRunFolder>[0] & { refused: Set<string> },
	batch = T3_ARCHIVE_BATCH,
) {
	const ended = endedRunFolder(context);
	const due = (await store.listProjects()).filter(
		(project) =>
			!context.refused.has(project.id) && ended(project.workspaceRoot),
	);
	let removed = 0;
	for (const project of due.slice(0, batch)) {
		try {
			await store.removeProject(project.id);
			removed++;
		} catch (error) {
			if (error instanceof AgentUnavailable) throw error;
			context.refused.add(project.id);
		}
	}
	return { removed, remaining: Math.max(0, due.length - batch) };
}
