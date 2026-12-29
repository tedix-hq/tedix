import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
	pathOutsideProtection,
	privacyProtected,
} from "../../supervise-privacy";
import type { T3TurnReceipt } from "../../t3";
import { T3Slow, T3Unavailable } from "./t3-connection-types";
import { connection, t3Cli, t3Endpoint, t3Rpc } from "./t3-endpoint";
import { id, projectionSchema, threadSchema } from "./t3-schemas";

/** Convert runner session keys to the bare id T3's APIs accept. */
export function normalizeT3ThreadId(sessionKey: string) {
	return sessionKey.startsWith("t3:")
		? sessionKey.slice("t3:".length)
		: sessionKey;
}

/** Status comes from the pushed shell; messages and run telemetry from one projection read. */
export async function projectT3Thread(threadId: string, messages: number) {
	const projection = projectionSchema.parse(
		await connection.request("orchestration.getThreadProjection", {
			threadId,
		}),
	);
	const shell = connection.thread(threadId);
	if (!shell) throw new T3Unavailable("T3 thread status is not available");
	return threadSchema.parse({
		thread: {
			threadId: shell.id,
			status: shell.status,
			latestRunId: shell.latestRunId,
			latestRunStatus: projection.runs?.find(
				(run) => run.id === shell.latestRunId,
			)?.status,
			activeRunId: shell.activeRunId,
			providerInstanceId: shell.providerInstanceId,
			model: shell.modelSelection.model,
			worktreePath: shell.worktreePath,
			pendingRequestCount:
				shell.pendingRuntimeRequest &&
				shell.pendingRuntimeRequest.blocking !== false
					? 1
					: 0,
			pendingBackgroundTasks: shell.pendingBackgroundTasks,
		},
		messages: messages > 0 ? projection.messages.slice(-messages) : [],
		...(projection.attempts ? { attempts: projection.attempts } : {}),
		...(projection.providerTurns
			? { providerTurns: projection.providerTurns }
			: {}),
		...(projection.turnItems ? { turnItems: projection.turnItems } : {}),
		error: shell.lastError ?? null,
	});
}

export function completedT3MachineThread(
	state: {
		archived: boolean;
		status: string;
		activeRunId: string | null;
		latestRunId: string | null;
		pendingRequestCount: number;
		pendingBackgroundTasks: readonly unknown[];
		pinned: boolean;
		parentThreadId: string | null;
		group?: unknown;
		snoozed: boolean;
		waitingForInput: boolean;
		blockedOnThreadWait: boolean;
	},
	messages: z.infer<typeof projectionSchema>["messages"],
	turns: readonly T3TurnReceipt[],
) {
	const prompts = messages.filter((message) => message.role === "user");
	return (
		!state.archived &&
		state.pinned === false &&
		!state.parentThreadId &&
		!state.group &&
		!state.snoozed &&
		state.status === "completed" &&
		!state.activeRunId &&
		!state.pendingRequestCount &&
		!state.waitingForInput &&
		!state.blockedOnThreadWait &&
		!state.pendingBackgroundTasks.length &&
		!!state.latestRunId &&
		prompts.length > 0 &&
		prompts.length === turns.length &&
		prompts.every((prompt, i) => {
			const turn = turns[i]!;
			return prompt.runId === turn.runId && prompt.text.endsWith(turn.marker);
		}) &&
		prompts.at(-1)?.runId === state.latestRunId &&
		messages.some(
			(message) =>
				message.role === "assistant" &&
				message.runId === state.latestRunId &&
				message.text.trim(),
		)
	);
}

/**
 * The main checkout of the repository a worktree belongs to, read from its
 * `.git` link. Git itself is not run: under load `git worktree list` missed
 * its deadline and the run folder was registered as a project instead.
 */
export function mainCheckout(worktree: string) {
	const root = realpathSync(worktree);
	const dotGit = join(root, ".git");
	if (statSync(dotGit).isDirectory()) return root;
	const link = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
	if (!link) throw new Error(`${root} is not a Git checkout`);
	const gitDir = resolve(root, link);
	let common = gitDir;
	try {
		common = resolve(
			gitDir,
			readFileSync(join(gitDir, "commondir"), "utf8").trim(),
		);
	} catch {
		// Only a linked worktree's Git directory names a common one.
	}
	// A bare repository or a separate Git directory has no checkout to register.
	if (basename(common) !== ".git")
		throw new Error(`No main checkout found for ${root}`);
	return realpathSync(dirname(common));
}

/**
 * Whether a T3 project's folder is this checkout. T3 lists every project on
 * the computer, and one in Documents must never be opened: macOS then asks a
 * question no one sees and the runner waits on it for good.
 */
export function sameFolder(
	path: string,
	root: string,
	home = homedir(),
	platform: NodeJS.Platform = process.platform,
	real: (path: string) => string = realpathSync,
) {
	if (path === root) return true;
	try {
		const reached = pathOutsideProtection(path, home, platform);
		if (privacyProtected(reached, home, platform)) return reached === root;
		return real(path) === root;
	} catch {
		return false;
	}
}

/**
 * A launch call that only ran past its wait gets one more try, on the shared
 * connection or with its bearer, before the run is skipped. `applied` says whether the first try
 * took effect after all, so a write is not sent twice.
 */
export async function retrySlowOnce<T>(
	run: () => Promise<T>,
	applied?: () => T | undefined,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof T3Slow)) throw error;
		const done = applied?.();
		if (done !== undefined) return done;
		console.error(
			`[t3] ${error.message}; retrying once on the shared connection`,
		);
		try {
			return await run();
		} catch (retry) {
			if (retry instanceof T3Slow)
				throw new T3Slow(retry.call, retry.waitedMs, 2);
			throw retry;
		}
	}
}

/** Every project and the folder it is rooted in. */
async function listT3Projects() {
	return z
		.object({
			snapshot: z.object({
				projects: z.array(z.object({ id, workspaceRoot: z.string() })),
			}),
		})
		.parse(
			await t3Rpc(
				await t3Endpoint(),
				"orchestration.subscribeShell",
				{ omitOlderSettled: true },
				"snapshot",
			),
		)
		.snapshot.projects.map(({ id, workspaceRoot }) => ({ id, workspaceRoot }));
}

/** The project rooted in this main checkout, added to T3 if it has none. */
export async function findT3Project(root: string) {
	const find = async () =>
		(await retrySlowOnce(() => listT3Projects())).find((row) =>
			sameFolder(row.workspaceRoot, root),
		)?.id;
	const found = await find();
	if (found) return found;
	let refusal = "";
	try {
		await t3Cli(["project", "add", root]);
	} catch (error) {
		if (error instanceof T3Unavailable) throw error;
		refusal = `: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`;
	}
	const added = await find();
	if (!added)
		throw new Error(`T3 Code did not add ${root} as a project${refusal}`);
	return added;
}
