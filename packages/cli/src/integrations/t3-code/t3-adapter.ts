import {
	t3OptionsSchema,
	parseT3Model,
} from "@tedix/api-contract/schemas/runner-policy";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { quotaSnapshot } from "../../native-plan-limits";
import { withPreviousUsage, type BudgetSnapshot } from "../../lane-usage-pace";
import { laneChildEnv } from "../../lane-child-env";
import { agentProcess } from "../../agent-process";
import { AgentEvents } from "../../agent-runtime";
import { agentFailure } from "../../agent-failure";
import type {
	AgentSession,
	AgentTurnTelemetry,
	AgentSessionSnapshot,
	AgentOpenSession,
} from "../../agent-adapter";
import { laneCommand } from "../../lane-command";
import { T3Connection, T3Unavailable } from "./t3-connection";
import { type T3Adapter, type T3TurnReceipt } from "../../t3";
import {
	removeT3,
	setupT3,
	t3SettingsFile,
	t3Status,
	T3_PRODUCT_NAME,
} from "./host-setup";

const minimumT3Version = "0.1.13";
const minimumT3VersionParts = [0, 1, 13] as const;

export function isCompatibleT3Version(raw: string): boolean {
	const match = raw
		.trim()
		.match(/^(?:t3\s+v)?(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?$/);
	if (!match) return false;
	const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
	for (let index = 0; index < 3; index++) {
		if (parts[index]! > minimumT3VersionParts[index]!) return true;
		if (parts[index]! < minimumT3VersionParts[index]!) return false;
	}
	return true;
}
const requestTimeout = 15_000;
const readInterval = 5_000;
const maxReadBackoff = 60_000;
/** How long T3 may stay silent before a watched run counts as lost. */
const t3SilenceLimit = 10 * 60_000;
/** How long a resume or recovery read waits out an unavailable T3. */
const resumeReadBudget = 2 * 60_000;
/** While the pushed status is unchanged, still read the full thread this often. */
const fullReadInterval = 60_000;
/** How long a sent run may take to show up as the thread's latest run. */
const runRecordGrace = 60_000;
/** Messages read to find a run's answer once later runs follow it. */
const laterRunMessages = 40;
/** One bearer per runner process; T3 closes the socket when it expires. */
const sessionTtl = "12h";
/** How long a read waits for the shared connection before using the T3 CLI. */
const firstSnapshotWait = 5_000;
const activeStatuses = new Set(["preparing", "queued", "starting", "running"]);
const providerId = z
	.string()
	.regex(/^[\w.-]+$/)
	.max(80);
const id = z
	.string()
	.regex(/^[\w:-]+$/)
	.max(200);
const runIdSchema = z
	.string()
	.regex(/^(?:[\w:-]|%[\da-fA-F]{2})+$/)
	.max(200);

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

export function t3Command(env = process.env) {
	const home = homedir();
	const t3Bin = join(env.T3CODE_HOME || join(home, ".t3"), "bin", "t3");
	const local = join(home, ".local", "bin", "t3");
	return (
		env.T3CODE_CLI_PATH ||
		(existsSync(t3Bin) ? t3Bin : existsSync(local) ? local : "t3")
	);
}

async function t3Cli(args: string[], cwd?: string, input?: string) {
	const result = await agentProcess(t3Command(), args, {
		cwd,
		env: laneChildEnv(),
		timeoutMs: requestTimeout,
		input,
	});
	if (result.error?.code === "ENOENT")
		throw Object.assign(new Error("T3 CLI is missing"), { code: "ENOENT" });
	if (result.error?.code === "ETIMEDOUT" || result.signal)
		throw new T3Unavailable(
			`T3 ${args.slice(0, 2).join(" ")} did not answer within ${requestTimeout / 1000} s`,
		);
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const lines = result.stderr.split("\n");
		// Under load T3's SQLite database is busy; its log lines may carry the only reason.
		const busy = lines.find((line) => transientT3Failure.test(line));
		if (busy) throw new T3Unavailable(busy.trim().slice(0, 350));
		throw new Error(
			lines
				.find((line) => !line.startsWith("[") && line.trim())
				?.slice(0, 350) ?? `T3 ${args.slice(0, 2).join(" ")} failed`,
		);
	}
	return result.stdout.trim();
}

const transientT3Failure =
	/database (?:is )?(?:locked|busy)|SQLITE_BUSY|ECONNREFUSED|ECONNRESET|timed? ?out/i;

async function resolveT3Endpoint() {
	const version = await t3Cli(["--version"]);
	if (!isCompatibleT3Version(version))
		throw new Error(
			`T3 CLI ${minimumT3Version} or newer required (found ${version || "unknown"})`,
		);
	const root = process.env.T3CODE_HOME || join(homedir(), ".t3");
	let runtime: { origin: string; serverVersion: string };
	try {
		runtime = z
			.object({ origin: z.url(), serverVersion: z.string() })
			.parse(
				JSON.parse(
					readFileSync(join(root, "userdata", "server-runtime.json"), "utf8"),
				),
			);
	} catch {
		throw new Error(
			"No running T3 server found. Open T3 Code or run t3 serve.",
		);
	}
	const url = new URL(runtime.origin);
	if (
		url.protocol !== "http:" ||
		!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
		url.username ||
		url.password ||
		!url.port
	)
		throw new Error("T3 must advertise a local loopback server");
	if (!isCompatibleT3Version(runtime.serverVersion))
		throw new Error(
			`T3 server ${minimumT3Version} or newer required (found ${runtime.serverVersion})`,
		);
	url.protocol = "ws:";
	url.pathname = "/ws";
	url.search = "?orchestrationProtocol=2";
	return { url, version: runtime.serverVersion };
}

