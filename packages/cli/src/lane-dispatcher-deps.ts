import { agentTraits } from "./agent-traits";
import { CLI_ATTEMPT_BATCH_SIZE } from "@tedix/api-contract/schemas/work-items";
import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-policy";
import { DispatchReadTrace } from "./dispatch-read-trace";
import { localBranchProof } from "./lane-local-branch-proof";
import {
	verifyExistingLaneResult,
	verifyRepositoryLaneResult,
} from "./lane-result";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { existsSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cachedExecutorBudgets, readExecutorBudgets } from "./lane-budget";
import type {
	LocalExecutor,
	ExecutorAvailability,
	RoutingPolicy,
} from "./lane-routing";
import type { NativeModelCatalog } from "./lane-route-pool";
import type { ExecutorBudgets } from "./lane-usage-pace";
import { hostedAgentAdapters, loadT3, type T3Status } from "./t3";
import { writeLaneExternalAgentCredential } from "./external-agent";
import { cachedExecutorProbe, executorBinary } from "./lane-executor-probe";
import { cachedExecutorPreflight } from "./lane-executor-preflight";
import type { AgentOpenSession } from "./agent-adapter";
import { AgentRuntime } from "./agent-runtime";
import type { ManagedLaneSession } from "./lane-session";
import {
	laneAgentExecutable,
	prepareLaneAgent,
	type LaneAgent,
} from "./lane-agent";
import { devinAvailability, devinModelCatalog } from "./devin-lane-thread";
import { opencodeModelCatalog } from "./opencode-config";
import { waitForLaneProcessIdentity } from "./lane-process-recovery";
import { createRestorePoint, tedixConfigDir } from "./lane-retention";
import { unpushedLaneCommits } from "./lane-unpushed";
import { diskUsage, StorageBlocks } from "./storage-blocks";
import { machineAdmission } from "./lane-machine-admission";
import { readRunnerDuties } from "./supervise-runners";
import { inDarkWake } from "./stored-session-renewal";
import { runLaneProcess, reportLaneObservation } from "./lane-run";
import {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { selfCommand } from "./shared";
import { readWorkspaceCredentials } from "./credential-store";
import { fileGatewayCooldown } from "./gateway-cooldown";
import { readJsonChild } from "./hooks/hook-io";
import { prefixLaneBrief } from "./lane";
import { confirmStoredAccess } from "./login-recovery";
import { collectDispatcherHealth } from "./dispatcher-health";
import type { WorkAttempt } from "./lane-receipts";
import {
	evictedLaneWork,
	cleanupLaneWorktree,
	gitOutput,
	refreshRetainedLaneWorktree,
	provisionLaneWorktree,
} from "./lane-worktree";
import {
	landedLaneCommits,
	mainWorkCommits,
	mainLaneCommits,
	checkoutRepository,
	landedDeployments,
	existingLaneCommits,
	installLaneDependencies,
	canPushRetainedLane,
	pushRetainedLane,
} from "./lane-landing";

/**
 * Set while the dispatcher prepares a Work Item a person asked for in chat.
 * Until that item is admitted its calls skip the call queue, where they would
 * wait behind the calls of every running task.
 */
export const REQUEST_READ_ATTEMPTS = 3;
export const requestedRun = new AsyncLocalStorage<{ direct: boolean }>();
export function serialCalls(concurrency: () => number = () => 1) {
	const pending: Array<{ critical: boolean; run: () => Promise<void> }> = [];
	let active = 0;
	let urgentBurst = 0;
	const drain = () => {
		while (pending.length && active < concurrency()) {
			const urgent = pending.findIndex((entry) => entry.critical);
			const normal = pending.findIndex((entry) => !entry.critical);
			// Prioritize settlement without letting it starve admission.
			const index =
				urgent >= 0 && (urgentBurst < 3 || normal < 0)
					? urgent
					: Math.max(normal, 0);
			const [next] = pending.splice(index, 1);
			urgentBurst = next!.critical ? urgentBurst + 1 : 0;
			active++;
			void next!.run().finally(() => {
				active--;
				drain();
			});
		}
	};
	return <T>(operation: () => Promise<T>, critical = false): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			pending.push({
				critical,
				run: async () => {
					try {
						resolve(await operation());
					} catch (error) {
						reject(error);
					}
				},
			});
			void Promise.resolve().then(drain);
		});
}

