import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { agentProcess } from "./agent-process";
import { AgentUnavailable } from "./agent-unavailable";
import type { Receipt } from "./lane-receipts";
import { isSettlementOutcome } from "./lane-retry-state";
import { gitOutput } from "./lane-git";
import type { T3ProjectRow, T3ThreadRow } from "./t3";

/** Archives per sweep; the T3 host's store fails statements under heavy write load. */
export const T3_ARCHIVE_BATCH = 200;

/** Deletes per sweep; each one rewrites the T3 host's store, which fails statements under write load. */
const T3_DELETE_BATCH = 25;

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
 * Which of the T3 host's threads belong to runs that have ended.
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
export function endedRunFolder(context: {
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

/** How long an archived runner thread keeps its transcript before it is deleted. */
export const T3_TRANSCRIPT_KEPT_MS = 3 * 24 * 60 * 60_000;

/**
 * Delete ended runs' threads once they have been archived for `keptMs`.
 * Archiving hides a thread but keeps its transcript, so the T3 host's store grows
 * with every run until the oldest transcripts go. Only threads that
 * `archivableT3Threads` would archive are deleted, so a person's own thread
 * is never touched. A thread T3 refuses is added to `refused`.
 */
export async function deleteAgedT3Threads(
	store: {
		list(view: "archived"): Promise<T3ThreadRow[]>;
		delete(threadId: string): Promise<void>;
	},
	context: Parameters<typeof archivableT3Threads>[1] & {
		refused: Set<string>;
	},
	options: { keptMs?: number; now?: number; batch?: number } = {},
) {
	const cutoff =
		(options.now ?? Date.now()) - (options.keptMs ?? T3_TRANSCRIPT_KEPT_MS);
	const aged = (await store.list("archived")).filter((thread) => {
		const at = Date.parse(thread.archivedAt ?? "");
		return Number.isFinite(at) && at < cutoff;
	});
	const due = archivableT3Threads(aged, context).filter(
		(thread) => !context.refused.has(thread.id),
	);
	const batch = options.batch ?? T3_DELETE_BATCH;
	let deleted = 0;
	for (const thread of due.slice(0, batch)) {
		try {
			await store.delete(thread.id);
			deleted++;
		} catch (error) {
			if (error instanceof AgentUnavailable) throw error;
			context.refused.add(thread.id);
		}
	}
	return { deleted, remaining: Math.max(0, due.length - batch) };
}

/** Remove the root-run checkpoint refs once the T3 host confirms their threads are archived. */
export async function pruneArchivedT3Checkpoints(
	sourceRepo: string,
	store: { list(view: "archived"): Promise<T3ThreadRow[]> },
	context: Parameters<typeof archivableT3Threads>[1],
) {
	const namespace = "refs/t3/orchestration-v2/checkpoints/";
	const refs = await gitOutput(sourceRepo, [
		"for-each-ref",
		"--format=%(refname) %(objectname)",
		namespace,
	]);
	if (!refs) return 0;

	const eligible = new Set(
		archivableT3Threads(await store.list("archived"), context).map(({ id }) => {
			// The T3 host hashes the URI-encoded root scope ID and base64url-encodes
			// the first 32 hex characters, rather than encoding the thread ID.
			const scope = `checkpoint-scope:thread:${encodeURIComponent(id)}:name:root`;
			const hash = createHash("sha256")
				.update(scope)
				.digest("hex")
				.slice(0, 32);
			return Buffer.from(hash).toString("base64url");
		}),
	);
	const deletes: string[] = [];
	for (const row of refs.split("\n")) {
		const [ref, object] = row.split(" ");
		if (!ref || !object) continue;
		const end = ref.indexOf("/", namespace.length);
		if (end !== -1 && eligible.has(ref.slice(namespace.length, end)))
			deletes.push(`delete ${ref} ${object}\n`);
	}
	if (!deletes.length) return 0;
	const result = await agentProcess(
		"git",
		["-C", sourceRepo, "update-ref", "--no-deref", "--stdin"],
		{ input: deletes.join(""), timeoutMs: 30_000 },
	);
	if (result.error || result.status !== 0)
		throw new Error(
			`Could not prune the checkpoint refs of T3 threads: ${result.stderr.trim() || result.error?.message || result.signal}`,
		);
	return deletes.length;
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
