import {
	parseT3Model,
	type t3OptionsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { z } from "zod";
import { laneChildEnv } from "../../lane-child-env";
import { laneCommand } from "../../lane-command";
import { T3Unavailable } from "./t3-connection";
import {
	connection,
	isT3StatementFailure,
	requestTimeout,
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
		const readProjects = async () => {
			const shell = await t3Rpc(
				endpoint,
				"orchestration.subscribeShell",
				{},
				"snapshot",
			);
			return z
				.object({
					snapshot: z.object({
						projects: z.array(
							z.object({
								id,
								workspaceRoot: z.string(),
							}),
						),
					}),
				})
				.parse(shell).snapshot.projects;
		};
		const git = await laneCommand(
			"git",
			["worktree", "list", "--porcelain", "-z"],
			{
				cwd: worktree,
				env: laneChildEnv(),
				timeout: requestTimeout,
			},
		);
		const checkoutList = git.stdout
			.split("\0")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice("worktree ".length))
			.filter(existsSync)
			.map((path) => realpathSync(path));
		const checkouts = new Set(checkoutList);
		const findProject = (projects: Awaited<ReturnType<typeof readProjects>>) =>
			projects.find(
				(row) =>
					existsSync(row.workspaceRoot) &&
					checkouts.has(realpathSync(row.workspaceRoot)),
			);
		let project = findProject(await readProjects());
		if (!project) {
			const primaryRoot = checkoutList[0] ?? realpathSync(worktree);
			await t3Cli(["project", "add", primaryRoot]).catch(() => undefined);
			project = findProject(await readProjects());
		}
		if (!project)
			throw new Error("Add this repository as a project in T3 Code");
		await t3Rpc(
			endpoint,
			"orchestration.launchThread",
			{
				commandId: setupId ?? randomUUID(),
				threadId,
				projectId: project.id,
				title: title.slice(0, 80),
				modelSelection: selected,
				// Nobody answers an approval prompt in a runner thread; the Attempt's
				// admission is the permission boundary.
				runtimeMode: "full-access",
				interactionMode: "default",
				workspaceStrategy: {
					type: "existing_worktree",
					worktreePath: realpathSync(worktree),
				},
			},
			"write",
		);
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
});

/**
 * Every unarchived thread, including the older settled ones the shared
 * connection's shell leaves out. A row T3 changed shape for is skipped.
 */
export async function listT3Threads() {
	const shell = z
		.object({ snapshot: z.object({ threads: z.array(z.unknown()) }) })
		.parse(
			await t3Rpc(
				await t3Endpoint(),
				"orchestration.subscribeShell",
				{},
				"snapshot",
			),
		);
	return shell.snapshot.threads.flatMap((row) => {
		const parsed = listedThreadSchema.safeParse(row);
		if (!parsed.success || parsed.data.archivedAt) return [];
		const thread = parsed.data;
		return [
			{
				id: thread.id,
				worktreePath: thread.worktreePath,
				busy:
					thread.status === "running" ||
					thread.activeRunId !== null ||
					thread.pendingRuntimeRequest != null,
			},
		];
	});
}

/**
 * Archive keeps the thread and its transcript (T3 only sets `archivedAt`), so
 * a Work Item's link still opens it. An already archived thread counts as done.
 */
export async function archiveT3Thread(threadId: string) {
	try {
		await t3Rpc(
			await t3Endpoint(),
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
