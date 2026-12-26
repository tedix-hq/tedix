import {
	parseT3Model,
	type t3OptionsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { T3TurnReceipt } from "../../t3";
import { T3Unavailable } from "./t3-connection-types";
import {
	connection,
	isT3StatementFailure,
	t3Cli,
	t3Endpoint,
	t3Rpc,
} from "./t3-endpoint";
import { id, projectionSchema, runIdSchema, threadSchema } from "./t3-schemas";
import {
	completedT3MachineThread,
	findT3Project,
	mainCheckout,
	normalizeT3ThreadId,
	projectT3Thread,
	retrySlowOnce,
} from "./t3-thread-projection";

export {
	completedT3MachineThread,
	listT3Projects,
	mainCheckout,
	normalizeT3ThreadId,
} from "./t3-thread-projection";

/** How long a resume or recovery read waits out an unavailable T3. */
const resumeReadBudget = 2 * 60_000;
/** How long a read waits for the shared connection before using the T3 CLI. */
const firstSnapshotWait = 5_000;

type Options = z.infer<typeof t3OptionsSchema>;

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

/** Read over the shared connection; the T3 CLI is only the fallback. */
export async function showT3Thread(sessionKey: string, messages = 4) {
	const threadId = normalizeT3ThreadId(sessionKey);
	if (!connection.thread(threadId))
		await connection.waitLive(firstSnapshotWait);
	let projected: Awaited<ReturnType<typeof projectT3Thread>> | undefined;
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
			if (thread.threadId === threadId) {
				if (answered) return state;
				projected = state;
			}
		} catch {
			// Fall back to the CLI below.
		}
	}
	const state = await showT3ThreadCli(threadId, messages);
	if (!projected) return state;
	// The CLI reports no run telemetry, so the projection's counts are kept.
	const { attempts, providerTurns, turnItems } = projected;
	return { ...state, attempts, providerTurns, turnItems };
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
 * The T3 project of each runner checkout. Reading it takes a full shell
 * snapshot, which a busy T3 answers slowly, so each process reads it once;
 * removing the project forgets it.
 */
const checkoutProjects = new Map<string, string>();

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
	// The live subscription omits older threads. Read this family once
	// instead of listing the whole project for every archive candidate.
	const family = z
		.object({
			threads: z.array(z.object({ id: listedThreadId }).passthrough()),
		})
		.parse(
			await t3Rpc(endpoint, "orchestration.getThreadFamily", { threadId }),
		);
	const shell = listedThreadSchema
		.extend({
			projectId: id,
			latestRunId: runIdSchema.nullable(),
			group: z.unknown().nullish(),
			blockedOnThreadWait: z.boolean(),
			pendingBackgroundTasks: z.array(z.unknown()),
		})
		.safeParse(family.threads.find((row) => row.id === threadId)).data;
	if (
		!shell ||
		shell.projectId !== state.projectId ||
		shell.archivedAt !== null ||
		shell.activeRunId !== null ||
		shell.latestRunId !== state.latestRunId ||
		shell.status !== state.status ||
		(shell.pinnedAt === undefined && shell.pinned === undefined) ||
		!completedT3MachineThread(
			{
				...state,
				pinned: !!(shell.pinned || shell.pinnedAt),
				group: shell.group,
				waitingForInput: shell.pendingRuntimeRequest !== null,
				blockedOnThreadWait: shell.blockedOnThreadWait,
				pendingBackgroundTasks: shell.pendingBackgroundTasks,
			},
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