let endpointCache:
	| { url: URL; version: string; at: number; key: string }
	| undefined;

/** The version check spawns the T3 CLI, so reuse a recent answer. */
async function t3Endpoint() {
	const key = JSON.stringify([t3Command(), process.env.T3CODE_HOME]);
	if (
		!endpointCache ||
		endpointCache.key !== key ||
		Date.now() - endpointCache.at > 60_000
	) {
		const resolved = await resolveT3Endpoint();
		endpointCache = { ...resolved, at: Date.now(), key };
	}
	return new URL(endpointCache.url);
}

const sessionSchema = z.object({ sessionId: id, token: z.string().min(1) });

/** Shared by every thread this process drives; see T3Connection. */
const connection = new T3Connection({
	endpoint: t3Endpoint,
	async issue() {
		try {
			return sessionSchema.parse(
				JSON.parse(
					await t3Cli([
						"auth",
						"session",
						"issue",
						"--ttl",
						sessionTtl,
						"--label",
						"Tedix runner",
						"--scope",
						"orchestration:read",
						"--scope",
						"orchestration:operate",
						"--json",
					]),
				),
			);
		} catch (error) {
			// T3's database is busy under load ("database is locked"); try again later.
			throw error instanceof T3Unavailable
				? error
				: new T3Unavailable(
						`T3 session could not be issued: ${String(error).slice(0, 200)}`,
					);
		}
	},
	async revoke(sessionId) {
		await t3Cli(["auth", "session", "revoke", sessionId]);
	},
});

/**
 * Requests share this process's T3 connection. A snapshot of a stream still uses
 * a temporary client with only orchestration access.
 */
async function t3Rpc(
	endpoint: URL,
	tag: string,
	payload: object,
	mode: "read" | "snapshot" | "write" = "read",
) {
	if (mode !== "snapshot") return connection.request(tag, payload);
	const auth = z
		.object({ sessionId: id, token: z.string().min(1) })
		.parse(
			JSON.parse(
				await t3Cli([
					"auth",
					"session",
					"issue",
					"--ttl",
					"1m",
					"--label",
					"Tedix runner",
					"--scope",
					"orchestration:read",
					"--json",
				]),
			),
		);
	try {
		return await new Promise<unknown>((resolve, reject) => {
			const socket = new WebSocket(endpoint, {
				headers: { Authorization: `Bearer ${auth.token}` },
			});
			const finish = (error?: string, value?: unknown, unavailable = true) => {
				clearTimeout(timer);
				socket.onclose = null;
				socket.close();
				if (error)
					reject(unavailable ? new T3Unavailable(error) : new Error(error));
				else resolve(value);
			};
			const timer = setTimeout(
				() => finish("T3 server did not answer"),
				requestTimeout,
			);
			socket.onopen = () =>
				socket.send(
					JSON.stringify({
						_tag: "Request",
						id: "1",
						tag,
						payload,
						headers: [],
					}),
				);
			socket.onmessage = ({ data }) => {
				try {
					const message = JSON.parse(String(data));
					if (message.requestId !== "1") return;
					if (message._tag === "Exit")
						return message.exit?._tag === "Success"
							? finish(undefined, message.exit.value)
							: finish(`T3 server refused ${tag}`, undefined, false);
					if (message._tag === "Chunk" && mode === "snapshot")
						finish(undefined, message.values?.[0]);
				} catch {
					finish("T3 server returned an invalid response", undefined, false);
				}
			};
			socket.onerror = () => finish("T3 server is unreachable");
			socket.onclose = () => finish("T3 server closed the connection");
		});
	} finally {
		await t3Cli(["auth", "session", "revoke", auth.sessionId]).catch(() => {
			// The bearer expires after one minute even if revocation is unreachable.
		});
	}
}

