import {
	createDispatcherCall,
	type DispatcherCall,
} from "./lane-dispatch-gateway";
import { LaneResultProof } from "./lane-result-proof";
import { RunnerPlacement } from "./lane-dispatch-policy";
import { RunMaintenance } from "./lane-run-maintenance";
import { reportEventLoopDelay } from "./event-loop-delay";
import { RunnerLog } from "./runner-log";
import { DispatcherRules } from "./lane-dispatch-rules";
import { type ServeOptions } from "./lane-serve-options";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { WorkWaitResultSchema } from "@tedix/api-contract/schemas/work-wait";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import * as z from "zod";
import { antigravityCommand } from "./antigravity-config";
import {
	localExecutors,
	type LocalExecutor,
	type ExecutorAvailability,
} from "./lane-routing";
import type { AttemptQuotaSample, ExecutorBudgets } from "./scheduler-budget";
import {
	cachedExecutorProbe,
	probeExecutorVersion,
} from "./lane-executor-probe";
import { cachedExecutorPreflight } from "./lane-executor-preflight";
import { devinAvailability } from "./devin-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import { type LocalDispatcherHealth } from "./dispatcher-health";
import {
	readDispatcherIdentityApprovals,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import { type UnavailableRunner } from "./lane-idle";
import { warmLaneReceipts } from "./lane-receipt-io";
import type { Receipt } from "./lane-receipts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { serialCalls } from "./lane-dispatch-calls";
import { type RunnerDeps, defaultDeps } from "./runner-deps";
import { RunnerToolChoice } from "./runner-placement";
import { RunnerOffers } from "./runner-offers";
import { RunnerLeases } from "./runner-leases";
import { createSessionRegistration } from "./runner-session-registration";
import { RunnerSettlement } from "./runner-settlement";
import { settlementKey } from "./runner-settlement-helpers";
import { RunnerAdmission } from "./runner-admission";
import { createLaneStorage } from "./lane-storage";
import { extendAttemptCheckout } from "./attempt-checkout";
import { tedixConfigDir } from "./lane-retention-config";
import { createLaneRecovery } from "./lane-recovery";
import { createLaneServeLifecycle } from "./lane-serve-lifecycle";
import { runDispatchPass, tickGatewayHost } from "./runner-tick";
import { readGatewayState } from "./tick-gateway-reads";
import { leftToProjectRunner } from "./runner-placement-filters";
import type { MissingSessionReads } from "./tick-receipt-eligibility";
import { startRequestedWork, startWaitingRun } from "./runner-request";
import { runnerServes, wakeRunner } from "./runner-reassignment";
import { prepareAndRun } from "./runner-run";
import {
	acceptedProject,
	holdFailedItem,
	holdRecheck,
	needsProjectFolder,
	notePassProgress,
	pollRevisionSkip,
} from "./runner-dispatch-poll";
import {
	captureIdentityLater,
	createRunnerExecution,
	finishPreparation,
} from "./runner-execution";
import {
	readBudgets,
	recordLimit,
	recordTurnRefusal,
	recordUnpushedCommits,
	reportThroughput,
	saveBudgets,
} from "./runner-reporting";

type RunnerExecution = ReturnType<typeof createRunnerExecution>;

/** Owns the per-runner state and wires the dispatch and execution stages together. */
export class WorkRunner {
	private static antigravityPathLogged = false;

	private readonly lifecycle: ReturnType<typeof createLaneServeLifecycle>;
	private lifecycleHost() {
		return {
			running: this.running,
			settlements: this.settlements,
			leases: this.leases,
			options: this.options,
			log: this.log,
			deps: this.deps,
			identityReads: this.identityReads,
			maintenance: this.maintenance,
		};
	}
	get stopping() {
		return this.lifecycle.stopping;
	}

	readonly recovery: ReturnType<typeof createLaneRecovery>;
	private recoveryHost() {
		const runner = this;
		return {
			log: this.log,
			get budgets() {
				return runner.budgets;
			},
			call: this.call,
			admission: this.admission,
			offers: this.offers,
			running: this.running,
			deps: this.deps,
			leases: this.leases,
			save: this.save.bind(this),
			path: this.path.bind(this),
			maintenance: this.maintenance,
			recordTurnRefusal: this.recordTurnRefusal.bind(this),
			recordUnpushedCommits: this.recordUnpushedCommits.bind(this),
			settlement: this.settlement,
			proof: this.proof,
			get stopping() {
				return runner.stopping;
			},
			availability: this.availability,
			preparing: this.preparing,
			directory: this.directory,
			refusedBridges: this.leases.refusedBridges,
			settlementChecked: this.settlementChecked,
			queue: this.queue,
			options: this.options,
		};
	}

	private readonly storage: ReturnType<typeof createLaneStorage>;
	private storageHost() {
		return {
			options: this.options,
			deps: this.deps,
			ownerEnv: this.ownerEnv,
			directory: this.directory,
			receipts: this.receipts,
			log: this.log,
			releasedAttempts: this.releasedAttempts,
			maintenance: this.maintenance,
		};
	}

	readonly running = new Map<string, Promise<void>>();
	private readonly identityReads = new Set<Promise<void>>();
	readonly preparing = new Set<string>();
	/** Runs waiting for a cleanup of their Work's retained run folder. */
	readonly awaitingCleanup = new Set<string>();
	readonly events: RunnerLog;
	readonly log: RunnerLog["log"];
	readonly rules: DispatcherRules;
	readonly proof: LaneResultProof;
	readonly call: DispatcherCall;
	readonly receipts = new Map<string, { stamp: string; row: Receipt }>();
	/** Missing checkouts already logged, by Attempt and path, once per loss. */
	readonly reportedMissingCheckouts = new Set<string>();
	readonly releasedAttempts = new Map<string, Receipt>();
	readonly maintenance: RunMaintenance;
	reconciliationCursor = 0;
	readonly settlementChecked = new Set<string>();
	// Active runs share this queue with pickup and settlement. Bound the number
	// of concurrent gateway calls even when the dispatcher is at full load.
	readonly queue = serialCalls(() =>
		Math.min(16, Math.max(3, Math.ceil(this.running.size / 4))),
	);
	proposalsSweptAt = 0;
	ticking = false;
	readonly delegationRequests = new Map<string, string>();
	/** When a still-waiting item or orphan may next cost a per-item read. */
	readonly recheckAfter = new Map<string, number>();
	/** Readiness of retained runs whose session is gone, reused until its time. */
	readonly missingSessionReads: MissingSessionReads = new Map();
	/** Work revisions whose owner delegation comment was already read. */
	readonly delegated = new Set<string>();
	unavailable = new Map<LocalExecutor, UnavailableRunner>();
	readonly identityApprovals: Record<string, string>;
	peerIdentityApprovals: Record<string, string> = {};
	identityRecheckAt = 0;
	readonly registerSession: ReturnType<typeof createSessionRegistration>;
	health: LocalDispatcherHealth[] = [];
	healthCheckedAt = 0;
	/** Set once this process read runner health and every agent's availability. */
	gatewayStateRead = false;
	private gatewayRead?: Promise<boolean>;
	readonly takeoverOffset = new Map<LocalExecutor, number>();
	takeoverCheckedAt = 0;
	/** Since when this runner's own tool could not take Work it was given. */
	ownToolUnavailableSince?: number;
	/** When a failed move of one Work revision to another tool may be tried again. */
	readonly failoverRetryAt = new Map<string, number>();
	readonly routedReassignmentHolds = new Map<
		string,
		{ reason: string; retryAt: number }
	>();
	/**
	 * The Runner choice comment this runner last posted for each Work Item. A
	 * pick that keeps the assigned tool launches in the same pass, from a Work
	 * read taken before the comment existed.
	 */
	readonly postedChoices = new Map<
		string,
		Pick<WorkItemComment, "body" | "createdAt"> & {
			note?: string;
			version?: number;
		}
	>();
	readonly revisionSkips = new Map<
		string,
		{ version: number; reason: string }
	>();
	readonly routedSelections = new Map<string, string>();
	/** Executors whose slow version probe was already logged. */
	readonly slowProbes = new Set<LocalExecutor>();
	previousSkips = new Map<string, DispatcherSkipObservation>();
	coordinatorSample = {
		at: 0,
		skips: new Map<string, DispatcherSkipObservation>(),
		complete: false,
	};
	readonly workWaits = new Map<
		string,
		{
			result?: z.infer<typeof WorkWaitResultSchema>;
			error?: unknown;
		}
	>();
	readonly ownerEnv = laneChildEnv();
	readonly deps: RunnerDeps;
	private preflight: ReturnType<typeof cachedExecutorPreflight>;
	private readonly execution: RunnerExecution;
	readonly watchLease: RunnerExecution["watchLease"];
	private readonly startedAt = Date.now();
	readonly sendSteps: RunnerExecution["sendSteps"];
	readonly pollMessages: RunnerExecution["pollMessages"];
	readonly reportInspection: RunnerExecution["reportInspection"];
	readonly routing: RunnerPlacement;
	get policy() {
		return this.routing.policy;
	}
	get organizationPolicy() {
		return this.routing.organizationPolicy;
	}
	get isCoordinated(): boolean {
		return (
			this.options.coordinated ||
			this.organizationPolicy?.policy.coordinated === true
		);
	}
	budgets: ExecutorBudgets = {};
	readonly attemptQuota = new Map<string, AttemptQuotaSample[]>();
	readonly configuredProbes = cachedExecutorProbe<string>(probeExecutorVersion);
	readonly availability = Object.fromEntries(
		localExecutors.map((key) => [key, { available: true }]),
	) as Record<LocalExecutor, ExecutorAvailability>;
	constructor(
		readonly options: ServeOptions,
		readonly directory: string,
		deps: Partial<RunnerDeps> = {},
	) {
		this.deps = { ...defaultDeps, ...deps };
		this.events = new RunnerLog(directory, options.scope);
		this.log = this.events.log.bind(this.events);
		this.call = createDispatcherCall({
			scope: options.scope,
			ownerEnv: this.ownerEnv,
			deps: this.deps,
			running: this.running,
			queue: this.queue,
			cooldownUntil: () => this.cooldownUntil(),
			notePassProgress: () => this.notePassProgress(),
			log: this.log,
		});
		this.proof = new LaneResultProof(this.call, this.log);
		this.maintenance = new RunMaintenance(
			directory,
			options,
			this.deps,
			this.log,
			{
				running: this.running,
				preparing: this.preparing,
				stopping: () => this.stopping,
				scanReceipts: () => this.scanReceipts(),
				forgetReceipt: (name) => this.receipts.delete(name),
				completedAndLanded: async (source, itemId, fetch) => {
					const commits = await this.deps.workCommits(
						source,
						itemId,
						undefined,
						{ fetch },
					);
					if (!commits.length) return false;
					const { workItem } = await this.call<{
						workItem?: { id: string; disposition: string };
					}>(["work", "get", itemId, "--input", "{}"]);
					return (
						workItem?.id === itemId && workItem.disposition === "completed"
					);
				},
			},
		);
		this.rules = new DispatcherRules(
			directory,
			() => options.rules ?? this.organizationPolicy?.policy.rules,
			this.call,
			this.log,
		);
		const antigravity = antigravityCommand();
		if (antigravity && !WorkRunner.antigravityPathLogged) {
			WorkRunner.antigravityPathLogged = true;
			this.log("antigravity-path-resolved", undefined, antigravity);
		}
		this.identityApprovals = readDispatcherIdentityApprovals(directory);
		const runner = this;
		this.registerSession = createSessionRegistration({
			call: this.call,
			directory,
			identityApproval: this.identityApproval.bind(this),
			identityApprovals: this.identityApprovals,
			set identityRecheckAt(value: number) {
				runner.identityRecheckAt = value;
			},
			log: this.log,
			get policy() {
				return runner.policy;
			},
			save: this.save.bind(this),
		});
		this.preflight = cachedExecutorPreflight(
			options.repo,
			(executor, reason) =>
				this.log(
					"executor-preflight-failed",
					undefined,
					`${executor}: ${reason}`,
				),
			deps.preflight,
			(output) =>
				this.log(
					"codex-doctor-invalid-report",
					undefined,
					JSON.stringify(output),
				),
		);
		this.execution = createRunnerExecution(
			options.scope,
			this.ownerEnv,
			this.deps,
			deps,
		);
		this.watchLease = this.execution.watchLease;
		this.deps.writeLaneCredential = this.execution.writeLaneCredential;
		this.pollMessages = this.execution.pollMessages;
		this.sendSteps = this.execution.sendSteps;
		this.reportInspection = this.execution.reportInspection;
		this.routing = new RunnerPlacement(
			directory,
			options,
			this.log,
			(availableModels) =>
				this.call([
					"work",
					"runner-policy-get",
					"--input",
					JSON.stringify({
						availableModels,
						includeTemporaryPaceLead: true,
						includeLimits: true,
					}),
				]),
			this.deps,
			this.availability,
			() => this.offers.tediStatus(),
		);
		this.offers = new RunnerOffers(this.offersHost());
		this.availability.tedi = this.offers.tediStatus();
		this.budgets = readBudgets(directory);
		this.leases = new RunnerLeases({
			startedAt: this.startedAt,
			waitingResumes: () => this.deps.machineAdmission.waitingResumes(),
			directory,
			receipts: this.receipts,
			settlements: this.settlements,
			settlementKey,
			running: this.running,
			preparing: this.preparing,
			latestAttempt: this.execution.latestAttempt,
			archiveEndedRun: (row, attempt) =>
				this.recovery.archiveEndedRun(row, attempt),
			reconcileUsage: (row) => this.recovery.reconcileUsage(row),
			recordUnpushedCommits: (row) => this.recordUnpushedCommits(row),
			renewLease: this.execution.renewLease,
			log: this.log,
			save: this.save.bind(this),
			path: this.path.bind(this),
			maintenance: this.maintenance,
			watchLease: this.watchLease,
			renewQueuedPush: (row) => this.settlement.renewQueuedPush(row),
			extendCheckout: extendAttemptCheckout.bind(
				undefined,
				tedixConfigDir(this.ownerEnv),
			),
		});
		this.settlement = new RunnerSettlement(this.settlementHost());
		this.admission = new RunnerAdmission(this.admissionHost());
		this.placement = new RunnerToolChoice(this.placementHost());
		this.storage = createLaneStorage(this.storageHost());
		this.recovery = createLaneRecovery(this.recoveryHost());
		this.lifecycle = createLaneServeLifecycle(this.lifecycleHost());
	}
	stop = (preserveBridges?: boolean) => {
		return this.lifecycle.stop(preserveBridges);
	};
	get admissionClosed() {
		return this.lifecycle.admissionClosed;
	}
	get hasActiveRuns() {
		return this.lifecycle.hasActiveRuns;
	}
	canRestart(version: string | undefined, requested: boolean): boolean {
		return this.lifecycle.canRestart(version, requested);
	}
	captureIdentityLater(
		path: string,
		receipt: Receipt,
		pid: number,
		repo: string,
	) {
		captureIdentityLater(this, this.identityReads, path, receipt, pid, repo);
	}
	saveBudgets() {
		saveBudgets(this);
	}
	recordLimit(
		executor: LocalExecutor,
		message: string,
		backoffKind?: "preparation" | "auth",
		hostProvider?: string,
		limitMessages?: string[],
	) {
		return recordLimit(
			this,
			executor,
			message,
			backoffKind,
			hostProvider,
			limitMessages,
		);
	}

	recordTurnRefusal(
		executor: LocalExecutor,
		message: string,
		providerFailure?: string,
		hostProvider?: string,
		limitMessages?: string[],
	) {
		return recordTurnRefusal(
			this,
			executor,
			message,
			providerFailure,
			hostProvider,
			limitMessages,
		);
	}

	reportThroughput(signal: AbortSignal) {
		reportThroughput(this, signal);
		reportEventLoopDelay(this.log, () => this.running.size, signal);
	}
	logSkipped(item: DispatchItem, reason: string) {
		this.log("skipped", item.id, reason, undefined, item.version);
	}
	readonly admission: RunnerAdmission;
	private admissionHost() {
		const runner = this;
		return {
			log: this.log,
			get policy() {
				return runner.policy;
			},
			budgets: this.budgets,
			availability: this.availability,
			identityApproval: this.identityApproval.bind(this),
			get unavailable() {
				return runner.unavailable;
			},
			deps: this.deps,
			directory: this.directory,
			get admissionClosed() {
				return runner.admissionClosed;
			},
			maintenance: this.maintenance,
			awaitingCleanup: this.awaitingCleanup,
			get stopping() {
				return runner.stopping;
			},
			path: this.path.bind(this),
			events: this.events,
			preparing: this.preparing,
			prepareAndRun: prepareAndRun.bind(undefined, this),
			finishPreparation: this.finishPreparation.bind(this),
			call: this.call,
			ownerEnv: this.ownerEnv,
			save: this.save.bind(this),
		};
	}

	itemFailureHolds = new Map<string, number>();
	holdFailedItem(key: string, until: number) {
		holdFailedItem(this.itemFailureHolds, key, until);
	}
	holdRecheck(key: string, until?: number) {
		holdRecheck(this.recheckAfter, key, until);
	}
	sourceFor(required: string) {
		return this.storage.sourceFor(required);
	}
	availableRepository(item: DispatchItem) {
		return this.storage.availableRepository(item);
	}
	acceptedProject() {
		return acceptedProject(
			this.options.project,
			this.storage.registeredSources,
		);
	}
	pollRevisionSkip(item: DispatchItem) {
		return pollRevisionSkip(this, item);
	}
	path(item: Pick<DispatchItem, "id" | "version">) {
		return this.storage.path(item);
	}
	readonly leases: RunnerLeases;
	private receiptsRead?: Promise<void>;
	/** Reads the retained receipts once, before the first scan needs them. */
	readReceipts() {
		return (this.receiptsRead ??= warmLaneReceipts(
			this.directory,
			this.receipts,
		).catch(() => {
			// The scan reads what is missing and reports what it cannot read.
		}));
	}
	scanReceipts() {
		return this.storage.scanReceipts();
	}
	save(path: string, receipt: Receipt) {
		return this.storage.save(path, receipt);
	}
	finishPreparation(itemId: string) {
		finishPreparation(this.preparing, itemId);
	}
	notePassProgress() {
		notePassProgress(this);
	}
	cooldownUntil() {
		return this.lifecycle.cooldownUntil();
	}
	checkPolicyChange() {
		if (!this.stopping && this.cooldownUntil() <= Date.now())
			return this.routing.checkPolicy(this.ownerEnv, true);
	}
	nextTickDelayMs(now = Date.now()) {
		return this.lifecycle.nextTickDelayMs(now);
	}
	tick() {
		return runDispatchPass(this);
	}
	/** One read at a time, shared by the pass and by an early start. */
	readGatewayState(): Promise<boolean> {
		return (this.gatewayRead ??= readGatewayState(tickGatewayHost(this))
			.then((read) => {
				this.gatewayStateRead ||= read;
				return read;
			})
			.finally(() => {
				this.gatewayRead = undefined;
			}));
	}
	/**
	 * Starts the Work Item a person asked for in chat when its request arrives,
	 * also in the middle of a pass, and without waiting in the call queue. An
	 * item this runner already knows, or may not take now, is left to the pass.
	 * On shutdown or update, return false so the request stays in the folder
	 * for the replacement runner.
	 */
	startWaiting(): Promise<void> {
		return startWaitingRun(this);
	}

	startRequested(workItemId: string): Promise<boolean> {
		return startRequestedWork(this, workItemId);
	}
	pendingDevinProbe?: Promise<Awaited<ReturnType<typeof devinAvailability>>>;
	devinProbe?: {
		at: number;
		result: Awaited<ReturnType<typeof devinAvailability>>;
	};
	identityApproval(executor: string) {
		return (
			this.identityApprovals[executor] ?? this.peerIdentityApprovals[executor]
		);
	}

	private reviewExcludedLane(item: DispatchItem) {
		const differentModel =
			this.organizationPolicy?.policy.checks?.differentModel ??
			defaultRunnerChecks.differentModel;
		return differentModel ? item.metadata?.reviewExcludedLane : undefined;
	}
	readonly offers: RunnerOffers;
	private offersHost() {
		const runner = this;
		return {
			get policy() {
				return runner.policy;
			},
			reviewExcludedLane: this.reviewExcludedLane.bind(this),
			availability: this.availability,
			identityApproval: this.identityApproval.bind(this),
			ownerEnv: this.ownerEnv,
			deps: this.deps,
			options: this.options,
			get budgets() {
				return runner.budgets;
			},
			attemptQuota: this.attemptQuota,
			get organizationPolicy() {
				return runner.organizationPolicy;
			},
			directory: this.directory,
			preflight: this.preflight,
			log: this.log,
		};
	}
	readonly placement: RunnerToolChoice;
	private placementHost() {
		const runner = this;
		return {
			get policy() {
				return runner.policy;
			},
			offers: this.offers,
			options: this.options,
			deps: this.deps,
			ownerEnv: this.ownerEnv,
			directory: this.directory,
			hasToolCapacity: this.admission.hasToolCapacity.bind(this.admission),
			budgets: this.budgets,
			call: this.call,
			log: this.log,
			wakeRunner: wakeRunner.bind(undefined, this),
			postedChoices: this.postedChoices,
			availability: this.availability,
			serves: runnerServes.bind(undefined, this),
		};
	}
	recordUnpushedCommits(receipt: Receipt) {
		return recordUnpushedCommits(this, receipt);
	}
	needsProjectFolder(item: DispatchItem): string | undefined {
		return needsProjectFolder(this, item);
	}
	leftToProjectRunner(item: DispatchItem): string | undefined {
		return leftToProjectRunner(this, item);
	}
	private recoverUndeclaredResult(receipt: Receipt) {
		return this.recovery.recoverUndeclaredResult(receipt);
	}
	readonly settlement: RunnerSettlement;
	private settlementHost() {
		return {
			call: this.call,
			leases: this.leases,
			settlements: this.settlements,
			log: this.log,
			deps: this.deps,
			directory: this.directory,
			save: this.save.bind(this),
			recoverUndeclaredResult: this.recoverUndeclaredResult.bind(this),
			proof: this.proof,
			options: this.options,
			ownerEnv: this.ownerEnv,
			recordUnpushedCommits: this.recordUnpushedCommits.bind(this),
			offers: this.offers,
			path: this.path.bind(this),
		};
	}
	private readonly settlements = new Map<string, Promise<void>>();
	drain(deadlineMs = Number.POSITIVE_INFINITY): Promise<boolean> {
		return this.lifecycle.drain(deadlineMs);
	}
	inFlight(): string[] {
		return this.lifecycle.inFlight();
	}
}