/** Time one dispatcher read gets for its own gateway requests. */
export const READ_BUDGET_MS = 60_000;
/**
 * Ceiling for a read that waits out the shared gateway cooldown: the CLI
 * honours a Retry-After of up to 120 s plus up to 15 s of jitter, and a busy
 * login can be refused again right after one cooldown ends.
 */
export const READ_CEILING_MS = 5 * 60_000;

/**
 * Every CLI process on this machine waits out a gateway 429 for the same
 * login before it sends (see gateway-retry). A read still inside that shared
 * cooldown when its own deadline elapses has not sent its request yet, so it
 * gets the rest of the cooldown plus half a request budget instead of being
 * killed while it queues.
 */
export function cooldownGraceMs(cooldownUntil: number, now = Date.now()) {
	const remaining = cooldownUntil - now;
	return remaining > 0 ? remaining + READ_BUDGET_MS / 2 : 0;
}

export async function cli<T>(
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd = homedir(),
	cooldownUntil: () => number = () => 0,
	readLimit?: number,
	logTrace: (record: Record<string, unknown>) => void = (record) =>
		console.error(JSON.stringify(record)),
): Promise<T> {
	const [executable, prefix] = selfCommand();
	const trace = env.TEDIX_DISPATCH_CALL_ID
		? new DispatchReadTrace(
				{
					callId: env.TEDIX_DISPATCH_CALL_ID,
					operation: env.TEDIX_DISPATCH_OPERATION!,
					queuedAt: Number(env.TEDIX_DISPATCH_QUEUED_AT),
					cooldownUntil: cooldownUntil(),
				},
				logTrace,
			)
		: undefined;
	try {
		return (await readJsonChild(
			executable,
			[...prefix, ...args, "--json"],
			readLimit ?? READ_BUDGET_MS,
			undefined,
			{
				cwd,
				env:
					readLimit === undefined
						? env
						: {
								...env,
								TEDIX_CLI_READ_DEADLINE_AT: String(Date.now() + readLimit),
							},
				trace,
				includeErrorMessage: true,
				deadlineGraceMs: () => cooldownGraceMs(cooldownUntil()),
				maxTimeoutMs: readLimit ?? READ_CEILING_MS,
			},
		)) as T;
	} finally {
		trace?.continued();
	}
}

export function latestLeaseAttempt(
	scope: string[],
	env: NodeJS.ProcessEnv,
	read: typeof cli,
) {
	// Expiry timers often fire together. Bound the number of CLI children
	// checking ownership without queuing renewals behind those reads.
	const queue = serialCalls(() => 2);
	type Page = { workItemId: string; data: WorkAttempt[] };
	let batch: { ids: Set<string>; pages: Promise<Page[]> } | undefined;
	return async (id: string) => {
		if (!batch || batch.ids.size >= CLI_ATTEMPT_BATCH_SIZE) {
			const ids = new Set<string>();
			const pages = setImmediate().then(() =>
				queue(async () => {
					if (batch?.ids === ids) batch = undefined;
					const result = await read<{ pages?: Page[] }>(
						[
							...scope,
							"work",
							"attempts-projection",
							"--input",
							JSON.stringify({ workItemIds: [...ids], limit: 1 }),
						],
						env,
						undefined,
						undefined,
						10_000,
					);
					if (!result.pages) throw new Error("Missing batched Attempt pages");
					return result.pages;
				}),
			);
			batch = { ids, pages };
		}
		batch.ids.add(id);
		const page = (await batch.pages).find((row) => row.workItemId === id);
		if (!page) throw new Error(`Missing Attempt page for ${id}`);
		return page.data[0];
	};
}

/** When the shared cooldown for this workspace's gateway ends (0: none). */
function gatewayCooldownUntil(workspace: string | undefined): number {
	const url = workspace ? readWorkspaceCredentials(workspace)?.mcpUrl : null;
	return url ? fileGatewayCooldown().read(url) : 0;
}