const usageWindow = z.object({
	usedPercent: z.number().min(0).max(100),
	label: z.string().optional(),
	name: z.string().optional(),
	resetsAt: z.string().nullish(),
	windowDurationMins: z.number().int().positive().optional(),
	modelIds: z.array(z.string()).optional(),
	providerIds: z.array(z.string()).optional(),
});
const configSchema = z.object({
	environment: z.object({
		environmentId: id,
		capabilities: z.object({ serverBrowser: z.boolean().optional() }),
	}),
	providers: z.array(
		z.object({
			instanceId: providerId,
			driver: z.string().optional(),
			displayName: z.string().optional(),
			installed: z.boolean(),
			enabled: z.boolean(),
			status: z.string(),
			/** The provider's own CLI version, as T3 detected it. */
			version: z.string().nullish().catch(undefined),
			auth: z
				.object({
					status: z.string(),
					label: z.string().optional(),
					email: z.string().optional(),
				})
				.optional(),
			versionAdvisory: z
				.object({
					status: z.string(),
					latestVersion: z.string().nullish(),
				})
				.optional()
				.catch(undefined),
			compatibilityAdvisory: z
				.object({
					status: z.string(),
					recommendedVersion: z.string().nullish(),
				})
				.optional()
				.catch(undefined),
			models: z
				.array(z.object({ slug: z.string(), name: z.string().optional() }))
				.optional(),
			usageLimits: z
				.object({
					checkedAt: z.string(),
					windows: z.array(usageWindow),
					zeroSpendCap: z.boolean().optional(),
				})
				.optional(),
		}),
	),
});
export type T3Config = z.infer<typeof configSchema>;

export async function probeT3() {
	const endpoint = await t3Endpoint();
	const config = await t3Rpc(endpoint, "server.getConfig", {});
	return configSchema.parse(config);
}

/** The CLI version and signed-in account T3 reads from the agent on this machine. */
export function t3AgentIdentity(provider: T3Config["providers"][number]) {
	const version = provider.version?.trim() || undefined;
	const account =
		provider.auth?.email?.trim() || provider.auth?.label?.trim() || undefined;
	const unsupported =
		provider.compatibilityAdvisory?.status === "unsupported" ||
		provider.compatibilityAdvisory?.status === "broken";
	const updateAvailable = provider.versionAdvisory?.status === "behind_latest";
	const versionIssue = unsupported
		? ("unsupported" as const)
		: updateAvailable
			? ("update-available" as const)
			: undefined;
	const recommended = unsupported
		? provider.compatibilityAdvisory?.recommendedVersion
		: provider.versionAdvisory?.latestVersion;
	return {
		...(version ? { version } : {}),
		...(account ? { account } : {}),
		...(versionIssue ? { versionIssue } : {}),
		...(versionIssue && recommended ? { recommendedVersion: recommended } : {}),
	};
}

export function t3Headroom(
	provider: T3Config["providers"][number] | undefined,
	model: string,
	now: number,
	maxAgeMs: number,
) {
	const usage = provider?.usageLimits;
	if (!provider || !usage) return undefined;
	const checkedAt = Date.parse(usage.checkedAt);
	if (!Number.isFinite(checkedAt) || checkedAt > now) return undefined;
	if (usage.zeroSpendCap && now - checkedAt <= maxAgeMs) return 0;
	const active = usage.windows.filter((window) => {
		const reset = Date.parse(window.resetsAt ?? "");
		return (
			(!window.modelIds || window.modelIds.includes(model)) &&
			(!window.providerIds ||
				window.providerIds.includes(provider.instanceId)) &&
			(Number.isFinite(reset) ? reset > now : now - checkedAt <= maxAgeMs)
		);
	});
	if (!active.length) return undefined;
	return Math.min(...active.map(({ usedPercent }) => 100 - usedPercent));
}

const t3AttemptSchema = z.object({
	id: z.string().max(400),
	runId: runIdSchema.nullish(),
	status: z.string().optional(),
});

const t3ProviderTurnSchema = z.object({
	id: z.string().max(400),
	runAttemptId: z.string().max(400).nullish(),
	status: z.string().optional(),
	model: z.string().max(200).nullish(),
	tokenUsage: z
		.object({
			inputTokens: z.number().nonnegative().optional(),
			cachedInputTokens: z.number().nonnegative().optional(),
			cacheCreationTokens: z.number().nonnegative().optional(),
			outputTokens: z.number().nonnegative().optional(),
			reasoningOutputTokens: z.number().nonnegative().optional(),
		})
		.nullish(),
	// Intentionally omits `otherUsage` so cumulative Claude SDK session totals never inflate turn tokens.
	turnTokenUsage: z
		.object({
			inputTokens: z.number().nonnegative().optional(),
			cachedInputTokens: z.number().nonnegative().optional(),
			cacheCreationTokens: z.number().nonnegative().optional(),
			outputTokens: z.number().nonnegative().optional(),
			reasoningTokens: z.number().nonnegative().optional(),
			models: z.array(z.string().max(200)).optional(),
		})
		.nullish(),
});

const t3TurnItemSchema = z.object({
	id: z.string().max(400),
	runId: runIdSchema.nullish(),
	type: z.string().max(120),
	toolName: z.string().max(200).nullish(),
	status: z.string().optional(),
});

const threadSchema = z.object({
	thread: z.object({
		threadId: id,
		link: z.string().optional(),
		status: z.enum([
			"idle",
			"preparing",
			"queued",
			"starting",
			"running",
			"waiting",
			"completed",
			"interrupted",
			"failed",
			"cancelled",
			"rolled_back",
		]),
		latestRunId: runIdSchema.nullable(),
		activeRunId: runIdSchema.nullable(),
		providerInstanceId: providerId,
		model: z.string(),
		worktreePath: z.string().nullable(),
		pendingRequestCount: z.number(),
	}),
	messages: z.array(
		z.object({
			role: z.string(),
			runId: runIdSchema.nullable(),
			text: z.string(),
		}),
	),
	attempts: z.array(t3AttemptSchema).optional(),
	providerTurns: z.array(t3ProviderTurnSchema).optional(),
	turnItems: z.array(t3TurnItemSchema).optional(),
	error: z.string().nullable(),
});
export type T3ThreadState = z.infer<typeof threadSchema>;

