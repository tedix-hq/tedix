import { agentTraits } from "./agent-traits";
import { discoverLocalModelServers } from "./local-model-servers";
import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { localBranchProof } from "./lane-local-branch-proof";
import { verifyExistingLaneResult } from "./lane-result-ci-recovery";
import { verifyRepositoryLaneResult } from "./lane-result";
import { existsSync, readdirSync, statfsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { cachedExecutorBudgets, readExecutorBudgets } from "./lane-budget";
import type {
	LocalExecutor,
	ExecutorAvailability,
	RoutingPolicy,
} from "./lane-routing";
import type { NativeModelCatalog } from "./lane-route-pool";
import type { ExecutorBudgets } from "./scheduler-budget";
import {
	hostedAgentAdapters,
	loadT3,
	type T3Adapter,
	type T3ProjectRow,
	type T3Status,
	type T3ThreadRow,
} from "./t3";
import { writeLaneExternalAgentCredential } from "./external-agent-credentials";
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
import { tedixConfigDir } from "./lane-retention-config";
import { createRestorePoint } from "./lane-retention-restore";
import { unpushedLaneCommits } from "./lane-unpushed";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";
import { machineAdmission } from "./scheduler-admission";
import { readRunnerDuties } from "./supervise-runner-records";
import { inDarkWake } from "./dark-wake";
import { runSessionProcess } from "./session-run";
import { reportLaneObservation } from "./lane-run-observations";
import {
	createLaneAttemptControl,
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { readWorkspaceCredentials } from "./credential-store";
import { fileGatewayCooldown } from "./gateway-cooldown";
import { prefixLaneBrief } from "./lane";
import { confirmStoredAccess } from "./login-recovery";
import { collectDispatcherHealth } from "./dispatcher-health";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { evictedLaneWork } from "./lane-worktree-eviction";
import { gitOutput } from "./lane-git";
import {
	refreshRetainedLaneWorktree,
	provisionLaneWorktree,
} from "./lane-worktree";
import { landedDeployments } from "./lane-deployments";
import {
	landedLaneCommits,
	mainWorkCommits,
	mainLaneCommits,
	checkoutRepository,
	existingLaneCommits,
	installLaneDependencies,
	canPushRetainedLane,
	inspectLanePush,
	pushRetainedLane,
} from "./lane-landing";
import { cli } from "./lane-dispatch-calls";

/** When the shared cooldown for this workspace's gateway ends (0: none). */
function gatewayCooldownUntil(workspace: string | undefined): number {
	const url = workspace ? readWorkspaceCredentials(workspace)?.mcpUrl : null;
	return url ? fileGatewayCooldown().read(url) : 0;
}

export interface RunnerDeps {
	/** Whether the runner's folder is a Git repository it can make checkouts of. */
	hasRepository: (folder: string) => boolean;
	/** GitHub owner/name of the runner checkout's origin, when it has one. */
	repository: (folder: string) => Promise<string | undefined>;
	sourceFolders: (env: NodeJS.ProcessEnv) => string[];
	runners: typeof readRunnerDuties;
	health: typeof collectDispatcherHealth;
	cli: typeof cli;
	createHeartbeat: typeof createLaneHeartbeat;
	createAttemptControl: typeof createLaneAttemptControl;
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
	discoverLocalModelServers: typeof discoverLocalModelServers;
	t3Probe: () => Promise<T3Status>;
	t3StopRetainedTurn: NonNullable<T3Adapter["stopRetainedTurn"]>;
	/** The local T3 host's threads and projects, tidied after runs end. */
	t3Threads: {
		list(view?: "archived"): Promise<T3ThreadRow[]>;
		archive: NonNullable<T3Adapter["archiveThread"]>;
		delete(threadId: string): Promise<void>;
		listProjects(): Promise<T3ProjectRow[]>;
		removeProject(projectId: string): Promise<void>;
	};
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
	launch: typeof runSessionProcess;
	writeLaneCredential: typeof writeLaneExternalAgentCredential;
	waitForIdentity: typeof waitForLaneProcessIdentity;
	darkWake: () => boolean | Promise<boolean>;
	provision: (
		source: string,
		destination: string,
		log?: (detail: string) => void,
	) => string | Promise<string>;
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
	inspectPush: typeof inspectLanePush;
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
		evict?: boolean | "terminal" | "completed" | "unconfirmed",
		refused?: (reason: string) => void,
		stopped?: (summary: string) => void,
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
export const defaultDeps: RunnerDeps = {
	machineAdmission: {
		status: (receipt) => machineAdmission().status(receipt),
		reserve: (receipt, continuing) =>
			machineAdmission().reserve(receipt, continuing),
		requestPreemption: (urgent) => machineAdmission().requestPreemption(urgent),
		preemptionFor: (receipt) => machineAdmission().preemptionFor(receipt),
		answerPreemption: (receipt, paused) =>
			machineAdmission().answerPreemption(receipt, paused),
		canResume: (receipt) => machineAdmission().canResume(receipt),
	},
	hasRepository: (folder) =>
		existsSync(join(folder, ".git")) || existsSync(join(folder, "HEAD")),
	repository: checkoutRepository,
	sourceFolders: (env) => {
		const root = join(tedixConfigDir(env), "runner-repos");
		try {
			return readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map(({ name }) => join(root, name))
				.filter((folder) => existsSync(join(folder, ".git")))
				.sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	},
	runners: readRunnerDuties,
	health: collectDispatcherHealth,
	cli,
	createHeartbeat: createLaneHeartbeat,
	createAttemptControl: createLaneAttemptControl,
	createStepSender: createLaneStepSender,
	createInspectionReporter: createLaneInspectionReporter,
	observe: reportLaneObservation,
	confirmLogin: confirmStoredAccess,
	gatewayCooldownUntil,
	devinAvailability,
	discoverLocalModelServers,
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
	t3StopRetainedTurn: async (threadId, turn) => {
		const host = await loadT3();
		return (
			(await host.stopRetainedTurn?.(threadId, turn)) ?? { status: "pending" }
		);
	},
	t3Threads: {
		async list(view) {
			const host = await loadT3();
			if (!host.listThreads)
				throw new Error("This T3 adapter cannot list threads");
			return host.listThreads(view);
		},
		async archive(threadId, turns, claim) {
			const host = await loadT3();
			if (!host.archiveThread)
				throw new Error("This T3 adapter cannot archive threads");
			return host.archiveThread(threadId, turns, claim);
		},
		async delete(threadId) {
			const host = await loadT3();
			if (!host.deleteThread)
				throw new Error("This T3 adapter cannot delete threads");
			await host.deleteThread(threadId);
		},
		async listProjects() {
			const host = await loadT3();
			if (!host.listProjects)
				throw new Error("This T3 adapter cannot list projects");
			return host.listProjects();
		},
		async removeProject(projectId) {
			const host = await loadT3();
			if (!host.removeProject)
				throw new Error("This T3 adapter cannot remove projects");
			await host.removeProject(projectId);
		},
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
	launch: runSessionProcess,
	writeLaneCredential: writeLaneExternalAgentCredential,
	waitForIdentity: waitForLaneProcessIdentity,
	darkWake: inDarkWake,
	cleanup: (source, destination, evict, refused, stopped) =>
		cleanupLaneWorktree(
			source,
			destination,
			undefined,
			evict,
			refused,
			() =>
				createRestorePoint(
					destination,
					basename(dirname(destination)),
					tedixConfigDir(process.env),
				),
			stopped,
		),
	directoryBytes: async (path, seen) =>
		(await diskUsageYielding(path, seen)).bytes,
	freeDiskBytes: (path) => {
		const stats = statfsSync(path);
		return Number(stats.bavail) * Number(stats.bsize);
	},
	provision: (source, destination, log) =>
		provisionLaneWorktree(source, destination, log),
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
	inspectPush: inspectLanePush,
	pushRetained: pushRetainedLane,
	verifyExisting: verifyExistingLaneResult,
	verifyRepository: verifyRepositoryLaneResult,
	localBranch: localBranchProof,
	recall: prefixLaneBrief,
};