export interface DispatcherDeps {
	/** Whether the runner's folder is a Git repository it can make checkouts of. */
	hasRepository: (folder: string) => boolean;
	/** GitHub owner/name of the runner checkout's origin, when it has one. */
	repository: (folder: string) => Promise<string | undefined>;
	runners: typeof readRunnerDuties;
	health: typeof collectDispatcherHealth;
	cli: typeof cli;
	createHeartbeat: typeof createLaneHeartbeat;
	createStepSender: typeof createLaneStepSender;
	createInspectionReporter: typeof createLaneInspectionReporter;
	turnEndRetryMs?: (retry: number) => number;
	observe: typeof reportLaneObservation;
	devinAvailability: () =>
		| Awaited<ReturnType<typeof devinAvailability>>
		| ReturnType<typeof devinAvailability>;
	available: (
		executor: LocalExecutor,
	) => ExecutorAvailability | Promise<ExecutorAvailability>;
	/** The harness's own model list, read as its `modelCatalog` trait says. */
	modelCatalog: (
		executor: LocalExecutor,
	) => Promise<NativeModelCatalog | undefined>;
	preflight?: Parameters<typeof cachedExecutorPreflight>[2];
	t3Probe: () => Promise<T3Status>;
	prepareHostedSession: (
		executor: LocalExecutor,
		options: AgentOpenSession,
		wait?: (ms: number) => Promise<void>,
	) => Promise<{
		thread: { id: string; cliVersion: string };
		model: string;
		modelProvider: string;
		openSession: () => Promise<ManagedLaneSession>;
	}>;
	budgets: (
		policy: RoutingPolicy,
		env?: NodeJS.ProcessEnv,
	) => ExecutorBudgets | Promise<ExecutorBudgets>;
	readBudgets: typeof readExecutorBudgets;
	thread: (
		cwd: string,
		executor: LocalExecutor,
		model?: string,
		resume?: string,
		env?: NodeJS.ProcessEnv,
		settings?: LaneExecutionSettings,
		wait?: (ms: number) => Promise<void>,
		agentSetup?: { executable?: string; timeoutMs?: number },
	) => Promise<{
		agent?: LaneAgent;
		openSession?: () => Promise<ManagedLaneSession>;
		thread: { id: string; cliVersion: string; path?: string };
		model: string;
		modelProvider: string;
	}>;
	launch: typeof runLaneProcess;
	writeLaneCredential: typeof writeLaneExternalAgentCredential;
	waitForIdentity: typeof waitForLaneProcessIdentity;
	darkWake: () => boolean | Promise<boolean>;
	provision: (source: string, destination: string) => string | Promise<string>;
	refreshRetainedCheckout: typeof refreshRetainedLaneWorktree;
	installDependencies: typeof installLaneDependencies;
	/** Pause between setup attempts while an agent is unavailable. */
	prepareRetryWait?: (ms: number) => Promise<void>;
	/** Test overrides for real agent setup binaries and deadlines. */
	agentSetup?: { executable?: string; timeoutMs?: number };
	baseCommit: (repo: string) => string | Promise<string>;
	/** The Git ref that saved an evicted checkout's work, when one exists. */
	evictedWork: (
		source: string,
		destination: string,
	) => string | undefined | Promise<string | undefined>;
	landedCommits: typeof landedLaneCommits;
	workCommits: typeof mainWorkCommits;
	mainCommits: (
		repo: string,
		commits: string[],
	) => string[] | Promise<string[]>;
	existingCommits: typeof existingLaneCommits;
	landedDeployments: typeof landedDeployments;
	unpushedCommits: typeof unpushedLaneCommits;
	canPushRetained: typeof canPushRetainedLane;
	pushRetained: typeof pushRetainedLane;
	verifyExisting: typeof verifyExistingLaneResult;
	verifyRepository: (
		...args: Parameters<typeof verifyRepositoryLaneResult>
	) =>
		| Awaited<ReturnType<typeof verifyRepositoryLaneResult>>
		| ReturnType<typeof verifyRepositoryLaneResult>;
	localBranch: typeof localBranchProof;
	cleanup: (
		source: string,
		destination: string,
		evict?: boolean | "terminal",
		refused?: (reason: string) => void,
	) => boolean | Promise<boolean>;
	/**
	 * Allocated bytes under a run directory. Share the allocation scan to
	 * deduplicate blocks across run folders.
	 */
	directoryBytes: (path: string, seen?: StorageBlocks) => Promise<number>;
	freeDiskBytes: (path: string) => number;
	machineAdmission: ReturnType<typeof machineAdmission>;
	gatewayCooldownUntil: typeof gatewayCooldownUntil;
	recall: typeof prefixLaneBrief;
	confirmLogin: typeof confirmStoredAccess;
	/** Test clock for the lease renewer's wait; production leaves it unset. */
	leaseTiming?: { now?: () => number; wait?: (ms: number) => Promise<void> };
}
export const defaultDeps: DispatcherDeps = {
	machineAdmission: {
		status: (receipt) => machineAdmission().status(receipt),
		reserve: (receipt, continuing) =>
			machineAdmission().reserve(receipt, continuing),
	},
	hasRepository: (folder) =>
		existsSync(join(folder, ".git")) || existsSync(join(folder, "HEAD")),
	repository: checkoutRepository,
	runners: readRunnerDuties,
	health: collectDispatcherHealth,
	cli,
	createHeartbeat: createLaneHeartbeat,
	createStepSender: createLaneStepSender,
	createInspectionReporter: createLaneInspectionReporter,
	observe: reportLaneObservation,
	confirmLogin: confirmStoredAccess,
	gatewayCooldownUntil,
	devinAvailability,
	modelCatalog: async (executor) => {
		const kind = agentTraits(executor).modelCatalog;
		return kind === "opencode-models"
			? opencodeModelCatalog(executorBinary(executor))
			: kind === "devin-models"
				? devinModelCatalog()
				: undefined;
	},
	t3Probe: async () => {
		const host = await loadT3();
		const status = await new AgentRuntime(host).probe();
		return host.productName
			? { ...status, productName: host.productName }
			: status;
	},
	prepareHostedSession: async (executor, options, wait) => {
		const adapter = hostedAgentAdapters.get(executor);
		if (!adapter) throw new Error(`No hosted agent adapter for ${executor}`);
		const runtime = new AgentRuntime(await adapter.load(), { wait });
		const session = await runtime.openSession(options);
		const snapshot = session.snapshot();
		await session.close();
		const identity = session.identity;
		if (!identity)
			throw new Error(
				"Hosted agent session did not identify its provider and model",
			);
		return {
			thread: { id: snapshot.sessionId, cliVersion: identity.version },
			model: identity.model,
			modelProvider: identity.provider,
			openSession: async () => ({
				runtime,
				session: await runtime.openSession({ ...options, resume: snapshot }),
			}),
		};
	},
	available: cachedExecutorProbe(),
	readBudgets: readExecutorBudgets,
	budgets: cachedExecutorBudgets((policy, env) =>
		readExecutorBudgets(policy, env, undefined, defaultDeps.t3Probe),
	),
	thread: (cwd, executor, model, resume, env, settings, wait, agentSetup) => {
		const binary = laneAgentExecutable(executor);
		if (binary)
			return prepareLaneAgent(
				executor,
				cwd,
				agentSetup?.executable ?? binary,
				model,
				resume,
				env,
				settings,
				{ wait, setupTimeoutMs: agentSetup?.timeoutMs },
			);
		const launch = agentTraits(executor).launch;
		if (!launch)
			throw new Error(`No native session preparation for ${executor}`);
		return launch.openThread({
			cwd,
			model,
			resume,
			executable: agentSetup?.executable,
			timeoutMs: agentSetup?.timeoutMs,
		});
	},
	launch: runLaneProcess,
	writeLaneCredential: writeLaneExternalAgentCredential,
	waitForIdentity: waitForLaneProcessIdentity,
	darkWake: inDarkWake,
	cleanup: (source, destination, evict, refused) =>
		cleanupLaneWorktree(source, destination, undefined, evict, refused, () =>
			createRestorePoint(
				destination,
				basename(dirname(destination)),
				tedixConfigDir(process.env),
			),
		),
	directoryBytes: async (path, seen) => {
		// The walk is synchronous; yield first so a large run folder does not
		// starve the dispatch pass and lease bookkeeping around it.
		await new Promise((resolve) => setImmediate(resolve));
		return diskUsage(path, seen).bytes;
	},
	freeDiskBytes: (path) => {
		const stats = statfsSync(path);
		return Number(stats.bavail) * Number(stats.bsize);
	},
	provision: (source, destination) =>
		provisionLaneWorktree(source, destination),
	refreshRetainedCheckout: refreshRetainedLaneWorktree,
	installDependencies: installLaneDependencies,
	baseCommit: (repo) => gitOutput(repo, ["rev-parse", "HEAD"]),
	evictedWork: evictedLaneWork,
	landedCommits: landedLaneCommits,
	workCommits: mainWorkCommits,
	mainCommits: mainLaneCommits,
	existingCommits: existingLaneCommits,
	landedDeployments,
	unpushedCommits: unpushedLaneCommits,
	canPushRetained: canPushRetainedLane,
	pushRetained: pushRetainedLane,
	verifyExisting: verifyExistingLaneResult,
	verifyRepository: verifyRepositoryLaneResult,
	localBranch: localBranchProof,
	recall: prefixLaneBrief,
};