const projectionSchema = z.object({
	messages: z.array(
		z.object({
			role: z.string(),
			runId: runIdSchema.nullable(),
			text: z.string(),
		}),
	),
	attempts: z.array(t3AttemptSchema).optional(),
	providerTurns: z.array(t3ProviderTurnSchema).optional(),
	turnItems: z.array(t3TurnItemSchema).optional(),
});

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
export async function showT3Thread(threadId: string, messages = 4) {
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
async function readT3Thread(threadId: string, messages?: number) {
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
async function createT3LaneThread(
	worktree: string,
	model: string | undefined,
	options: Options | undefined,
	title: string,
	resume?: string,
	setupId?: string,
) {
	const endpoint = await t3Endpoint();
	const selected = t3Selection(model, options);
	const threadId = resume ?? setupId ?? randomUUID();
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

async function sendT3Turn(threadId: string, brief: string) {
	return z
		.object({ runId: runIdSchema })
		.parse(
			JSON.parse(
				await t3Cli(
					["thread", "send", "--json", id.parse(threadId), "-"],
					undefined,
					brief,
				),
			),
		).runId;
}

async function interruptT3Turn(threadId: string, runId: string) {
	const endpoint = await t3Endpoint();
	await t3Rpc(
		endpoint,
		"orchestration.dispatchCommand",
		{
			type: "run.interrupt",
			commandId: randomUUID(),
			threadId,
			runId,
			holdQueue: true,
		},
		"write",
	);
}

export function extractT3RunTelemetry(
	state: T3ThreadState,
	runId: string,
): AgentTurnTelemetry {
	const attemptIds = new Set(
		(state.attempts ?? [])
			.filter((attempt) => attempt.runId === runId)
			.map((attempt) => attempt.id),
	);
	const encodedRunPrefix = `run-attempt:run:${encodeURIComponent(runId)}:`;
	const seenTurnIds = new Set<string>();
	const samples: NonNullable<AgentTurnTelemetry["usageSamples"]> = [];
	let totalInput = 0;
	let totalCached = 0;
	let totalOutput = 0;
	let totalReasoning = 0;
	let hasUsage = false;
	let completedTurns = 0;

	for (const turn of state.providerTurns ?? []) {
		const matchesAttempt = turn.runAttemptId
			? attemptIds.size > 0
				? attemptIds.has(turn.runAttemptId)
				: turn.runAttemptId === runId ||
					turn.runAttemptId.startsWith(encodedRunPrefix)
			: false;
		if (!matchesAttempt || seenTurnIds.has(turn.id)) continue;
		seenTurnIds.add(turn.id);
		if (turn.status === "completed") completedTurns++;

		const ttu = turn.turnTokenUsage;
		const tok = turn.tokenUsage;
		if (!ttu && !tok) continue;

		const cached = Math.trunc(
			ttu?.cachedInputTokens ?? tok?.cachedInputTokens ?? 0,
		);
		const cacheWrite = Math.trunc(
			ttu?.cacheCreationTokens ?? tok?.cacheCreationTokens ?? 0,
		);
		const rawInput = Math.trunc(ttu?.inputTokens ?? tok?.inputTokens ?? 0);
		const input = Math.max(rawInput, cached + cacheWrite);
		const reasoning = Math.trunc(
			ttu?.reasoningTokens ?? tok?.reasoningOutputTokens ?? 0,
		);
		const rawOutput = Math.trunc(ttu?.outputTokens ?? tok?.outputTokens ?? 0);
		const output = Math.max(rawOutput, reasoning);
		if (input === 0 && output === 0) continue;

		totalInput += input;
		totalCached += cached;
		totalOutput += output;
		totalReasoning += reasoning;
		hasUsage = true;

		const sampleModel = turn.model || ttu?.models?.[0] || state.thread.model;
		if (samples.length < 10_000) {
			const parsed = LaneTelemetryInputSchema.shape.usageSamples
				.unwrap()
				.element.safeParse({
					model: sampleModel,
					input,
					cached,
					output,
					reasoning,
					cacheWrite,
				});
			if (parsed.success) samples.push(parsed.data);
		}
	}

	const tools: Record<string, number> = {};
	const seenItems = new Set<string>();
	for (const item of state.turnItems ?? []) {
		if (item.runId !== runId || seenItems.has(item.id)) continue;
		seenItems.add(item.id);
		let name: string | undefined;
		if (
			item.type === "command_execution" ||
			item.type === "file_change" ||
			item.type === "web_search" ||
			item.type === "subagent"
		) {
			name = item.type;
		} else if (item.type === "dynamic_tool" || item.type === "mcp_tool_call") {
			name = (item.toolName?.trim() || item.type).slice(0, 200);
		}
		if (!name) continue;
		if (!Object.hasOwn(tools, name) && Object.keys(tools).length >= 200)
			continue;
		tools[name] = (tools[name] ?? 0) + 1;
	}

	const usageParsed = hasUsage
		? LaneTelemetryInputSchema.shape.usage.safeParse({
				input: totalInput,
				cached: totalCached,
				output: totalOutput,
				reasoning: totalReasoning,
			})
		: null;

	return {
		usage: usageParsed?.success ? usageParsed.data : null,
		...(samples.length ? { usageSamples: samples } : {}),
		tools,
		turns: completedTurns,
	};
}

const runOrdinal = (runId: string) => {
	const match = /:ordinal:(\d+)$/.exec(runId);
	return match ? Number(match[1]) : undefined;
};

/**
 * T3 returns a run id before its thread projection lists that run as latest.
 * Until then the thread shows no run or an earlier one; only a later run
 * means another turn took the thread.
 */
export function t3RunNotRecorded(
	thread: T3ThreadState["thread"],
	runId: string,
) {
	if (thread.latestRunId === runId) return false;
	if (thread.latestRunId === null) return true;
	const latest = runOrdinal(thread.latestRunId);
	const sent = runOrdinal(runId);
	return latest !== undefined && sent !== undefined && latest < sent;
}

/**
 * A later run on the thread: the provider continued on its own (for example
 * after a background task finished) or a message was queued behind the run.
 */
function t3LaterRun(thread: T3ThreadState["thread"], runId: string) {
	if (!thread.latestRunId || thread.latestRunId === runId) return false;
	const latest = runOrdinal(thread.latestRunId);
	const sent = runOrdinal(runId);
	return latest !== undefined && sent !== undefined && latest > sent;
}

const failedRunStatuses = ["failed", "interrupted", "cancelled", "rolled_back"];

function ownRunResult(state: T3ThreadState, runId: string) {
	if (
		state.attempts?.some(
			(attempt) =>
				attempt.runId === runId &&
				failedRunStatuses.includes(attempt.status ?? ""),
		)
	)
		return { exit: 1, message: state.error ?? "T3 run did not complete" };
	const message = state.messages
		.filter((row) => row.role === "assistant" && row.runId === runId)
		.at(-1);
	// Some providers finish after committing without a final message. The
	// run is finished: settle it from the checkout's evidence rather than
	// resuming it.
	if (!message)
		return {
			exit: 0,
			message: "T3 run completed without a final assistant message",
		};
	return { exit: 0, message: message.text };
}

export function t3TurnResult(state: T3ThreadState, runId: string) {
	const { thread } = state;
	if (t3RunNotRecorded(thread, runId)) return undefined;
	if (t3LaterRun(thread, runId)) {
		// Runs on a thread are sequential: once a later run has started, this
		// one has ended. Its result settles the Attempt after the later run
		// stops changing the checkout, or once it waits on a person.
		if (thread.activeRunId === runId) return undefined;
		if (
			t3Idle(thread) ||
			(thread.status === "waiting" && thread.pendingRequestCount > 0)
		)
			return ownRunResult(state, runId);
		return undefined;
	}
	if (thread.latestRunId !== runId)
		throw new Error(
			"T3 thread has a different latest run; its result cannot settle this Attempt",
		);
	if (thread.status === "completed" && thread.activeRunId === null)
		return ownRunResult(state, runId);
	if (failedRunStatuses.includes(thread.status))
		return { exit: 1, message: state.error ?? `T3 run ${thread.status}` };
	if (thread.status === "waiting" && thread.pendingRequestCount > 0)
		return {
			exit: 2,
			message: "T3 is waiting for a provider request in its thread",
		};
}

const watches = new Set<() => void>();
let watchTimer: ReturnType<typeof setInterval> | undefined;

/** All native threads share one refresh clock; each read finishes before another starts. */
function watchT3Turn(
	threadId: string,
	runId: string,
	onRead: (state: T3ThreadState) => void,
	signal: AbortSignal,
) {
	return new Promise<NonNullable<ReturnType<typeof t3TurnResult>>>(
		(resolve, reject) => {
			let reading = false;
			// A slow or unreachable T3 is not a lost run: keep the Attempt and
			// back off. Only a long silence or a definite answer ends the watch.
			let lastAnswer = Date.now();
			const watchedSince = lastAnswer;
			let nextReadAt = 0;
			let nextFullReadAt = 0;
			let backoff = readInterval;
			const release = connection.hold();
			void connection.connect().catch(() => {
				// Reads fall back to the CLI while the connection backs off.
			});
			let stopped = false;
			const stop = () => {
				if (stopped) return;
				stopped = true;
				signal.removeEventListener("abort", abort);
				release();
				watches.delete(read);
				if (watches.size === 0) {
					clearInterval(watchTimer);
					watchTimer = undefined;
				}
			};
			const abort = () => {
				stop();
				reject(new Error("Thread observation closed"));
			};
			const read = () => {
				if (stopped || reading || Date.now() < nextReadAt) return;
				// The pushed status shows the run still working: nothing to read yet.
				const shell = connection.thread(threadId);
				if (
					shell &&
					Date.now() < nextFullReadAt &&
					shell.latestRunId === runId &&
					shell.activeRunId === runId &&
					activeStatuses.has(shell.status) &&
					!shell.pendingRuntimeRequest
				) {
					lastAnswer = Date.now();
					return;
				}
				reading = true;
				void showT3Thread(threadId)
					// A later run's messages can push this run's answer out of the
					// default window.
					.then((state) =>
						t3LaterRun(state.thread, runId)
							? showT3Thread(threadId, laterRunMessages)
							: state,
					)
					.then((state) => {
						if (stopped) return;
						lastAnswer = Date.now();
						backoff = readInterval;
						nextFullReadAt = Date.now() + fullReadInterval;
						onRead(state);
						if (
							t3RunNotRecorded(state.thread, runId) &&
							Date.now() - watchedSince > runRecordGrace
						)
							throw new Error(
								`T3 has not recorded run ${runId} on its thread after ${runRecordGrace / 1000} seconds`,
							);
						const result = t3TurnResult(state, runId);
						if (result && result.exit !== 2) {
							stop();
							resolve(result);
						}
					})
					.catch((error) => {
						if (stopped) return;
						const silent = Date.now() - lastAnswer;
						if (error instanceof T3Unavailable && silent < t3SilenceLimit) {
							nextReadAt = Date.now() + backoff;
							backoff = Math.min(backoff * 2, maxReadBackoff);
							return;
						}
						stop();
						reject(
							error instanceof T3Unavailable
								? new Error(
										`T3 has not answered for ${Math.round(silent / 60_000)} minutes: ${error.message}`,
									)
								: error,
						);
					})
					.finally(() => {
						reading = false;
					});
			};
			if (signal.aborted) {
				abort();
				return;
			}
			signal.addEventListener("abort", abort, { once: true });
			watches.add(read);
			watchTimer ??= setInterval(() => {
				for (const watch of watches) watch();
			}, readInterval);
			read();
		},
	);
}

async function recoverT3Run(threadId: string, pending: T3TurnReceipt) {
	if (pending.runId) return pending.runId;
	const state = await readT3Thread(threadId, 12);
	const matches = state.messages.filter(
		(row) => row.role === "user" && row.text.endsWith(pending.marker),
	);
	if (matches.length !== 1 || !matches[0]?.runId)
		throw new Error("T3 delivery is unconfirmed; the brief was not sent again");
	return matches[0].runId;
}

function t3Liveness(state: T3ThreadState, runId: string) {
	const items = state.turnItems?.filter((item) => item.runId === runId);
	return {
		progress: JSON.stringify([
			state.thread.status,
			state.messages.filter((message) => message.runId === runId),
			state.providerTurns,
			items,
		]),
		// Older projections lack lifecycle status for tool items. A tool with
		// unknown status is still potentially running.
		busy:
			state.thread.activeRunId !== runId ||
			state.thread.status !== "running" ||
			state.thread.pendingRequestCount > 0 ||
			!items ||
			items.some(
				(item) =>
					![
						"message",
						"assistant_message",
						"user_message",
						"reasoning",
						"plan",
					].includes(item.type) &&
					!["completed", "failed", "cancelled", "interrupted"].includes(
						item.status ?? "",
					),
			),
	};
}

const quotaHistory = new Map<string, BudgetSnapshot>();

export function t3Quota(
	provider: T3Config["providers"][number],
	model?: string,
) {
	const usage = provider.usageLimits;
	if (!usage) return undefined;
	const reporting = model === undefined;
	const reading = quotaSnapshot(
		"t3",
		Date.parse(usage.checkedAt),
		usage.windows
			.filter(
				(window) =>
					(reporting || !window.modelIds || window.modelIds.includes(model)) &&
					(!window.providerIds ||
						window.providerIds.includes(provider.instanceId)),
			)
			.map((window) => ({
				name:
					reporting && window.modelIds?.length
						? `${window.label ?? window.name ?? "Usage"} · ${window.modelIds.join(", ")}`
						: (window.label ?? window.name ?? "Usage"),
				usedPercent: window.usedPercent,
				resetAt: window.resetsAt ? Date.parse(window.resetsAt) : undefined,
				durationMinutes: window.windowDurationMins,
			})),
		reporting ? undefined : provider.auth?.label,
	);
	if (!reading) return undefined;
	const key = JSON.stringify([provider.instanceId, model]);
	const prior = quotaHistory.get(key);
	if (prior && prior.observedAt >= reading.observedAt) return prior;
	const snapshot = withPreviousUsage(reading, prior);
	quotaHistory.delete(key);
	if (quotaHistory.size >= 256)
		quotaHistory.delete(quotaHistory.keys().next().value!);
	quotaHistory.set(key, snapshot);
	return snapshot;
}

const adapter: T3Adapter = {
	capabilities: () => ({
		resume: "native",
		interrupt: true,
		steering: false,
		longLivedProcess: true,
		pushesStatus: false,
		reportsTurnLiveness: true,
		terminalStatusQuality: "strong",
		approvals: true,
	}),
	openSession: openT3Session,
	async probe() {
		let config: T3Config;
		try {
			config = await probeT3();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return {
				installed: false,
				signedIn: null,
				models: null,
				quota: null,
				environmentId: "unknown",
				capabilities: [],
				providers: [],
			};
		}
		const { environment, providers } = config;
		const models = providers.flatMap((provider) =>
			(provider.models ?? []).map(
				(model) => `${provider.instanceId}/${model.slug}`,
			),
		);
		const quota = providers.flatMap((provider) =>
			(provider.models ?? []).flatMap((model) => {
				const remainingPercent = t3Headroom(
					provider,
					model.slug,
					Date.now(),
					60_000,
				);
				return remainingPercent === undefined
					? []
					: [
							{
								model: `${provider.instanceId}/${model.slug}`,
								remainingPercent,
							},
						];
			}),
		);
		return {
			installed: true,
			signedIn: providers.some(
				(provider) => provider.auth?.status === "authenticated",
			)
				? true
				: providers.every(
							(provider) => provider.auth?.status === "unauthenticated",
					  )
					? false
					: null,
			models: providers.some((provider) => provider.models !== undefined)
				? models
				: null,
			quota: quota.length ? quota : null,
			environmentId: environment.environmentId,
			capabilities: environment.capabilities.serverBrowser
				? ["browser-use"]
				: [],
			providers: providers.map((provider) => ({
				id: provider.instanceId,
				driver: provider.driver,
				...(provider.displayName ? { name: provider.displayName } : {}),
				...t3AgentIdentity(provider),
				available:
					provider.enabled &&
					provider.installed &&
					provider.status === "ready" &&
					provider.auth?.status !== "unauthenticated",
				status:
					provider.auth?.status === "unauthenticated"
						? "unauthenticated"
						: !provider.enabled
							? "disabled"
							: !provider.installed
								? "not_installed"
								: provider.status,
				...(provider.models
					? {
							models: provider.models.slice(0, 100).map((model) => ({
								id: model.slug,
								...(model.name ? { label: model.name } : {}),
							})),
						}
					: {}),
				headroom: (model, now, maxAgeMs) =>
					t3Headroom(provider, model, now, maxAgeMs),
				quota: (model) => t3Quota(provider, model),
				planQuota: () => t3Quota(provider),
				async refreshQuota(model) {
					const endpoint = await t3Endpoint();
					await t3Rpc(endpoint, "server.refreshProviders", {
						instanceId: provider.instanceId,
						limitsOnly: true,
					});
					const refreshed = (await probeT3()).providers.find(
						(row) => row.instanceId === provider.instanceId,
					);
					return refreshed && t3Quota(refreshed, model);
				},
			})),
		};
	},
	async attachSession(sessionId) {
		const { thread } = await readT3Thread(sessionId, 0);
		return t3Session(thread, {
			version: 1,
			sessionId,
			cwd: thread.worktreePath ?? process.cwd(),
			model: `${thread.providerInstanceId}/${thread.model}`,
			settings: {},
		});
	},
	productName: T3_PRODUCT_NAME,
	settingsPath: t3SettingsFile,
	setup: setupT3,
	remove: removeT3,
	setupStatus: t3Status,
	async verifySetup() {
		const status = t3Status();
		if (!status.installed || status.enabled === false)
			throw new Error(
				"Add Tedix to T3 Code first, then check the connection again.",
			);
		const probed = await probeT3();
		const readyProviders = probed.providers.filter(
			(provider) =>
				provider.enabled &&
				provider.installed &&
				provider.status === "ready" &&
				provider.auth?.status !== "unauthenticated",
		);
		if (!readyProviders.length)
			throw new Error(
				"Open T3 Code and finish setting up at least one agent on its Welcome or Providers screen, then check again.",
			);
	},
};

function t3Idle(thread: T3ThreadState["thread"]) {
	return (
		!thread.activeRunId &&
		[
			"idle",
			"completed",
			"interrupted",
			"failed",
			"cancelled",
			"rolled_back",
		].includes(thread.status)
	);
}

export default adapter;

async function openT3Session(options: AgentOpenSession): Promise<AgentSession> {
	const settings = t3OptionsSchema.parse(options.settings);
	const thread = await createT3LaneThread(
		options.cwd,
		options.model,
		settings,
		options.title ?? "Agent session",
		options.resume?.sessionId,
		options.setupId,
	);
	return t3Session(thread, {
		version: 1,
		sessionId: thread.threadId,
		cwd: options.cwd,
		model: options.model,
		settings,
		...(options.resume?.pending && { pending: { ...options.resume.pending } }),
	});
}

function t3Session(
	thread: T3ThreadState["thread"],
	snapshot: AgentSessionSnapshot,
): AgentSession {
	const events = new AgentEvents();
	const controller = new AbortController();
	let busy = false;
	let watching: string | undefined;
	let watchDone: Promise<void> | undefined;
	let requestPending = false;
	let liveness: ReturnType<typeof t3Liveness> | undefined;
	const seen = new Set<string>();
	events.push({ type: "session_status", status: "ready" });
	const observe = (turnId: string, marker: string) => {
		if (watching === turnId) return;
		watching = turnId;
		liveness = undefined;
		requestPending = false;
		busy = true;
		events.push({ type: "turn_started", turnId, marker });
		let terminal: T3ThreadState["thread"]["status"] | undefined;
		watchDone = watchT3Turn(
			snapshot.sessionId,
			turnId,
			(state) => {
				if (
					state.thread.providerInstanceId !== thread.providerInstanceId ||
					state.thread.model !== thread.model
				)
					throw new Error("T3 thread model changed during this Attempt");
				// A later run's status says nothing about how this turn ended.
				terminal = t3LaterRun(state.thread, turnId)
					? undefined
					: state.thread.status;
				liveness = t3Liveness(state, turnId);
				events.push({
					type: "turn_snapshot",
					turnId,
					telemetry: extractT3RunTelemetry(state, turnId),
					liveness,
				});
				// A request from a later run is not this turn's to answer.
				const pending =
					state.thread.pendingRequestCount > 0 &&
					!t3LaterRun(state.thread, turnId);
				events.push({
					type: "session_status",
					status: pending ? "waiting" : "running",
				});
				if (pending !== requestPending) {
					requestPending = pending;
					events.push({
						type: "request",
						turnId,
						id: `${turnId}:provider`,
						status: pending ? "pending" : "resolved",
					});
				}
				for (const message of state.messages) {
					if (message.runId !== turnId || message.role === "user") continue;
					const key = JSON.stringify(message);
					if (seen.has(key)) continue;
					seen.add(key);
					if (seen.size > 256) seen.delete(seen.values().next().value!);
					events.push({
						type: "message",
						turnId,
						role: message.role,
						text: message.text,
					});
				}
			},
			controller.signal,
		)
			.then((result) => {
				if (controller.signal.aborted) return;
				if (terminal === "interrupted" || terminal === "cancelled")
					events.push({ type: "turn_terminal", turnId, status: "interrupted" });
				else if (result.exit === 0) {
					events.push({
						type: "message",
						turnId,
						role: "assistant",
						text: result.message,
						phase: "final",
					});
					events.push({ type: "turn_terminal", turnId, status: "completed" });
				} else
					events.push({
						type: "turn_terminal",
						turnId,
						status: "failed",
						failure: agentFailure(new Error(result.message), "turn"),
					});
			})
			.catch((error) => {
				if (!controller.signal.aborted)
					events.push({
						type: "turn_observation_lost",
						turnId,
						message: String(error),
					});
			})
			.finally(() => {
				busy = false;
				if (!controller.signal.aborted)
					events.push({ type: "session_status", status: "ready" });
			});
	};
	const recover: AgentSession["recover"] = async (marker, knownTurnId) => {
		if (controller.signal.aborted) throw new Error("Agent session is closed");
		const receipt =
			snapshot.pending?.marker === marker ? snapshot.pending : { marker };
		let turnId: string;
		try {
			turnId = await recoverT3Run(snapshot.sessionId, {
				marker,
				runId: receipt.turnId ?? knownTurnId,
			});
		} catch (error) {
			if (error instanceof T3Unavailable) throw error;
			return "unknown";
		}
		snapshot.pending = { marker, turnId };
		observe(turnId, marker);
		return "delivered";
	};
	return {
		events,
		identity: {
			provider: thread.providerInstanceId,
			model: thread.model,
			version: endpointCache?.version ?? minimumT3Version,
			link: thread.link,
		},
		async isIdle() {
			return t3Idle((await readT3Thread(snapshot.sessionId, 0)).thread);
		},
		async confirmStallSafe() {
			if (!watching || !liveness || liveness.busy) return false;
			const { progress } = liveness;
			const latest = t3Liveness(
				await showT3Thread(snapshot.sessionId),
				watching,
			);
			return !latest.busy && latest.progress === progress;
		},
		async startTurn({ text, marker }) {
			if (controller.signal.aborted) throw new Error("Agent session is closed");
			if (!marker.trim()) throw new Error("A turn needs a delivery marker");
			if (snapshot.pending?.marker === marker) {
				if ((await recover(marker)) !== "delivered")
					throw new Error("Agent delivery is unconfirmed");
				return;
			}
			if (busy)
				throw new Error("Agent does not support steering an active turn");
			busy = true;
			try {
				if (!t3Idle((await readT3Thread(snapshot.sessionId, 0)).thread))
					throw new Error("Agent does not support steering an active turn");
				snapshot.pending = { marker };
				const turnId = await sendT3Turn(
					snapshot.sessionId,
					`${text}\n\n${marker}`,
				);
				snapshot.pending = { marker, turnId };
				observe(turnId, marker);
			} catch (error) {
				busy = false;
				throw error;
			}
		},
		async interrupt() {
			const turnId = snapshot.pending?.turnId;
			if (!turnId) throw new Error("No confirmed turn to interrupt");
			const { activeRunId } = (await readT3Thread(snapshot.sessionId, 0))
				.thread;
			if (activeRunId === turnId)
				await interruptT3Turn(snapshot.sessionId, turnId);
		},
		recover,
		snapshot: () => structuredClone(snapshot),
		async close() {
			controller.abort();
			await watchDone;
			events.push({ type: "session_status", status: "closed" });
			events.end();
		},
	};
}
