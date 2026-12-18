import {
	parseT3Model,
	type t3OptionsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { T3TurnReceipt } from "../../t3";
import { T3Slow, T3Unavailable } from "./t3-connection";
import {
	connection,
	isT3StatementFailure,
	t3Cli,
	t3Endpoint,
	t3Rpc,
} from "./t3-endpoint";
import { id, projectionSchema, runIdSchema, threadSchema } from "./t3-schemas";

/** How long a resume or recovery read waits out an unavailable T3. */
const resumeReadBudget = 2 * 60_000;
/** How long a read waits for the shared connection before using the T3 CLI. */
const firstSnapshotWait = 5_000;

type Options = z.infer<typeof t3OptionsSchema>;

/** Convert runner session keys to the bare id T3's APIs accept. */
export function normalizeT3ThreadId(sessionKey: string) {
	return sessionKey.startsWith("t3:")
		? sessionKey.slice("t3:".length)
		: sessionKey;
}

function t3Selection(value: string | undefined, options?: Options) {
	const { provider, model } = parseT3Model(value);
	return {
		instanceId: provider,
		model,
		...(options && {
			options: Object.entries(options).map(([id, value]) => ({ id, value })),
		}),
	};
}

/** Status comes from the pushed shell; messages and run telemetry from one projection read. */
async function projectT3Thread(threadId: string, messages: number) {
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

/** Read over the shared connection; the T3 CLI is only the fallback. */
export async function showT3Thread(sessionKey: string, messages = 4) {
	const threadId = normalizeT3ThreadId(sessionKey);
	if (!connection.thread(threadId))
		await connection.waitLive(firstSnapshotWait);
	if (connection.thread(threadId)) {
		try {
			const state = await projectT3Thread(threadId, messages);
			const { thread } = state;
			// A finished run whose answer is outside the bounded window needs the full read.
			const answered =
				thread.status !== "completed" ||
				messages === 0 ||
				state.messages.some(
					(row) => row.role === "assistant" && row.runId === thread.latestRunId,
				);
			if (thread.threadId === threadId && answered) return state;
		} catch {
			// Fall back to the CLI below.
		}
	}
	return showT3ThreadCli(threadId, messages);
}

async function showT3ThreadCli(threadId: string, messages: number) {
	const threadArg = id.parse(threadId);
	let output: string;
	try {
		output = await t3Cli([
			"thread",
			"show",
			"--json",
			"--messages",
			String(messages),
			threadArg,
		]);
	} catch (error) {
		// A read is safe to repeat: only a missing CLI or thread is final.
		if (
			error instanceof T3Unavailable ||
			!(error instanceof Error) ||
			/T3 CLI is missing|no longer available|not found|does not exist/i.test(
				error.message,
			)
		)
			throw error;
		throw new T3Unavailable(error.message);
	}
	const state = threadSchema.parse(JSON.parse(output));
	if (state.thread.threadId !== threadId)
		throw new Error("T3 returned another thread");
	return state;
}

/**
 * Read a thread, waiting out a slow or unreachable T3 for a bounded time.
 * Only reads retry; a write could otherwise be applied twice.
 */
export async function readT3Thread(threadId: string, messages?: number) {
	const giveUpAt = Date.now() + resumeReadBudget;
	for (let wait = 2_000; ; wait = Math.min(wait * 2, 30_000)) {
		try {
			return await showT3Thread(threadId, messages);
		} catch (error) {
			if (!(error instanceof T3Unavailable) || Date.now() + wait > giveUpAt)
				throw error;
			await new Promise((done) => setTimeout(done, wait));
		}
	}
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

function sameFolder(path: string, root: string) {
	try {
		return realpathSync(path) === root;
	} catch {
		return false;
	}
}

/**
 * A launch call that only ran past its wait gets one more try, on the shared
 * connection or with its bearer, before the run is skipped. `applied` says whether the first try
 * took effect after all, so a write is not sent twice.
 */
async function retrySlowOnce<T>(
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

/**
 * The T3 project of each runner checkout. Reading it takes a full shell
 * snapshot, which a busy T3 answers slowly, so each process reads it once;
 * removing the project forgets it.
 */
const checkoutProjects = new Map<string, string>();

/** The project rooted in this main checkout, added to T3 if it has none. */
async function findT3Project(root: string) {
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

/** Allocate an idle thread. The CLI's thread start immediately prompts the model. */
export async function createT3LaneThread(
	worktree: string,
	model: string | undefined,
	options: Options | undefined,
	title: string,
	resume?: string,
	setupId?: string,
) {
	const endpoint = await t3Endpoint();
	const selected = t3Selection(model, options);
	const threadId = resume
		? normalizeT3ThreadId(resume)
		: (setupId ?? randomUUID());
	if (!resume) {
		// Lanes run in linked worktrees of one runner repository, so every run
		// shares the project of that repository's main checkout. A run folder is
		// never registered: it is removed after its run.
		const root = mainCheckout(worktree);
		const commandId = setupId ?? randomUUID();
		const launch = (projectId: string) =>
			retrySlowOnce(
				() =>
					t3Rpc(
						endpoint,
						"orchestration.launchThread",
						{
							commandId,
							threadId,
							projectId,
							title: title.slice(0, 80),
							modelSelection: selected,
							// Nobody answers an approval prompt in a runner thread; the
							// Attempt's admission is the permission boundary.
							runtimeMode: "full-access",
							interactionMode: "default",
							workspaceStrategy: {
								type: "existing_worktree",
								worktreePath: realpathSync(worktree),
							},
						},
						"write",
					),
				// The pushed shell shows a launch that was applied but answered late.
				() => connection.thread(threadId),
			);
		const remembered = checkoutProjects.get(root);
		const projectId = remembered ?? (await findT3Project(root));
		checkoutProjects.set(root, projectId);
		try {
			await launch(projectId);
		} catch (error) {
			if (!remembered || error instanceof T3Unavailable) throw error;
			// The remembered project may have been removed since: look it up once more.
			checkoutProjects.delete(root);
			const current = await findT3Project(root);
			checkoutProjects.set(root, current);
			if (current === remembered) throw error;
			await launch(current);
		}
	}
	const { thread } = await readT3Thread(threadId, 0);
	if (
		!thread.worktreePath ||
		realpathSync(thread.worktreePath) !== realpathSync(worktree) ||
		thread.providerInstanceId !== selected.instanceId ||
		thread.model !== selected.model ||
		(!resume && thread.latestRunId)
	)
		throw new Error(
			"T3 thread does not match the selected worktree, provider and model",
		);
	// A thread launched before runner threads ran with full access keeps its
	// old mode, and would stop on the first approval prompt.
	const mode = connection.thread(threadId)?.runtimeMode;
	if (resume && mode && mode !== "full-access")
		await t3Rpc(
			endpoint,
			"orchestration.dispatchCommand",
			{
				type: "thread.runtime-mode.set",
				commandId: randomUUID(),
				threadId,
				runtimeMode: "full-access",
			},
			"write",
		);
	return thread;
}

/**
 * Send a brief. T3 fails a statement now and then under load; one retry
 * follows, after checking by marker that the first send was not applied.
 */
export async function sendT3Turn(
	threadId: string,
	brief: string,
	marker: string,
) {
	const normalizedThreadId = normalizeT3ThreadId(threadId);
	const send = async () =>
		z
			.object({ runId: runIdSchema })
			.parse(
				JSON.parse(
					await t3Cli(
						["thread", "send", "--json", id.parse(normalizedThreadId), "-"],
						undefined,
						brief,
					),
				),
			).runId;
	try {
		return await send();
	} catch (error) {
		if (!isT3StatementFailure(error)) throw error;
		console.error(
			`[t3] retrying send to ${normalizedThreadId} after: ${(error as Error).message}`,
		);
		const sent = (await readT3Thread(normalizedThreadId, 12)).messages.filter(
			(row) => row.role === "user" && row.text.endsWith(marker),
		);
		if (sent.length > 1) throw error;
		if (sent[0]?.runId) return sent[0].runId;
		return await send();
	}
}

// Subagent thread ids percent-encode their parent command, like run ids.
const listedThreadId = runIdSchema;
const listedThreadSchema = z.object({
	id: listedThreadId,
	worktreePath: z.string().nullable(),
	status: z.string(),
	activeRunId: runIdSchema.nullable(),
	pendingRuntimeRequest: z.unknown().nullish(),
	archivedAt: z.string().nullish(),
	pinned: z.boolean().nullish(),
	pinnedAt: z.string().nullish(),
});

/** Archived threads are returned by a separate snapshot from the live shell. */
export async function listT3Threads(
	view?: "archived",
	strict = false,
): Promise<import("../../t3").T3ThreadRow[]> {
	const endpoint = await t3Endpoint();
	const rows = z.object({ threads: z.array(z.unknown()) });
	const threads =
		view === "archived"
			? rows.parse(
					await t3Rpc(endpoint, "orchestration.getArchivedShellSnapshot", {}),
				).threads
			: z
					.object({ snapshot: rows })
					.parse(
						await t3Rpc(
							endpoint,
							"orchestration.subscribeShell",
							{},
							"snapshot",
						),
					).snapshot.threads;
	return threads.flatMap((row) => {
		const parsed = listedThreadSchema.safeParse(row);
		if (!parsed.success && strict) throw parsed.error;
		if (
			!parsed.success ||
			Boolean(parsed.data.archivedAt) !== (view === "archived")
		)
			return [];
		const thread = parsed.data;
		return [
			{
				id: thread.id,
				worktreePath: thread.worktreePath,
				pinned: !!(thread.pinned || thread.pinnedAt),
				...(thread.archivedAt ? { archivedAt: thread.archivedAt } : {}),
				busy:
					thread.status === "running" ||
					thread.activeRunId !== null ||
					thread.pendingRuntimeRequest != null,
			},
		];
	});
}

/** Every project and the folder it is rooted in. */
export async function listT3Projects() {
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

/** Without `--force`, T3 refuses a project that still has threads. */
export async function removeT3Project(projectId: string) {
	for (const [root, remembered] of checkoutProjects)
		if (remembered === projectId) checkoutProjects.delete(root);
	await t3Cli(["project", "remove", id.parse(projectId)]);
}

/**
 * Archive keeps the thread and its transcript (T3 only sets `archivedAt`), so
 * a Work Item's link still opens it.
 */
export async function archiveT3Thread(
	threadId: string,
	turns: readonly T3TurnReceipt[],
	claim: () => boolean,
) {
	const endpoint = await t3Endpoint();
	const projection = projectionSchema.parse(
		await t3Rpc(endpoint, "orchestration.getThreadProjection", { threadId }),
	);
	const state = z
		.object({
			thread: z.object({
				archived: z.boolean(),
				status: z.string(),
				activeRunId: runIdSchema.nullable(),
				latestRunId: runIdSchema.nullable(),
				pendingRequestCount: z.number(),
				parentThreadId: z.string().nullable(),
				projectId: id,
				snoozed: z.boolean(),
			}),
		})
		.parse(
			JSON.parse(
				await t3Cli([
					"thread",
					"show",
					"--json",
					"--messages",
					"0",
					id.parse(threadId),
				]),
			),
		).thread;
	// The project list exposes pins, groups and background tasks that show omits.
	const listedThreads = z
		.array(z.object({ threadId: listedThreadId }).passthrough())
		.parse(
			JSON.parse(
				await t3Cli(["thread", "list", "--json", "--project", state.projectId]),
			),
		);
	const listed = z
		.object({
			status: z.string(),
			latestRunId: runIdSchema.nullable(),
			pinned: z.boolean(),
			group: z.unknown().nullish(),
			waitingForInput: z.boolean(),
			blockedOnThreadWait: z.boolean(),
			pendingBackgroundTasks: z.array(z.unknown()),
		})
		.safeParse(listedThreads.find((row) => row.threadId === threadId));
	if (
		!listed.success ||
		listed.data.latestRunId !== state.latestRunId ||
		listed.data.status !== state.status ||
		!completedT3MachineThread(
			{ ...state, ...listed.data },
			projection.messages,
			turns,
		) ||
		!claim()
	)
		return false;
	try {
		await t3Rpc(
			endpoint,
			"orchestration.dispatchCommand",
			{
				type: "thread.archive",
				commandId: randomUUID(),
				threadId: listedThreadId.parse(normalizeT3ThreadId(threadId)),
			},
			"write",
		);
	} catch (error) {
		if (error instanceof Error && /is already archived/.test(error.message))
			return false;
		throw error;
	}
	return true;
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
 * Delete removes the thread's stored transcript, which archiving keeps. T3
 * reuses the freed pages, so its store stops growing. A thread that is
 * already gone counts as done.
 */
export async function deleteT3Thread(threadId: string) {
	try {
		await t3Rpc(
			await t3Endpoint(),
			"orchestration.dispatchCommand",
			{
				type: "thread.delete",
				commandId: randomUUID(),
				threadId: listedThreadId.parse(normalizeT3ThreadId(threadId)),
			},
			"write",
		);
	} catch (error) {
		if (
			error instanceof Error &&
			/not found|does not exist|is deleted/i.test(error.message)
		)
			return;
		throw error;
	}
}

export async function interruptT3Turn(threadId: string, runId: string) {
	const normalizedThreadId = normalizeT3ThreadId(threadId);
	const endpoint = await t3Endpoint();
	await t3Rpc(
		endpoint,
		"orchestration.dispatchCommand",
		{
			type: "run.interrupt",
			commandId: randomUUID(),
			threadId: normalizedThreadId,
			runId,
			holdQueue: true,
		},
		"write",
	);
}
