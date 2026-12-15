import {
	createDispatcherCall,
	type DispatcherCall,
	pollWorkReads,
} from "./lane-dispatch-gateway";
import { LaneResultProof } from "./lane-result-proof";
import { RunnerPlacement } from "./lane-dispatch-policy";
import { RunMaintenance } from "./lane-run-maintenance";
import { RunnerLog } from "./runner-log";
import { DispatcherRules } from "./lane-dispatch-rules";
import { type ServeOptions } from "./lane-serve-options";
import { agentTraits } from "./agent-traits";
import { openCodingAttemptLocalRelay } from "./coding-attempt-local-relay";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	WorkItemWaitCursorSchema as WorkWaitCursorSchema,
	WorkWaitResultSchema,
} from "@tedix/api-contract/schemas/work-wait";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import {
	laneWaitResponse,
	laneWaitTerminal,
	type LaneWait,
} from "./lane-result";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { antigravityCommand } from "./antigravity-config";
import { requestLocalDispatch } from "./lane-dispatch-wake";
import {
	policyExecutors,
	localExecutors,
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_PERMISSION_FAILURE_NOTE,
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
	type LocalExecutor,
	type ExecutorAvailability,
} from "./lane-routing";
import { routeLocalWork } from "./scheduler-placement";
import {
	executorBackoff,
	type AttemptQuotaSample,
	type ExecutorBudgets,
} from "./scheduler-pacing";
import { loadT3 } from "./t3";
import {
	cachedExecutorProbe,
	probeExecutorVersion,
} from "./lane-executor-probe";
import { runnerOnMenu } from "./runner-policy-client";
import { cachedExecutorPreflight } from "./lane-executor-preflight";
import { AgentRuntime } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { AgentTurnUnconfirmedError } from "./lane-session";
import { type LaneAgent } from "./lane-agent";
import { devinAvailability } from "./devin-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import type { MachineRunReservation } from "./scheduler-admission";
import { runnersForWork } from "./supervise-runner-records";
import { RUNNER_STOP_DRAIN_MS } from "./supervise-runners";
import { newerInstalledVersion } from "./update";
import { closeAcpLaneState, type AcpLaneState } from "./acp-lane-session";
import {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { childLaneWorker, createLeaseWatch } from "./lane-leases";
import { machineToolsIdentity } from "./machine-tools-identity";
import { type LaneProviderRequestBridge } from "./lane-provider-requests";
import { createRunStepLog } from "./lane-steps";
import { readWorkspaceCredentials } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { CliReadError } from "./hooks/hook-io";
import { acquireCredentialLock } from "./credential-lock";
import { storedLoginHealth } from "./stored-login-health";
import {
	loginRecoveryKey,
	readLoginRecovery,
	saveLoginRecovery,
} from "./login-recovery";
import {
	readDispatcherIdentityApprovals,
	recordDispatcherIdentityApprovals,
	recordT3Name,
	recordT3Problem,
	recordDispatcherSkips,
	type DispatcherSkipObservation,
	recordDispatcherNextCheck,
	type LocalDispatcherHealth,
} from "./dispatcher-health";
import { type UnavailableRunner } from "./lane-idle";
import {
	type WorkAttempt,
	RestartResumeFallback,
	RestartSessionLost,
	runnerFailure,
	type Receipt,
	notBeforeRetryAt,
	admissionRetryAt,
	hasLandedUnverifiedResult,
	readReceipt,
	hasSettledOutcome,
	retainsInterruptedWork,
	isSettlementOutcome,
	type OpenCodeTerminalEvidence,
	attemptEnded,
	orphanStopNote,
} from "./lane-receipts";
import {
	type PollWorkReads,
	type DispatchItem,
	dispatchPlan,
	coordinatorSkip,
	requiredRepository,
	assignedExecutor,
	isLocalAssignment,
	leaseMayBeLive,
	revisionDispatchSkip,
	dispatchSkip,
	FAILOVER_WAIT_MS,
	keepsItsTool,
	unavailableDetail,
	OWNER_HOLD,
	laneDelegationRequest,
	laneHoldRequest,
	proposedAcceptance,
} from "./lane-dispatch-skips";
import {
	REQUEST_READ_ATTEMPTS,
	requestedRun,
	serialCalls,
	READ_CEILING_MS,
	latestLeaseAttempt,
} from "./lane-dispatch-calls";
import { type RunnerDeps, defaultDeps } from "./runner-deps";
import {
	alive,
	checkoutProgress,
	retainedCheckout,
	evictedLaneRef,
} from "./lane-worktree";
import { RunnerToolChoice } from "./runner-placement";
import { RunnerOffers } from "./runner-offers";
import { RunnerLeases, leaseWritesStopped } from "./runner-leases";
import { RunnerSettlement } from "./runner-settlement";
import { settlementKey } from "./runner-settlement-helpers";
import {
	RunnerAdmission,
	WorkRevisedDuringPreparationError,
	RunnerStoppingError,
} from "./runner-admission";
import { createLaneStorage } from "./lane-storage";
import { createLaneRecovery } from "./lane-recovery";
import {
	createLaneServeLifecycle,
	runServeLifecycle,
} from "./lane-serve-lifecycle";
import { readGatewayState } from "./tick-gateway-reads";
import { takeOverRetainedRuns } from "./tick-takeover";
import { admitListedWork, RunnerIdentityApprovalError } from "./tick-admission";
import { deliverRetainedRecords } from "./tick-delivery";
import { selectProviderRoute } from "./run-provider-route";
import { prepareRunCheckout } from "./run-checkout";
import { launchRunAgent } from "./run-agent-launch";
import { steerRun } from "./run-steering";
import { settleRun } from "./run-settlement";

/**
 * How long a per-item answer that kept the item waiting stands before the
 * dispatcher reads that item again. Every lane shares one login's gateway
 * budget, so a wait that cannot end this pass must not cost a read each pass.
 */
const HELD_ITEM_RECHECK_MS = 5 * 60_000;
/** A deferred wait with no declared recheck time is revisited after this delay. */
const DEFERRED_RETRY_MS = 60 * 60_000;

/** The candidate and receipt a run is prepared from. */
export type PreparedRunInput = {
	candidate: DispatchItem;
	reservation: MachineRunReservation;
	previous?: Receipt;
	adopt?: WorkAttempt;
	reads?: PollWorkReads;
	path: string;
	adopted: Receipt | undefined;
	pendingTurnEnd: Receipt["pendingTurnEnd"];
	savedResult: boolean;
	interrupted: Receipt | undefined;
	receipt: Receipt;
};

/** Run state the preparation stages, error handling and cleanup share. */
export type PreparedRunState = {
	restoringSession: boolean;
	admitted: boolean;
	/** Keeps an adopted Attempt's lease alive until the run's own watch starts. */
	adoptedLease?: () => void;
	admissionSent: boolean;
	preflightPaused: boolean;
	turnEndDeferred: boolean;
	childFinished: boolean;
	recordingCommits?: Promise<void>;
	lease?: ReturnType<WorkRunner["watchLease"]>;
	killTimer?: ReturnType<typeof setTimeout>;
	stepLog?: ReturnType<typeof createRunStepLog>;
	nativeAgent?: LaneAgent;
	ownKeyRelay?: ReturnType<typeof openCodingAttemptLocalRelay>;
	acp: AcpLaneState;
	providerRequests?: LaneProviderRequestBridge;
	stepTimer?: ReturnType<typeof setInterval>;
	stopKillTimer?: ReturnType<typeof setTimeout>;
	failureStep: string;
	sessionRecovery?: string;
	/** The agent stayed unavailable before admission; the lane waits until then. */
	agentUnavailableUntil?: number;
};

export class WorkRunner {
	private static antigravityPathLogged = false;

	private readonly lifecycle: ReturnType<typeof createLaneServeLifecycle>;
	private lifecycleHost() {
		return {
			bridgedLeases: this.bridgedLeases,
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
	private get stopping() {
		return this.lifecycle.stopping;
	}

	private readonly recovery: ReturnType<typeof createLaneRecovery>;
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
			refusedBridges: this.refusedBridges,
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

	private running = new Map<string, Promise<void>>();
	private identityReads = new Set<Promise<void>>();
	private preparing = new Set<string>();
	/** Runs waiting for a cleanup of their Work's retained run folder. */
	private awaitingCleanup = new Set<string>();
	private readonly events: RunnerLog;
	private readonly log: RunnerLog["log"];
	private readonly rules: DispatcherRules;
	private readonly proof: LaneResultProof;
	private readonly call: DispatcherCall;
	private receipts = new Map<string, { stamp: string; row: Receipt }>();
	/** Missing checkouts already logged, by Attempt and path, once per loss. */
	private reportedMissingCheckouts = new Set<string>();
	private releasedAttempts = new Map<string, Receipt>();
	private readonly maintenance: RunMaintenance;
	private reconciliationCursor = 0;
	private settlementChecked = new Set<string>();
	// Active runs share this queue with pickup and settlement. Bound the number
	// of concurrent gateway calls even when the dispatcher is at full load.
	private queue = serialCalls(() =>
		Math.min(16, Math.max(3, Math.ceil(this.running.size / 4))),
	);
	private proposalsSweptAt = 0;
	private ticking = false;
	private delegationRequests = new Map<string, string>();
	/** When a still-waiting item or orphan may next cost a per-item read. */
	private recheckAfter = new Map<string, number>();
	/** Work revisions whose owner delegation comment was already read. */
	private delegated = new Set<string>();
	private unavailable = new Map<LocalExecutor, UnavailableRunner>();
	private identityApprovals: Record<string, string>;
	private peerIdentityApprovals: Record<string, string> = {};
	private identityRecheckAt = 0;
	private identityRegistration = new Map<
		string,
		ReturnType<typeof serialCalls>
	>();
	private health: LocalDispatcherHealth[] = [];
	private healthCheckedAt = 0;
	private takeoverOffset = new Map<LocalExecutor, number>();
	private takeoverCheckedAt = 0;
	/** Since when this runner's own tool could not take Work it was given. */
	private ownToolUnavailableSince?: number;
	/** When a failed move of one Work revision to another tool may be tried again. */
	private failoverRetryAt = new Map<string, number>();
	private routedReassignmentHolds = new Map<
		string,
		{ reason: string; retryAt: number }
	>();
	/**
	 * The Runner choice comment this runner last posted for each Work Item. A
	 * pick that keeps the assigned tool launches in the same pass, from a Work
	 * read taken before the comment existed.
	 */
	private postedChoices = new Map<
		string,
		Pick<WorkItemComment, "body" | "createdAt"> & {
			note?: string;
			version?: number;
		}
	>();
	private revisionSkips = new Map<
		string,
		{ version: number; reason: string }
	>();
	private routedSelections = new Map<string, string>();
	/** Executors whose slow version probe was already logged. */
	private slowProbes = new Set<LocalExecutor>();
	private previousSkips = new Map<string, DispatcherSkipObservation>();
	private coordinatorSample = {
		at: 0,
		skips: new Map<string, DispatcherSkipObservation>(),
		complete: false,
	};
	private readonly workWaits = new Map<
		string,
		{
			result?: z.infer<typeof WorkWaitResultSchema>;
			error?: unknown;
		}
	>();
	private ownerEnv = laneChildEnv();
	private deps: RunnerDeps;
	private preflight: ReturnType<typeof cachedExecutorPreflight>;
	private renewLease: ReturnType<typeof createLaneHeartbeat>;
	private latestAttempt: ReturnType<typeof latestLeaseAttempt>;
	private watchLease: ReturnType<typeof createLeaseWatch>;
	private readonly startedAt = Date.now();
	/** Lease renewals for runs a previous runner left, by Attempt ID. */
	private bridgedLeases = new Map<string, () => void>();
	private refusedBridges = new Set<string>();
	private sendSteps: ReturnType<typeof createLaneStepSender>;
	private pollMessages: ReturnType<typeof createLaneStepSender>;
	private reportInspection: ReturnType<typeof createLaneInspectionReporter>;
	private readonly routing: RunnerPlacement;
	private get policy() {
		return this.routing.policy;
	}
	private get organizationPolicy() {
		return this.routing.organizationPolicy;
	}
	private get isCoordinated(): boolean {
		return (
			this.options.coordinated ||
			this.organizationPolicy?.policy.coordinated === true
		);
	}
	private budgets: ExecutorBudgets = {};
	private attemptQuota = new Map<string, AttemptQuotaSample[]>();
	private configuredProbes = cachedExecutorProbe<string>(probeExecutorVersion);
	private availability = Object.fromEntries(
		localExecutors.map((key) => [key, { available: true }]),
	) as Record<LocalExecutor, ExecutorAvailability>;
	constructor(
		private options: ServeOptions,
		private directory: string,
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
		this.preflight = cachedExecutorPreflight(
			options.repo,
			(executor, reason) =>
				this.log(
					"executor-preflight-failed",
					undefined,
					`${executor}: ${reason}`,
				),
			deps.preflight,
		);
		this.renewLease = this.deps.createHeartbeat(options.scope);
		this.latestAttempt = latestLeaseAttempt(
			options.scope,
			this.ownerEnv,
			this.deps.cli,
		);
		const worker = deps.createHeartbeat
			? undefined
			: childLaneWorker(options.scope, this.ownerEnv);
		this.watchLease = worker
			? worker.watch
			: createLeaseWatch(
					this.renewLease,
					this.latestAttempt,
					this.deps.darkWake,
					deps.leaseTiming,
				);
		// Steps and inspection answers leave this busy process with the leases.
		this.pollMessages = this.deps.createStepSender(options.scope);
		this.sendSteps =
			worker && !deps.createStepSender ? worker.sendSteps : this.pollMessages;
		this.reportInspection =
			worker && !deps.createInspectionReporter
				? worker.reportInspection
				: this.deps.createInspectionReporter(options.scope);
		this.routing = new RunnerPlacement(
			directory,
			options,
			this.log,
			() => this.call(["work", "runner-policy-get"]),
			this.deps,
			this.availability,
			() => this.offers.tediStatus(),
		);
		this.offers = new RunnerOffers(this.offersHost());
		this.availability.tedi = this.offers.tediStatus();
		const budgetPath = join(directory, "budgets.state");
		if (existsSync(budgetPath))
			this.budgets = JSON.parse(readFileSync(budgetPath, "utf8"));
		this.leases = new RunnerLeases(this.leasesHost());
		this.settlement = new RunnerSettlement(this.settlementHost());
		this.admission = new RunnerAdmission(this.admissionHost());
		this.placement = new RunnerToolChoice(this.placementHost());
		this.storage = createLaneStorage(this.storageHost());
		this.recovery = createLaneRecovery(this.recoveryHost());
		this.lifecycle = createLaneServeLifecycle(this.lifecycleHost());
	}
	stop = () => {
		return this.lifecycle.stop();
	};
	private get admissionClosed() {
		return this.lifecycle.admissionClosed;
	}
	get hasActiveRuns() {
		return this.lifecycle.hasActiveRuns;
	}
	canRestart(version: string | undefined, requested: boolean): boolean {
		return this.lifecycle.canRestart(version, requested);
	}
	/**
	 * A spawn can be reported before exec shows the session in argv on a busy
	 * host. Without an identity the run could never be stopped as an orphan,
	 * so keep reading it briefly.
	 */
	private captureIdentityLater(
		path: string,
		receipt: Receipt,
		pid: number,
		repo: string,
	) {
		const task = this.deps
			.waitForIdentity(pid, receipt.session!, repo)
			.then((identity) => {
				if (receipt.pid !== pid || receipt.processIdentity || !alive(pid))
					return;
				receipt.processIdentity = identity;
				if (receipt.processIdentity) this.save(path, receipt);
				else
					this.log(
						"identity-unrecorded",
						receipt.itemId,
						`Process ${pid} never showed its session; it cannot be stopped as an orphan`,
					);
			})
			.finally(() => {
				this.identityReads.delete(task);
			});
		this.identityReads.add(task);
	}
	private saveBudgets() {
		const path = join(this.directory, "budgets.state");
		writeFileSync(`${path}.tmp`, JSON.stringify(this.budgets), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
		this.offers.reportProviderAllowances();
	}
	private recordLimit(
		executor: LocalExecutor,
		message: string,
		backoffKind?: "preparation" | "auth",
		hostProvider?: string,
		limitMessages?: string[],
	) {
		const budget = this.budgets[executor];
		const next = executorBackoff(
			message,
			hostProvider ? budget?.providerBackoffs?.[hostProvider] : budget,
			Date.now(),
			backoffKind,
			limitMessages?.some((marker) =>
				message.toLowerCase().includes(marker.toLowerCase()),
			),
		);
		if (next) {
			this.budgets[executor] = hostProvider
				? {
						observedAt: Date.now(),
						source: "native",
						...budget,
						providerBackoffs: {
							...budget?.providerBackoffs,
							[hostProvider]: next,
						},
					}
				: next;
			this.saveBudgets();
			this.log(
				"executor-backoff",
				undefined,
				`${executor}${hostProvider ? "/" + hostProvider : ""} until ${new Date(next.backoffUntil!).toISOString()}`,
			);
		}
		return Boolean(next);
	}

	private recordTurnRefusal(
		executor: LocalExecutor,
		message: string,
		providerFailure?: string,
		hostProvider?: string,
		limitMessages?: string[],
	) {
		const auth = providerFailure === PROVIDER_AUTH_FAILURE_NOTE;
		const setup = providerFailure?.startsWith(PROVIDER_PERMISSION_FAILURE_NOTE);
		const limited = this.recordLimit(
			executor,
			message,
			providerFailure ? (auth ? "auth" : "preparation") : undefined,
			hostProvider,
			limitMessages,
		);
		if (setup) return "provider_setup";
		if (providerFailure) return auth ? "provider_auth" : "provider_route";
		if (limited) return "provider_quota";
	}

	reportThroughput(signal: AbortSignal) {
		this.events.reportThroughput(
			signal,
			machineToolsIdentity(this.ownerEnv).machineName,
			this.deps.darkWake,
		);
	}
	private logSkipped(item: DispatchItem, reason: string) {
		this.log("skipped", item.id, reason, undefined, item.version);
	}
	private readonly admission: RunnerAdmission;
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
			prepareAndRun: this.prepareAndRun.bind(this),
			finishPreparation: this.finishPreparation.bind(this),
			call: this.call,
			ownerEnv: this.ownerEnv,
			save: this.save.bind(this),
		};
	}

	private itemFailureHolds = new Map<string, number>();
	private holdFailedItem(key: string, until: number) {
		const now = Date.now();
		if (this.itemFailureHolds.size > 256)
			for (const [held, at] of this.itemFailureHolds)
				if (at <= now) this.itemFailureHolds.delete(held);
		this.itemFailureHolds.set(key, until);
	}
	private holdRecheck(key: string, until?: number) {
		const now = Date.now();
		if (this.recheckAfter.size > 2048)
			for (const [held, at] of this.recheckAfter)
				if (at <= now) this.recheckAfter.delete(held);
		this.recheckAfter.set(
			key,
			Math.min(until ?? Number.POSITIVE_INFINITY, now + HELD_ITEM_RECHECK_MS),
		);
	}
	private registeredSources(): Promise<Map<string, string>> {
		return this.storage.registeredSources();
	}
	private sourceFor(required: string) {
		return this.storage.sourceFor(required);
	}
	private availableRepository(item: DispatchItem) {
		return this.storage.availableRepository(item);
	}
	/** Project-only runners can keep the server filter. Repository runners
	 * check the Work's target after listing, including across projects. */
	private async acceptedProject() {
		return this.options.project && !(await this.registeredSources()).size
			? this.options.project
			: undefined;
	}
	private async pollRevisionSkip(item: DispatchItem) {
		const cached = this.revisionSkips.get(item.id);
		const repository = await this.availableRepository(item);
		const canCache = !requiredRepository(item);
		if (canCache && cached?.version === item.version) return cached.reason;
		const reason = revisionDispatchSkip(
			item,
			this.options.executor,
			this.isCoordinated,
			repository,
			this.options.project,
		);
		if (reason && canCache)
			this.revisionSkips.set(item.id, { version: item.version, reason });
		else this.revisionSkips.delete(item.id);
		return reason;
	}
	private path(item: Pick<DispatchItem, "id" | "version">) {
		return this.storage.path(item);
	}
	private readonly leases: RunnerLeases;
	private leasesHost() {
		return {
			startedAt: this.startedAt,
			directory: this.directory,
			receipts: this.receipts,
			refusedBridges: this.refusedBridges,
			settlements: this.settlements,
			settlementKey,
			running: this.running,
			preparing: this.preparing,
			bridgedLeases: this.bridgedLeases,
			latestAttempt: this.latestAttempt,
			archiveEndedRun: this.archiveEndedRun.bind(this),
			renewLease: this.renewLease,
			log: this.log,
			save: this.save.bind(this),
			path: this.path.bind(this),
			maintenance: this.maintenance,
			watchLease: this.watchLease,
		};
	}
	private scanReceipts() {
		return this.storage.scanReceipts();
	}
	private save(path: string, receipt: Receipt) {
		return this.storage.save(path, receipt);
	}
	private finishPreparation(itemId: string) {
		this.preparing.delete(itemId);
		const requested = requestedRun.getStore();
		if (requested) requested.direct = false;
	}
	/**
	 * A pass walks items one call at a time. Allow a full read at the start
	 * of the pass and around each call, even when there are no runs to renew.
	 */
	private notePassProgress() {
		if (!this.ticking || this.stopping) return;
		recordDispatcherNextCheck(
			this.directory,
			new Date(Date.now() + READ_CEILING_MS).toISOString(),
		);
	}
	private cooldownUntil() {
		return this.lifecycle.cooldownUntil();
	}
	nextTickDelayMs(now = Date.now()) {
		return this.lifecycle.nextTickDelayMs(now);
	}
	async tick() {
		if (this.admissionClosed) return;
		this.ticking = true;
		this.rules.beginPass();
		this.notePassProgress();
		const skips = new Map<string, DispatcherSkipObservation>();
		const observedAt = new Date().toISOString();
		let sampled = false;
		try {
			sampled = (await this.runTick(skips, observedAt)) === true;
		} catch (error) {
			this.events.admissionErrors.set("runner", String(error));
			throw error;
		} finally {
			this.ticking = false;
			this.events.finishPass(sampled && !this.preparing.size);
			this.previousSkips = sampled ? skips : new Map();
			recordDispatcherSkips(
				this.directory,
				observedAt,
				this.previousSkips.values(),
			);
		}
	}
	/**
	 * Starts the Work Item a person asked for in chat when its request arrives,
	 * also in the middle of a pass, and without waiting in the call queue. An
	 * item this runner already knows, or may not take now, is left to the pass.
	 * On shutdown or update, return false so the request stays in the folder
	 * for the replacement runner.
	 */
	async startRequested(workItemId: string): Promise<boolean> {
		return requestedRun.run({ direct: true }, async () => {
			const leaving = () => {
				if (!this.admissionClosed) return false;
				this.log(
					"request-held",
					workItemId,
					"New starts are paused. The request stays for the next runner.",
				);
				return true;
			};
			try {
				if (leaving()) return false;
				const machine = this.deps.machineAdmission.status();
				if (machine.holdReason) {
					this.log("scheduler-admission-held", workItemId, machine.holdReason);
					return true;
				}
				const acceptedProject = await this.acceptedProject();
				const readTarget = (dispatchReadyOnly: boolean) =>
					this.call<{ data: DispatchItem[] }>([
						"work",
						"list",
						"--input",
						JSON.stringify({
							// The gateway trims Work reads to a few fields unless asked; routing needs
							// metadata (the dispatch plan pin, tags, run block).
							detail: "full",
							disposition: "accepted",
							...(this.options.executor === "any-local"
								? {
										executor: [...policyExecutors(this.policy), "any-local"],
									}
								: {
										executor: this.isCoordinated
											? [this.options.executor, "any-local"]
											: this.options.executor,
									}),
							dispatchReadyOnly,
							projectId: acceptedProject,
							idPrefix: workItemId,
							limit: 1,
							offset: 0,
						}),
					]);
				let page: { data: DispatchItem[] } | undefined;
				// One failed read on a slow gateway must not cost the early start.
				for (let attempt = 1; !page; attempt++) {
					try {
						page = await readTarget(true);
					} catch (error) {
						if (leaving()) return false;
						if (attempt === REQUEST_READ_ATTEMPTS) throw error;
						this.log(
							"request-read-retried",
							workItemId,
							`Read ${attempt} of ${REQUEST_READ_ATTEMPTS} failed: ${String(error)}`,
						);
						await sleep(2_000);
					}
				}
				if (leaving()) return false;
				const item = page.data?.find((row) => row.id === workItemId);
				const { receipts, blockers } = this.scanReceipts();
				if (blockers.has(workItemId)) return true;
				const record =
					item && existsSync(this.path(item))
						? readReceipt(this.path(item))
						: undefined;
				// A record of a start that failed before any Attempt was asked for
				// protects nothing, so the request starts it again now, as the pass
				// would on reaching it.
				const neverSent =
					record?.phase === "deferred" &&
					record.admissionState === "not_sent" &&
					!record.attemptId &&
					!record.retainedAttemptId &&
					!record.held &&
					!(record.pid && alive(record.pid)) &&
					Date.now() >= (record.recheckAt ?? 0);
				const excluded =
					!item && this.isCoordinated
						? (await readTarget(false).catch(() => undefined))?.data.find(
								(row) => row.id === workItemId,
							)
						: undefined;
				const cachedLimit = item && this.admission.attemptLimitHold(item);
				const skip =
					cachedLimit ??
					(!item
						? (excluded && coordinatorSkip(excluded)) ||
							"Not in this runner's list of accepted Work that is ready to start"
						: this.running.has(item.id)
							? "Already running here"
							: record && !neverSent
								? "This runner already has a record of this revision"
								: (this.admission.diskHoldReason() ??
									dispatchSkip(
										item,
										[],
										this.options.executor,
										this.isCoordinated,
										await this.availableRepository(item),
										this.options.project,
									)));
				if (!item || skip) {
					this.log(
						"request-skipped",
						workItemId,
						`${skip}; left to the next pass`,
					);
					return true;
				}
				await this.routing.refresh();
				if (this.policy.startupCredits)
					this.offers.refreshCreditSpend(receipts, Date.now());
				if ((await this.selectAuto(item, record)) !== undefined) return true;
				if ((await this.placement.chooseTool(item, record)) !== false)
					return true;
				if (leaving()) return false;
				this.log("requested", item.id, "Started ahead of the pass");
				const task = this.admission
					.execute(item, record)
					.catch((error) => this.log("failed", item.id, String(error)))
					.finally(() => {
						if (this.running.get(item.id) === task)
							this.running.delete(item.id);
					});
				this.running.set(item.id, task);
			} catch (error) {
				this.log(
					"request-deferred",
					workItemId,
					`${String(error)}; left to the next pass`,
				);
				return !this.admissionClosed;
			}
			return true;
		});
	}
	private pendingDevinProbe?: Promise<
		Awaited<ReturnType<typeof devinAvailability>>
	>;
	private devinProbe?: {
		at: number;
		result: Awaited<ReturnType<typeof devinAvailability>>;
	};
	private async devinStatus() {
		const cached = this.devinProbe;
		if (
			cached &&
			Date.now() - cached.at < (cached.result.available ? 60_000 : 30_000)
		)
			return cached.result;
		if (this.pendingDevinProbe) return this.pendingDevinProbe;
		const pending = Promise.resolve(this.deps.devinAvailability()).then(
			(result) => {
				this.devinProbe = { at: Date.now(), result };
				return result;
			},
		);
		this.pendingDevinProbe = pending;
		try {
			return await pending;
		} finally {
			this.pendingDevinProbe = undefined;
		}
	}
	private identityApproval(executor: string) {
		return (
			this.identityApprovals[executor] ?? this.peerIdentityApprovals[executor]
		);
	}

	private async resumeIdentityApprovals() {
		const executors = Object.keys(this.identityApprovals);
		if (!executors.length || Date.now() < this.identityRecheckAt) return;
		this.identityRecheckAt = Date.now() + 60_000;
		for (const executor of executors) {
			try {
				await this.call(["agent", "enroll", "--agent-harness", executor]);
			} catch {
				// The existing request or owner enrollment still has to resolve.
				continue;
			}
			delete this.identityApprovals[executor];
			recordDispatcherIdentityApprovals(this.directory, this.identityApprovals);
			this.log("runner-identity-ready", undefined, executor);
		}
	}

	private tickGatewayHost() {
		const runner = this;
		return {
			log: this.log,
			deps: this.deps,
			options: this.options,
			directory: this.directory,
			ownerEnv: this.ownerEnv,
			events: this.events,
			rules: this.rules,
			routing: this.routing,
			offers: this.offers,
			availability: this.availability,
			slowProbes: this.slowProbes,
			configuredProbes: this.configuredProbes,
			get budgets() {
				return runner.budgets;
			},
			get policy() {
				return runner.policy;
			},
			get health() {
				return runner.health;
			},
			set health(value) {
				runner.health = value;
			},
			get healthCheckedAt() {
				return runner.healthCheckedAt;
			},
			set healthCheckedAt(value) {
				runner.healthCheckedAt = value;
			},
			get unavailable() {
				return runner.unavailable;
			},
			set unavailable(value) {
				runner.unavailable = value;
			},
			get peerIdentityApprovals() {
				return runner.peerIdentityApprovals;
			},
			set peerIdentityApprovals(value) {
				runner.peerIdentityApprovals = value;
			},
			cooldownUntil: this.cooldownUntil.bind(this),
			resumeIdentityApprovals: this.resumeIdentityApprovals.bind(this),
			devinStatus: this.devinStatus.bind(this),
			t3Availability: this.t3Availability.bind(this),
			saveBudgets: this.saveBudgets.bind(this),
		};
	}
	private tickTakeoverHost() {
		const runner = this;
		return {
			log: this.log,
			call: this.call,
			admission: this.admission,
			leases: this.leases,
			availability: this.availability,
			get budgets() {
				return runner.budgets;
			},
			directory: this.directory,
			ownerEnv: this.ownerEnv,
			get policy() {
				return runner.policy;
			},
			offers: this.offers,
			attemptQuota: this.attemptQuota,
			preparing: this.preparing,
			running: this.running,
			recheckAfter: this.recheckAfter,
			releasedAttempts: this.releasedAttempts,
			settlementChecked: this.settlementChecked,
			settlement: this.settlement,
			get stopping() {
				return runner.stopping;
			},
			path: this.path.bind(this),
			save: this.save.bind(this),
			holdRecheck: this.holdRecheck.bind(this),
			scanReceipts: this.scanReceipts.bind(this),
			recordUnpushedCommits: this.recordUnpushedCommits.bind(this),
			recoverOrphan: this.recoverOrphan.bind(this),
			recoverPendingTurnEnd: this.recoverPendingTurnEnd.bind(this),
			resumeAfterRestart: this.resumeAfterRestart.bind(this),
			stopExpiredT3: this.stopExpiredT3.bind(this),
			stopForResume: this.stopForResume.bind(this),
			reconcileOpenCodeTerminalEvidence:
				this.reconcileOpenCodeTerminalEvidence.bind(this),
		};
	}
	private tickAdmissionHost() {
		const runner = this;
		return {
			log: this.log,
			logSkipped: this.logSkipped.bind(this),
			call: this.call,
			deps: this.deps,
			options: this.options,
			directory: this.directory,
			events: this.events,
			admission: this.admission,
			availability: this.availability,
			offers: this.offers,
			placement: this.placement,
			proof: this.proof,
			maintenance: this.maintenance,
			running: this.running,
			preparing: this.preparing,
			awaitingCleanup: this.awaitingCleanup,
			delegated: this.delegated,
			itemFailureHolds: this.itemFailureHolds,
			recheckAfter: this.recheckAfter,
			revisionSkips: this.revisionSkips,
			settlementChecked: this.settlementChecked,
			get previousSkips() {
				return runner.previousSkips;
			},
			get coordinatorSample() {
				return runner.coordinatorSample;
			},
			get admissionClosed() {
				return runner.admissionClosed;
			},
			get isCoordinated() {
				return runner.isCoordinated;
			},
			get policy() {
				return runner.policy;
			},
			get stopping() {
				return runner.stopping;
			},
			path: this.path.bind(this),
			save: this.save.bind(this),
			cooldownUntil: this.cooldownUntil.bind(this),
			acceptedProject: this.acceptedProject.bind(this),
			availableRepository: this.availableRepository.bind(this),
			devinStatus: this.devinStatus.bind(this),
			failOver: this.failOver.bind(this),
			heldRunState: this.heldRunState.bind(this),
			holdFailedItem: this.holdFailedItem.bind(this),
			holdRecheck: this.holdRecheck.bind(this),
			identityApproval: this.identityApproval.bind(this),
			needsProjectFolder: this.needsProjectFolder.bind(this),
			pollRevisionSkip: this.pollRevisionSkip.bind(this),
			reassignRoutedWork: this.reassignRoutedWork.bind(this),
			releaseWaits: this.releaseWaits.bind(this),
			requestDelegation: this.requestDelegation.bind(this),
			retrySettlement: this.retrySettlement.bind(this),
			selectAuto: this.selectAuto.bind(this),
		};
	}
	private tickDeliveryHost() {
		const runner = this;
		return {
			log: this.log,
			call: this.call,
			options: this.options,
			directory: this.directory,
			events: this.events,
			maintenance: this.maintenance,
			running: this.running,
			preparing: this.preparing,
			get admissionClosed() {
				return runner.admissionClosed;
			},
			get isCoordinated() {
				return runner.isCoordinated;
			},
			get policy() {
				return runner.policy;
			},
			get stopping() {
				return runner.stopping;
			},
			get coordinatorSample() {
				return runner.coordinatorSample;
			},
			set coordinatorSample(value) {
				runner.coordinatorSample = value;
			},
			get proposalsSweptAt() {
				return runner.proposalsSweptAt;
			},
			set proposalsSweptAt(value) {
				runner.proposalsSweptAt = value;
			},
			get reconciliationCursor() {
				return runner.reconciliationCursor;
			},
			set reconciliationCursor(value) {
				runner.reconciliationCursor = value;
			},
			acceptedProject: this.acceptedProject.bind(this),
			availableRepository: this.availableRepository.bind(this),
			acceptProposedWork: this.acceptProposedWork.bind(this),
			reconcileRetained: this.reconcileRetained.bind(this),
			recordHold: this.recordHold.bind(this),
			recordNotBefore: this.recordNotBefore.bind(this),
			takeIdleWork: this.takeIdleWork.bind(this),
		};
	}
	private async runTick(
		skips: Map<string, DispatcherSkipObservation>,
		observedAt: string,
	) {
		if (this.stopping || (await this.deps.darkWake())) {
			this.log("deferred", undefined, "Stopping or macOS dark wake");
			return;
		}
		await this.leases.bridgeLeftLeases();
		if (await this.holdForLogin()) return;
		if (!(await readGatewayState(this.tickGatewayHost()))) return;
		const { retained, blockers, diskHold } = await takeOverRetainedRuns(
			this.tickTakeoverHost(),
		);
		const { admissionPause, healthSource, preflightFailed } =
			await admitListedWork(this.tickAdmissionHost(), {
				skips,
				observedAt,
				retained,
				blockers,
				diskHold,
			});
		await deliverRetainedRecords(this.tickDeliveryHost(), {
			skips,
			observedAt,
			retained,
			blockers,
			admissionPause,
			healthSource,
			preflightFailed,
		});
		return true;
	}
	private async takeIdleWork() {
		const executor = this.options.executor;
		if (
			executor === "any-local" ||
			this.identityApproval(executor) ||
			this.stopping ||
			Date.now() - this.takeoverCheckedAt < 60_000
		)
			return;
		const now = Date.now();
		this.takeoverCheckedAt = now;
		if (
			!this.admission.hasToolCapacity(executor, this.offers.toolLoad(now), now)
		)
			return;
		for (const [donor, unavailable] of this.unavailable) {
			const minutes = this.options.idleTakeoverMinutes ?? 15;
			if (
				donor === executor ||
				Date.now() - unavailable.since < minutes * 60_000
			)
				continue;
			const acceptedProject = await this.acceptedProject();
			const page = await this.call<{
				data: DispatchItem[];
				pagination: { hasMore: boolean };
			}>([
				"work",
				"list",
				"--input",
				JSON.stringify({
					// The gateway trims Work reads to a few fields unless asked; routing needs
					// metadata (the dispatch plan pin, tags, run block).
					detail: "full",
					disposition: "accepted",
					executor: donor,
					dispatchReadyOnly: true,
					projectId: acceptedProject,
					limit: 25,
					offset: this.takeoverOffset.get(donor) ?? 0,
				}),
			]);
			if (
				!Array.isArray(page.data) ||
				typeof page.pagination?.hasMore !== "boolean"
			)
				throw new Error("Malformed reassignment page");
			this.takeoverOffset.set(
				donor,
				page.pagination.hasMore && page.data.length
					? (this.takeoverOffset.get(donor) ?? 0) + page.data.length
					: 0,
			);
			for (const item of page.data) {
				if (
					dispatchSkip(
						item,
						[],
						donor,
						true,
						await this.availableRepository(item),
						this.options.project,
					)
				)
					continue;
				// Work the server refused to move stays refused for this revision;
				// asking again each minute only floods the log and hides other Work.
				const retainedKey = `takeover:${item.id}:${item.version}:${donor}`;
				if (Date.now() < (this.failoverRetryAt.get(retainedKey) ?? 0)) continue;
				try {
					const donorLanes = this.health.filter(
						(row) =>
							row.executor === donor &&
							this.options.scope.includes(row.workspace) &&
							this.options.scope.includes(row.organization),
					);
					if (
						donorLanes.some((lane) => {
							const path = join(
								dirname(this.directory),
								lane.lane,
								`${item.id}-${item.version}.json`,
							);
							if (!existsSync(path)) return false;
							const receipt = JSON.parse(readFileSync(path, "utf8")) as Receipt;
							return (
								receipt.held ||
								receipt.admissionState === "unknown" ||
								receipt.completionPending ||
								hasLandedUnverifiedResult(receipt) ||
								receipt.pendingCommitProof ||
								receipt.laneResult?.outcome === "waiting_on_user" ||
								receipt.laneResult?.outcome === "deferred" ||
								(receipt.repo && existsSync(receipt.repo))
							);
						})
					)
						continue;
					if (!(await this.placement.chooseTool(item, undefined, [executor]))) {
						this.failoverRetryAt.set(
							retainedKey,
							Date.now() + HELD_ITEM_RECHECK_MS,
						);
						continue;
					}
					this.log(
						"reassigned",
						item.id,
						`${donor} to ${executor}: ${unavailable.reason} for at least ${minutes} minutes`,
					);
					return;
				} catch (error) {
					// Work that must stay on its assigned tool stays so for this
					// revision; only a changed revision can make it eligible. Other
					// refusals (held, changed, waiting) are temporary.
					this.failoverRetryAt.set(
						retainedKey,
						/requires its assigned executor/.test(String(error))
							? Number.MAX_SAFE_INTEGER
							: Date.now() + DEFERRED_RETRY_MS,
					);
					this.log("reassignment-retained", item.id, String(error));
				}
			}
		}
	}
	/** A held Work never occupies the dispatcher's serialized call queue. */
	private async waitForWork(row: Receipt) {
		const key = this.path({ id: row.itemId, version: row.version });
		const input = {
			interactionId:
				row.laneResult?.outcome === "waiting_on_user"
					? row.laneResult.interactionId
					: undefined,
			...(row.waitCursor
				? { cursor: WorkWaitCursorSchema.parse(row.waitCursor) }
				: {}),
			timeoutMs: row.waitCursor ? 25_000 : 0,
		};
		const read = async () => {
			const result = WorkWaitResultSchema.parse(
				await this.deps.cli(
					[
						...this.options.scope,
						"work",
						"wait",
						row.itemId,
						"--input",
						JSON.stringify(input),
					],
					{ ...this.ownerEnv, TEDIX_CLI_COMPONENT: "dispatcher" },
					undefined,
					() => this.cooldownUntil(),
					35_000,
				),
			);
			if (
				!("workItemId" in result.cursor) ||
				result.cursor.workItemId !== row.itemId ||
				// `null` means the request is not on this Work Item; the caller
				// releases the hold because its answer can never release it.
				(input.interactionId !== undefined &&
					result.cursor.interaction !== null &&
					result.cursor.interaction?.id !== input.interactionId)
			)
				throw new Error("Work wait returned a cursor for another request");
			return result;
		};
		// Snapshot before the first detail read, including after an upgrade.
		if (!row.waitCursor) return read();
		const pending = this.workWaits.get(key);
		if (!pending) {
			const state: {
				result?: z.infer<typeof WorkWaitResultSchema>;
				error?: unknown;
			} = {};
			this.workWaits.set(key, state);
			void read().then(
				(result) => {
					state.result = result;
				},
				(error) => {
					state.error = error;
				},
			);
			return;
		}
		if (pending.error) {
			this.workWaits.delete(key);
			throw pending.error;
		}
		if (!pending.result) return;
		this.workWaits.delete(key);
		return pending.result;
	}
	private async releaseWaits(
		rows: Receipt[],
		workVersion: number,
	): Promise<boolean> {
		for (const row of rows) {
			if (row.version === workVersion) {
				// The run ended while waiting: it settled as a wait, or its lease
				// elapsed with the wait retained. Either way only the question
				// decides whether dispatch may resume.
				const ended =
					(hasSettledOutcome(row) &&
						["cancelled", "waiting_on_user"].includes(row.outcome ?? "")) ||
					(row.phase === "deferred" && row.outcome === "expired");
				if (
					!ended ||
					row.admissionState !== "admitted" ||
					!row.attemptId ||
					!row.session ||
					!row.executorKey
				)
					return false;
				if (Date.now() < (row.waitRetryAt ?? 0)) return false;
				try {
					const page = await this.waitForWork(row);
					if (!page) return false;
					const wait = row.laneResult as LaneWait;
					if (
						"interaction" in page.cursor &&
						page.cursor.interaction === null
					) {
						// The run waited on a request raised on another Work Item,
						// such as the parent it serves. Only an answer to a request
						// on this item can resume it, so the hold would never end;
						// dispatch the item again instead.
						this.log(
							"interaction-wait-released",
							row.itemId,
							`request ${wait.interactionId} is not on this Work Item`,
						);
						row.waitCursor = undefined;
						row.waitRetryAt = undefined;
					} else {
						const initial = !row.waitCursor;
						if (!initial && page.reason === "timeout") {
							row.waitCursor = WorkWaitCursorSchema.parse(page.cursor);
							this.save(
								this.path({ id: row.itemId, version: row.version }),
								row,
							);
							return false;
						}
						const detail = await this.call([
							"work",
							"interaction-get",
							wait.interactionId,
							"--input",
							"{}",
						]);
						const responseId = laneWaitResponse(wait, detail);
						row.waitCursor = WorkWaitCursorSchema.parse(page.cursor);
						row.waitRetryAt = undefined;
						this.save(this.path({ id: row.itemId, version: row.version }), row);
						if (!responseId && !laneWaitTerminal(wait, detail)) return false;
						if (responseId) row.waitResponseId = responseId;
					}
				} catch (error) {
					// A saved position the server refuses would fail every pass;
					// the next pass takes a fresh snapshot and reads the request.
					row.waitCursor = undefined;
					row.waitRetryAt = Date.now() + 60_000;
					this.save(this.path({ id: row.itemId, version: row.version }), row);
					this.log("interaction-read-held", row.itemId, String(error));
					return false;
				}
			}
			// A verified answer, a request that can no longer produce one, or a
			// newer Work revision each end this receipt's hold on dispatch.
			this.workWaits.delete(
				this.path({ id: row.itemId, version: row.version }),
			);
			row.waitReleasedAt = Date.now();
			row.phase = "deferred";
			row.recheckAt = 0;
			this.save(this.path({ id: row.itemId, version: row.version }), row);
		}
		return true;
	}
	private reconcileRetained(
		row: Receipt,
		essentialOnly = false,
	): Promise<boolean> {
		return this.recovery.reconcileRetained(row, essentialOnly);
	}

	/**
	 * Proposed Work in the pinned project that a shift assigned to this executor
	 * and gave a `## Done when` section is accepted with that text as its
	 * contract, under the dispatcher's own login. Acceptance stays separate from
	 * admission: the accepted item is picked up by a later page like any other.
	 */
	private async acceptProposedWork() {
		const page = await this.call<{ data: DispatchItem[] }>([
			"work",
			"list",
			"--input",
			JSON.stringify({
				// The gateway trims Work reads to a few fields unless asked; routing needs
				// metadata (the dispatch plan pin, tags, run block).
				detail: "full",
				disposition: "proposed",
				...(this.options.executor === "any-local"
					? { executor: policyExecutors(this.policy) }
					: { executor: this.options.executor }),
				projectId: this.options.project,
				limit: 25,
				offset: 0,
			}),
		]);
		for (const item of Array.isArray(page.data) ? page.data : []) {
			if (this.stopping) break;
			const assigned = assignedExecutor(item);
			if (
				typeof assigned === "string" &&
				agentTraits(assigned).probeKind === "remote-workspace" &&
				!this.offers.tediStatus().available
			)
				continue;
			const done = proposedAcceptance(item, this.options.executor);
			if (!done) continue;
			try {
				await this.call(["work", "accept", item.id, "--done-when", done]);
				this.log("accepted", item.id, "Shift-assigned proposal accepted");
			} catch (error) {
				this.log("accept-failed", item.id, String(error));
			}
		}
	}
	private async selectAuto(
		item: DispatchItem,
		previous?: Receipt,
		reads?: PollWorkReads,
	): Promise<DispatchItem | null | undefined> {
		if (assignedExecutor(item) !== "any-local") return undefined;
		const readiness = await (
			reads ??
			pollWorkReads(
				new Map([[item.id, item]]),
				this.call,
				(readItem, nextReadiness) =>
					this.admission.rememberAttemptLimit(readItem, nextReadiness),
			)
		).readiness(item);
		const purpose = readiness.gates?.find(
			(gate) => gate.gate === "purpose" && gate.evaluation === "failed",
		);
		if (purpose) {
			this.save(this.path(item), {
				...previous,
				itemId: item.id,
				version: item.version,
				phase: "deferred",
				admissionState: previous?.admissionState ?? "not_sent",
				held: true,
				note: purpose.detail,
			});
			this.log(
				"auto-selection-purpose-blocked",
				item.id,
				`Work version ${item.version}: ${purpose.detail}`,
			);
			return null;
		}
		if (
			readiness.reassignmentWait ||
			readiness.state === "evaluation_required" ||
			readiness.state === "already_running"
		)
			return null;
		if (!this.isCoordinated || this.options.executor === "any-local")
			return undefined;
		const scope = this.options.scope;
		const duties = runnersForWork(
			this.deps.runners(this.ownerEnv),
			scope[scope.indexOf("--organization") + 1]!,
			item.projectId!,
			scope[scope.indexOf("--workspace") + 1]!,
			requiredRepository(item) ? this.options.repo : undefined,
		);
		const usable = duties.filter(
			(duty) =>
				(duty.coordinated ||
					this.organizationPolicy?.policy.coordinated === true) &&
				runnerOnMenu(duty, this.organizationPolicy) &&
				duty.executor !== "any-local" &&
				!this.unavailable.has(duty.executor) &&
				resolve(duty.repo) === resolve(this.options.repo),
		);
		const eligible = usable.map((duty) => duty.executor as LocalExecutor);
		if (!eligible.includes(this.options.executor)) return null;
		try {
			await Promise.all(
				eligible.map(async (executor) => {
					const available = this.availability[executor];
					if (!available) return;
					this.availability[executor] = await this.offers.checkPreflight(
						executor,
						available,
					);
					if (agentTraits(executor).requiresSandboxStatusCheck) {
						const status = await this.devinStatus();
						if (!status.available)
							this.availability[executor] = {
								available: false,
								reason: status.reason,
							};
					}
				}),
			);
			const now = Date.now();
			const load = this.offers.toolLoad(now);
			const roomy = eligible.filter((executor) =>
				this.admission.hasToolCapacity(executor, load, now),
			);
			if (!roomy.length) {
				this.log(
					"auto-selection-waiting",
					item.id,
					"No eligible harness has capacity; Auto stays unassigned until capacity returns",
				);
				return null;
			}
			// Elect one runner to ask; it can offer every eligible runner.
			// The Work revision fences competing assignments across machines.
			if ([...roomy].sort()[0] !== this.options.executor) return null;
			const chosen = await this.placement.chooseTool(item, previous, roomy);
			return chosen || null;
		} catch (error) {
			const message = String(error).slice(0, 1800);
			const count =
				previous?.preparationFailure?.message === message
					? previous.preparationFailure.count + 1
					: 1;
			const retryAt =
				Date.now() +
				Math.min(60 * 60_000, 60_000 * 2 ** Math.min(count - 1, 6));
			this.save(this.path(item), {
				...previous,
				itemId: item.id,
				version: item.version,
				phase: "deferred",
				admissionState: previous?.admissionState ?? "not_sent",
				note: message,
				preparationFailure: { message, count, retryAt },
			});
			this.log(
				"auto-selection-deferred",
				item.id,
				`Retry after ${new Date(retryAt).toISOString()}: ${message}`,
			);
		}
		return null;
	}

	private reviewExcludedLane(item: DispatchItem) {
		const differentModel =
			this.organizationPolicy?.policy.checks?.differentModel ??
			defaultRunnerChecks.differentModel;
		return differentModel ? item.metadata?.reviewExcludedLane : undefined;
	}
	private readonly offers: RunnerOffers;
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

	private async t3Availability(
		executor: LocalExecutor,
	): Promise<ExecutorAvailability> {
		if (
			this.options.executor !== executor &&
			!this.policy.tools?.[executor]?.menu &&
			!this.policy.rules.some((rule) =>
				rule.routes.some((route) => route.executor === executor),
			)
		) {
			recordT3Problem(this.directory);
			return { available: false, reason: "No T3 routes configured" };
		}
		try {
			const t3Status = await this.deps.t3Probe();
			recordT3Problem(this.directory);
			recordT3Name(this.directory, t3Status.productName);
			this.routing.updateProviders(t3Status.providers);
			const ledgers = new Map(
				policyExecutors(this.policy).flatMap((id) => {
					const traits = agentTraits(id);
					return traits.planLimits && traits.subscriptionUsageLedger
						? [
								[
									traits.planLimits.driver,
									traits.subscriptionUsageLedger,
								] as const,
							]
						: [];
				}),
			);
			return {
				available: true,
				t3: {
					...t3Status,
					providers: t3Status.providers.map((provider) => {
						const driver = provider.driver ?? provider.id;
						const ledger = ledgers.get(driver);
						if (
							!ledger ||
							!provider.available ||
							!provider.quota ||
							t3Status.providers.some(
								(other) =>
									other !== provider && (other.driver ?? other.id) === driver,
							)
						)
							return provider;
						const use = this.offers.weeklySubscriptionUse(
							`host:${provider.id}`,
							ledger,
							provider.quota(""),
						);
						if (!use) return provider;
						return {
							...provider,
							quota: (model: string) => {
								const quota = provider.quota?.(model);
								return quota && { ...quota, subscriptionUse: use };
							},
						};
					}),
				},
			};
		} catch (error) {
			const reason = String(error);
			if (
				this.options.executor === executor ||
				this.options.executor === "any-local"
			)
				recordT3Problem(this.directory, reason.slice(0, 500));
			return { available: false, preflightFailed: true, reason };
		}
	}

	private async stopExpiredT3(row: Receipt): Promise<boolean> {
		const threadId = row.session?.startsWith("t3:")
			? row.session.slice("t3:".length)
			: undefined;
		if (!threadId || !row.t3Turn) return false;
		try {
			const runtime = new AgentRuntime(await loadT3());
			const session = await runtime.attachSession(threadId);
			try {
				if (await session.isIdle?.()) return true;
				const { marker, runId } = row.t3Turn;
				if (
					(await runtime.read(() => session.recover(marker, runId))) ===
					"delivered"
				)
					await runtime.interrupt(session);
			} finally {
				await session.close();
			}
		} catch {}
		return false;
	}
	private readonly placement: RunnerToolChoice;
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
			wakeRunner: this.wakeRunner.bind(this),
			postedChoices: this.postedChoices,
			availability: this.availability,
		};
	}

	/** A concrete assignment must match the next session's harness at admission. */
	private async reassignRoutedWork(
		item: DispatchItem,
		route: Pick<ReturnType<typeof routeLocalWork>, "executor" | "skipped">,
	): Promise<{ reason: string; retryAt?: number } | undefined> {
		const from = LocalExecutorSchema.safeParse(assignedExecutor(item)).data;
		const target = route.executor;
		if (!from || !isLocalAssignment(item, from) || from === target) return;
		if (
			keepsItsTool(item) ||
			laneDispatchModelRequirement(item.metadata?.laneDispatch)
		)
			return {
				reason: `Work is pinned to ${from} and cannot launch on ${target}`,
			};
		const approval = this.identityApproval(target);
		if (approval) return { reason: approval };
		if (this.options.executor !== "any-local" && this.unavailable.has(target))
			return { reason: `${target} has no running runner` };

		const key = `${item.id}:${item.version}:${from}:${target}`;
		const now = Date.now();
		const hold = this.routedReassignmentHolds.get(key);
		if (hold && now < hold.retryAt) return hold;

		const detail = route.skipped.length
			? unavailableDetail(from, new Error(route.skipped.join("; ")))
			: `Routing selected ${target} under the Work policy`;
		const pending = {
			reason: `Waiting for Work reassignment from ${from} to ${target}`,
			retryAt: now + HELD_ITEM_RECHECK_MS,
		};
		this.routedReassignmentHolds.set(key, pending);
		const move = await this.placement.moveIdle(item, target, detail, now);
		if ("reason" in move) {
			pending.reason = move.reason;
			this.log("reassignment-retained", item.id, pending.reason);
			return pending;
		}
		if (!move.alreadyMoved) {
			this.log("reassigned", item.id, `${from} to ${target}: ${detail}`);
			await this.wakeRunner(item, target);
		}
		return {
			reason: `Work reassigned to ${target}; waiting for the updated assignment`,
		};
	}
	/**
	 * Tells the target tool's runner on this machine to check the Work now. It
	 * otherwise found reassigned Work only on its own next pass: on 8 Dec 2026
	 * the T3 runner admitted Work 8 minutes after any-local reassigned it.
	 */
	private async wakeRunner(item: DispatchItem, executor: LocalExecutor) {
		if (executor === this.options.executor || !item.projectId) return;
		const scope = this.options.scope;
		const workspace = scope.indexOf("--workspace");
		try {
			const woken = await requestLocalDispatch({
				dispatchersDirectory: dirname(this.directory),
				duties: this.deps.runners(this.ownerEnv),
				organization: scope[scope.indexOf("--organization") + 1]!,
				projectId: item.projectId,
				workspace: workspace < 0 ? undefined : scope[workspace + 1],
				executors: [executor],
				workItemId: item.id,
			});
			if (woken) this.log("runner-woken", item.id, executor);
		} catch (error) {
			// The target runner still finds the Work on its next pass.
			this.log("runner-wake-failed", item.id, String(error));
		}
	}
	/**
	 * Waiting Work can be routed elsewhere once this runner's tool has been unavailable for
	 * FAILOVER_WAIT_MS: out of credits or at its limit, or failing its start
	 * check. Identity approval is a known hold, so ask for a new choice
	 * immediately. Running tasks stay. Work marked `metadata.onlyExecutor` (or
	 * with a required executor) stays on its tool. The server writes the
	 * move and its reason on the item.
	 */
	private async failOver(item: DispatchItem, paused: Error) {
		const from = String(assignedExecutor(item));
		const identityApproval = paused instanceof RunnerIdentityApprovalError;
		if (
			(this.options.executor === "any-local" && !identityApproval) ||
			!policyExecutors(this.policy).includes(from as LocalExecutor) ||
			keepsItsTool(item) ||
			laneDispatchModelRequirement(item.metadata?.laneDispatch)
		)
			return;
		const now = Date.now();
		const since = identityApproval
			? now
			: (this.ownToolUnavailableSince ??= now);
		const key = `${item.id}:${item.version}:${identityApproval ? "identity" : "capacity"}`;
		if (
			(!identityApproval && now - since < FAILOVER_WAIT_MS) ||
			now < (this.failoverRetryAt.get(key) ?? 0)
		)
			return;
		this.failoverRetryAt.set(key, now + HELD_ITEM_RECHECK_MS);
		// A kept result on this revision stays with this runner: a person's
		// answer it waits for, a deferral, a landed commit awaiting proof.
		const path = this.path({ id: item.id, version: item.version });
		if (existsSync(path)) {
			try {
				const receipt = JSON.parse(readFileSync(path, "utf8")) as Receipt;
				if (
					receipt.held ||
					receipt.admissionState === "unknown" ||
					receipt.completionPending ||
					hasLandedUnverifiedResult(receipt) ||
					receipt.pendingCommitProof ||
					receipt.laneResult?.outcome === "waiting_on_user" ||
					receipt.laneResult?.outcome === "deferred"
				) {
					this.failoverRetryAt.set(key, now + DEFERRED_RETRY_MS);
					return;
				}
			} catch {}
		}
		const eligible = policyExecutors(this.policy).filter(
			(executor) => executor !== from,
		);
		if (
			(await this.placement.chooseTool(item, undefined, eligible)) === false &&
			!identityApproval
		)
			await this.placement.noteAllAtLimits(item);
	}
	private stopForResume(row: Receipt): Promise<boolean> {
		return this.recovery.stopForResume(row);
	}
	private resumeAfterRestart(row: Receipt, attempt: WorkAttempt) {
		return this.recovery.resumeAfterRestart(row, attempt);
	}
	/**
	 * Describes what holds Work in this runner for the pickup skip log, and
	 * releases a run whose Attempt ended on the server and whose agent process
	 * is gone. On 13 Dec 2026 such entries kept ready Work skipped as "Already
	 * preparing or running here" long after their Attempts expired. A released
	 * run's receipt is recovered like an orphan, so a fresh Attempt can start.
	 */
	private async heldRunState(
		itemId: string,
		latest: Receipt | undefined,
	): Promise<{ released: boolean; state: string }> {
		const held = (state: string) => ({ released: false, state });
		if (this.awaitingCleanup.has(itemId))
			return held("waiting for the cleanup of its retained run folder");
		if (this.preparing.has(itemId) || !latest?.attemptId)
			return held("preparing; no Attempt admitted yet");
		const local = latest.waitingForLanding
			? `Attempt ${latest.attemptId} waiting for landing (push ticket ${latest.waitingForLanding})`
			: `Attempt ${latest.attemptId} ${latest.phase}${latest.outcome ? ` ${latest.outcome}` : ""}`;
		if (latest.pid && alive(latest.pid))
			return held(`${local}, process ${latest.pid} alive`);
		const key = `held:${itemId}:${latest.attemptId}`;
		// The first sighting only starts the clock: a run that is settling its
		// own Attempt gets a full recheck window to finish before any release.
		const due = this.recheckAfter.get(key);
		if (due === undefined || Date.now() < due) {
			if (due === undefined)
				this.recheckAfter.set(key, Date.now() + 5 * 60_000);
			return held(local);
		}
		this.recheckAfter.set(key, Date.now() + 5 * 60_000);
		const history = await this.call<{
			data: WorkAttempt[];
			nextCursor: string | null;
		}>(["work", "attempts", itemId, "--input", JSON.stringify({ limit: 100 })]);
		const attempt = history.data.find((row) => row.id === latest.attemptId);
		if (!attempt) return held(`${local}; not on the server's first page`);
		const server = `server ${attempt.outcome ?? attempt.runtimeState}${attempt.expiresAt ? `, lease until ${attempt.expiresAt}` : ""}`;
		if (!attemptEnded(attempt) || !this.running.has(itemId))
			return held(`${local}; ${server}`);
		const path = this.path({ id: itemId, version: latest.version });
		const row = existsSync(path) ? readReceipt(path) : undefined;
		if (
			row?.attemptId !== latest.attemptId ||
			hasSettledOutcome(row) ||
			row.pendingCommitProof !== undefined ||
			row.pendingObservation !== undefined ||
			row.completionPending === true ||
			(row.pid && alive(row.pid)) ||
			(row.t3Turn && !(await this.stopExpiredT3(row)))
		)
			return held(`${local}; ${server}; its run could still be active`);
		this.log(
			"ended-run-released",
			itemId,
			`${local}; ${server}; no local process. Recovering its receipt so a fresh Attempt can start`,
		);
		row.note = orphanStopNote(row);
		await this.recoverOrphan(row, history);
		this.releasedAttempts.set(row.attemptId, row);
		this.running.delete(itemId);
		return { released: true, state: `${local}; ${server}` };
	}
	private turnEndRetryDelayMs(retry: number): number {
		return this.recovery.turnEndRetryDelayMs(retry);
	}
	private recoverPendingTurnEnd(row: Receipt, attempt: WorkAttempt) {
		return this.recovery.recoverPendingTurnEnd(row, attempt);
	}
	private runProviderRouteHost() {
		const runner = this;
		return {
			admission: this.admission,
			archiveEndedRun: this.archiveEndedRun.bind(this),
			get availability() {
				return runner.availability;
			},
			call: this.call,
			get configuredProbes() {
				return runner.configuredProbes;
			},
			devinStatus: this.devinStatus.bind(this),
			identityApproval: this.identityApproval.bind(this),
			get isCoordinated() {
				return runner.isCoordinated;
			},
			leases: this.leases,
			log: this.log,
			logSkipped: this.logSkipped.bind(this),
			needsProjectFolder: this.needsProjectFolder.bind(this),
			offers: this.offers,
			get options() {
				return runner.options;
			},
			get organizationPolicy() {
				return runner.organizationPolicy;
			},
			get ownerEnv() {
				return runner.ownerEnv;
			},
			placement: this.placement,
			get postedChoices() {
				return runner.postedChoices;
			},
			proof: this.proof,
			reassignRoutedWork: this.reassignRoutedWork.bind(this),
			get releasedAttempts() {
				return runner.releasedAttempts;
			},
			get routedSelections() {
				return runner.routedSelections;
			},
			routing: this.routing,
			save: this.save.bind(this),
			sourceFor: this.sourceFor.bind(this),
			t3Availability: this.t3Availability.bind(this),
		};
	}
	private runCheckoutHost() {
		const runner = this;
		return {
			get deps() {
				return runner.deps;
			},
			get directory() {
				return runner.directory;
			},
			log: this.log,
			offers: this.offers,
			get options() {
				return runner.options;
			},
			get ownerEnv() {
				return runner.ownerEnv;
			},
			get reportedMissingCheckouts() {
				return runner.reportedMissingCheckouts;
			},
			rules: this.rules,
			stopExpiredT3: this.stopExpiredT3.bind(this),
		};
	}
	private runAgentLaunchHost() {
		const runner = this;
		return {
			admission: this.admission,
			get budgets() {
				return runner.budgets;
			},
			call: this.call,
			get deps() {
				return runner.deps;
			},
			get directory() {
				return runner.directory;
			},
			finishPreparation: this.finishPreparation.bind(this),
			identityApproval: this.identityApproval.bind(this),
			get identityApprovals() {
				return runner.identityApprovals;
			},
			get identityRecheckAt() {
				return runner.identityRecheckAt;
			},
			set identityRecheckAt(value) {
				runner.identityRecheckAt = value;
			},
			get identityRegistration() {
				return runner.identityRegistration;
			},
			leases: this.leases,
			log: this.log,
			offers: this.offers,
			get organizationPolicy() {
				return runner.organizationPolicy;
			},
			get ownToolUnavailableSince() {
				return runner.ownToolUnavailableSince;
			},
			set ownToolUnavailableSince(value) {
				runner.ownToolUnavailableSince = value;
			},
			get ownerEnv() {
				return runner.ownerEnv;
			},
			get policy() {
				return runner.policy;
			},
			recordLimit: this.recordLimit.bind(this),
			recordUnpushedCommits: this.recordUnpushedCommits.bind(this),
			save: this.save.bind(this),
			saveBudgets: this.saveBudgets.bind(this),
			get stopping() {
				return runner.stopping;
			},
			get watchLease() {
				return runner.watchLease;
			},
		};
	}
	private runSteeringHost() {
		const runner = this;
		return {
			get budgets() {
				return runner.budgets;
			},
			call: this.call,
			get deps() {
				return runner.deps;
			},
			log: this.log,
			offers: this.offers,
			operatorUserId: this.operatorUserId.bind(this),
			get options() {
				return runner.options;
			},
			get organizationPolicy() {
				return runner.organizationPolicy;
			},
			get ownerEnv() {
				return runner.ownerEnv;
			},
			get pollMessages() {
				return runner.pollMessages;
			},
			get reportInspection() {
				return runner.reportInspection;
			},
			get running() {
				return runner.running;
			},
			save: this.save.bind(this),
			get sendSteps() {
				return runner.sendSteps;
			},
			get stopping() {
				return runner.stopping;
			},
		};
	}
	private runSettlementHost() {
		const runner = this;
		return {
			get budgets() {
				return runner.budgets;
			},
			call: this.call,
			captureIdentityLater: this.captureIdentityLater.bind(this),
			get deps() {
				return runner.deps;
			},
			get directory() {
				return runner.directory;
			},
			log: this.log,
			offers: this.offers,
			get options() {
				return runner.options;
			},
			get ownerEnv() {
				return runner.ownerEnv;
			},
			get queue() {
				return runner.queue;
			},
			get receipts() {
				return runner.receipts;
			},
			recordTurnRefusal: this.recordTurnRefusal.bind(this),
			get releasedAttempts() {
				return runner.releasedAttempts;
			},
			save: this.save.bind(this),
			saveBudgets: this.saveBudgets.bind(this),
			get stopping() {
				return runner.stopping;
			},
			turnEndRetryDelayMs: this.turnEndRetryDelayMs.bind(this),
		};
	}
	private async prepareAndRun(
		candidate: DispatchItem,
		reservation: MachineRunReservation,
		previous?: Receipt,
		adopt?: WorkAttempt,
		reads?: PollWorkReads,
	) {
		const path = this.path(candidate);
		// Continuing a run the previous runner left mid-turn: same Attempt,
		// same native session, same checkout.
		const adopted =
			adopt && previous?.attemptId === adopt.id ? previous : undefined;
		const pendingTurnEnd = adopted?.pendingTurnEnd;
		const savedResult =
			adopted?.phase === "settling" && isSettlementOutcome(adopted.outcome);
		const interrupted =
			previous &&
			previous.itemId === candidate.id &&
			previous.version === candidate.version &&
			retainsInterruptedWork(previous) &&
			previous.repo &&
			(previous.repoFree || this.deps.hasRepository(previous.repo)) &&
			resolve(previous.repo).startsWith(resolve(this.directory, "runs") + sep)
				? previous
				: undefined;
		const receipt: Receipt = {
			itemId: candidate.id,
			title: candidate.title,
			version: candidate.version,
			phase: "preparing",
			machineReservation: reservation.token,
			decisionResponseId:
				isRecord(candidate.metadata?.decisionContinuation) &&
				typeof candidate.metadata.decisionContinuation.responseId === "string"
					? candidate.metadata.decisionContinuation.responseId
					: undefined,
			nativeResumeCount: previous?.nativeResumeCount,
			admissionState: previous?.admissionState ?? "not_sent",
			...retainedCheckout(
				this.directory,
				candidate,
				previous,
				this.deps.hasRepository,
			),
			...(adopted
				? {
						phase: "admitted" as const,
						admissionState: "admitted" as const,
						attemptId: adopted.attemptId,
						sessionRecovery: adopted.sessionRecovery,
						firstTurnPending: adopted.firstTurnPending,
						session: adopted.session,
						acpSessionId: adopted.acpSessionId,
						executorKey: adopted.executorKey,
						model: adopted.model,
						nativeAgentTurn: adopted.nativeAgentTurn,
						pendingTurnEnd,
						pushConflictFollowUps: adopted.pushConflictFollowUps,
						resultCorrectionRequested: adopted.resultCorrectionRequested,
						unfinishedTurnFollowUp: adopted.unfinishedTurnFollowUp,
						answerBeforeResultCorrection: adopted.answerBeforeResultCorrection,
						tediTurn: adopted.tediTurn,
						...(adopted.session?.startsWith("t3:")
							? {
									t3Turn: adopted.t3Turn,
									limitState: adopted.limitState,
									limits: adopted.limits,
								}
							: {}),
						repo: adopted.repo,
						sourceRepo: adopted.sourceRepo,
						baseCommit: adopted.baseCommit,
						unpushedCommits: adopted.unpushedCommits,
						unpushedReason: adopted.unpushedReason,
						stepSeq: adopted.stepSeq,
						pricing: adopted.pricing,
						quotaBefore: adopted.quotaBefore,
						planUsageAtStart: adopted.planUsageAtStart,
						quotaStartedAt: adopted.quotaStartedAt,
						inheritedProviderSession: adopted.inheritedProviderSession,
						subscriptionUsage: adopted.subscriptionUsage,
						subscriptionShareUsd: adopted.subscriptionShareUsd,
						...(adopted.estimatedCostUsd !== undefined
							? { estimatedCostUsd: adopted.estimatedCostUsd }
							: {}),
						...(adopted.telemetry ? { telemetry: adopted.telemetry } : {}),
						...(adopted.runnerSample
							? { runnerSample: adopted.runnerSample }
							: {}),
						...(adopted.nativeActivity
							? { nativeActivity: adopted.nativeActivity }
							: {}),
					}
				: {}),
		};
		// Restore registration for a saved result without replaying its turn.
		if (savedResult)
			Object.assign(receipt, adopted, {
				machineReservation: reservation.token,
			});
		const laneState: PreparedRunState = {
			restoringSession: false,
			admitted: !!adopted,
			admissionSent: false,
			preflightPaused: false,
			turnEndDeferred: false,
			childFinished: false,
			acp: {},
			failureStep: "preparation",
		};
		try {
			const routed = await selectProviderRoute(
				this.runProviderRouteHost(),
				laneState,
				{
					candidate,
					reservation,
					previous,
					adopt,
					reads,
					path,
					adopted,
					pendingTurnEnd,
					savedResult,
					interrupted,
					receipt,
				},
			);
			if (!routed) return;
			const checkout = await prepareRunCheckout(
				this.runCheckoutHost(),
				laneState,
				routed,
			);
			if (!checkout) return;
			if (
				!savedResult &&
				this.offers.routeBackoff(
					routed.item,
					routed.executor,
					routed.selection.model,
				)
			) {
				laneState.preflightPaused = true;
				return;
			}
			const launched = await launchRunAgent(
				this.runAgentLaunchHost(),
				laneState,
				checkout,
			);
			if (!launched) return;
			const steered = await steerRun(
				this.runSteeringHost(),
				laneState,
				launched,
			);
			if (!steered) return;
			await settleRun(this.runSettlementHost(), laneState, steered);
		} catch (error) {
			if (laneState.restoringSession) {
				receipt.note = ("Session recovery interrupted: " + String(error)).slice(
					0,
					1800,
				);
				this.log("restart-resume-fallback", candidate.id, receipt.note);
				// Only the original executor can settle. A missing credential may
				// also prevent this last write. Never retry under another identity.
				if (
					!receipt.leaseRejected &&
					receipt.sessionRecovery === "attempted" &&
					receipt.executorKey === adopted?.executorKey &&
					!attemptEnded(adopt!)
				) {
					receipt.phase = "settling";
					receipt.interrupted = true;
					receipt.outcome = "expired";
					delete receipt.pendingCommitProof;
					delete receipt.laneResult;
					await this.settlement
						.settle(receipt)
						.catch((failure) =>
							this.log(
								"interruption-settlement-failed",
								candidate.id,
								String(failure),
							),
						);
				}
				this.leases.rejectLease(receipt);
				return;
			}
			if (error instanceof RestartSessionLost && laneState.admitted) {
				// Ends as interrupted, not failed: the next Attempt reuses this
				// checkout and reads this note as the earlier Attempt's result.
				receipt.interrupted = true;
				receipt.outcome = "expired";
				const progress = receipt.repo
					? await checkoutProgress(receipt.repo, receipt.baseCommit)
					: "";
				receipt.note = [
					error.message + ".",
					`Checkout: ${receipt.repo}.`,
					progress,
					"Read this Work's latest progress comments before continuing.",
				]
					.filter(Boolean)
					.join(" ")
					.slice(0, 1800);
				this.log("restart-session-lost", candidate.id, receipt.note);
				return;
			}
			if (error instanceof RunnerStoppingError && laneState.admitted) {
				// Leave the live fence and checkout for the replacement runner.
				laneState.preflightPaused = true;
				this.log(
					"restart-handoff",
					candidate.id,
					`Retained Attempt ${receipt.attemptId}`,
				);
				return;
			}
			if (error instanceof RunnerIdentityApprovalError) {
				receipt.note = error.message;
				await this.failOver(candidate, error);
				return;
			}
			if (
				error instanceof CliReadError &&
				error.code === "WORK_WRITE_CLIENT_BUG"
			) {
				laneState.preflightPaused = true;
				receipt.note = error.message;
				this.log("work-write-client-bug", candidate.id, error.message);
				return;
			}
			if (
				error instanceof AgentTurnUnconfirmedError &&
				(laneState.admitted || !laneState.admissionSent)
			) {
				laneState.preflightPaused = true;
				receipt.note = error.message;
				this.log("t3-turn-unconfirmed", candidate.id, error.message);
				if (laneState.admitted && receipt.t3Turn) this.save(path, receipt);
				return;
			}
			if (error instanceof LocalExecutorPreflightError) {
				laneState.preflightPaused = true;
				this.logSkipped(candidate, error.message);
				if (adopted) {
					receipt.phase = "admitted";
					delete receipt.outcome;
					receipt.note = String(error).slice(0, 1800);
					this.log("restart-resume-paused", candidate.id, receipt.note);
				}
				return;
			}
			receipt.failure = runnerFailure(
				error,
				laneState.failureStep,
				typeof receipt.routing?.configuredModel === "string"
					? receipt.routing.configuredModel
					: undefined,
			);
			if (receipt.failure.detail)
				receipt.note = `${receipt.failure.detail} ${receipt.note ?? ""}`.trim();
			receipt.outcome = receipt.interrupted
				? "expired"
				: error instanceof WorkRevisedDuringPreparationError ||
					  error instanceof RunnerStoppingError
					? "cancelled"
					: "failed";
			if (
				!laneState.admitted &&
				laneState.admissionSent &&
				receipt.admissionState === "unknown" &&
				error instanceof CliReadError &&
				([400, 401, 403, 409, 422, 429].includes(error.status ?? 0) ||
					[
						"BAD_REQUEST",
						"UNAUTHORIZED",
						"FORBIDDEN",
						"CONFLICT",
						"EXTERNAL_AGENT_IDENTITY_REQUIRED",
					].includes(error.code ?? ""))
			)
				receipt.admissionState = "rejected";
			receipt.note = String(error).slice(0, 1800);
			const unavailableWait =
				!laneState.admitted &&
				!laneState.admissionSent &&
				(laneState.agentUnavailableUntil ?? 0) > Date.now();
			const admissionRefusal =
				(laneState.admissionSent && /\bNOT_ELIGIBLE\b/.test(String(error))) ||
				(error instanceof Error &&
					/^(Admission not ready:|Complete Attempt history is unavailable)/.test(
						error.message,
					));
			if (
				!laneState.admitted &&
				!laneState.admissionSent &&
				!admissionRefusal &&
				!(
					receipt.routing?.tier && error instanceof LocalExecutorCapacityError
				) &&
				!(error instanceof WorkRevisedDuringPreparationError) &&
				!(error instanceof RunnerStoppingError) &&
				// A busy agent already paused its lane after its own retries; the
				// Work is not broken, so it is not backed off on top of that.
				!(error instanceof AgentUnavailable)
			) {
				const sameFailure =
					previous?.preparationFailure?.message === receipt.note;
				if (unavailableWait) {
					// The lane's one logged wait covers this Work: it is retried
					// when the pause ends and gains no backoff of its own.
					receipt.preparationFailure = {
						message: receipt.note,
						count: sameFailure ? previous!.preparationFailure!.count : 1,
						retryAt: laneState.agentUnavailableUntil!,
					};
				} else {
					const count = sameFailure
						? previous!.preparationFailure!.count + 1
						: 1;
					receipt.preparationFailure = {
						message: receipt.note,
						count,
						retryAt:
							Date.now() +
							Math.min(60 * 60_000, 60_000 * 2 ** Math.min(count - 1, 6)),
					};
					this.log(
						"preparation-deferred",
						candidate.id,
						`Preparation failed ${count} time(s) the same way; retry after ${new Date(receipt.preparationFailure.retryAt).toISOString()}: ${receipt.note}`,
					);
				}
			}
			if (!laneState.admitted && admissionRefusal) {
				receipt.admissionRefusals = (previous?.admissionRefusals ?? 0) + 1;
				const backoff = admissionRetryAt(receipt.admissionRefusals);
				receipt.admissionRetryAt = receipt.notBeforeDeferred
					? notBeforeRetryAt(receipt.note ?? "", backoff)
					: backoff;
			}
			if (
				!laneState.admitted &&
				!receipt.notBeforeDeferred &&
				!(error instanceof WorkRevisedDuringPreparationError) &&
				!(error instanceof RunnerStoppingError) &&
				!(error instanceof RestartResumeFallback)
			)
				this.events.admissionErrors.set(
					candidate.id,
					receipt.note ?? String(error),
				);
			if (unavailableWait) return;
			this.log(
				error instanceof WorkRevisedDuringPreparationError ||
					error instanceof RunnerStoppingError
					? "superseded"
					: error instanceof RestartResumeFallback
						? "restart-resume-fallback"
						: receipt.notBeforeDeferred
							? "not-before-deferred"
							: "skipped-or-failed",
				candidate.id,
				receipt.note,
			);
		} finally {
			laneState.providerRequests?.close("attempt_ended");
			laneState.ownKeyRelay?.close();
			await laneState.nativeAgent?.close();
			await closeAcpLaneState(laneState.acp);
			laneState.adoptedLease?.();
			laneState.childFinished = true;
			this.finishPreparation(candidate.id);
			laneState.lease?.update({ spawned: false });
			if (laneState.killTimer) clearTimeout(laneState.killTimer);
			if (laneState.stepTimer) clearInterval(laneState.stepTimer);
			if (laneState.stopKillTimer) clearTimeout(laneState.stopKillTimer);
			if (receipt.attemptId && this.releasedAttempts.has(receipt.attemptId)) {
				laneState.lease?.stop();
				return;
			}
			const stop =
				laneState.lease?.stop ??
				(laneState.admitted && !receipt.interrupted
					? this.leases.keepLease(receipt)
					: undefined);
			try {
				if (
					laneState.admitted &&
					laneState.stepLog &&
					!leaseWritesStopped(receipt) &&
					!laneState.preflightPaused &&
					!laneState.turnEndDeferred
				) {
					laneState.stepLog.add(
						"finished",
						`Agent run ended: ${receipt.outcome}`,
					);
					// The turn-end message check is complete. A best-effort progress
					// write must never hold the terminal receipt or its settlement.
					void laneState.stepLog
						.finish()
						.catch((error) =>
							this.log(
								"run-steps-failed",
								candidate.id,
								String(error).slice(0, 400),
							),
						);
				}
				await laneState.recordingCommits;
				if (laneState.admitted && !laneState.turnEndDeferred)
					await this.recordUnpushedCommits(receipt);
			} finally {
				stop?.();
			}
			if (receipt.leaseRejected) {
				this.leases.releaseExpired(receipt, true);
				return;
			}
			if (laneState.admitted && receipt.sessionRecovery === "pending") {
				if (!savedResult) {
					receipt.phase = "admitted";
					delete receipt.outcome;
					delete receipt.interrupted;
					delete receipt.pendingCommitProof;
				}
				this.save(path, receipt);
				return;
			}
			if (
				laneState.admitted &&
				!laneState.preflightPaused &&
				!laneState.turnEndDeferred
			) {
				if (!isSettlementOutcome(receipt.outcome)) {
					receipt.outcome = receipt.interrupted ? "expired" : "failed";
					receipt.failure ??= {
						category: "runner_error",
						step: laneState.failureStep,
						source: "runner",
					};
					receipt.note =
						receipt.note ||
						"Run ended without a terminal outcome; local work retained";
				}
				receipt.phase = "settling";
				// The same atomic receipt save now carries the terminal outcome.
				if (receipt.nativeAgentTurn?.terminal) delete receipt.nativeAgentTurn;
				this.save(path, receipt);
				await this.settlement.settle(receipt);
			} else if (
				laneState.admitted &&
				(laneState.preflightPaused || laneState.turnEndDeferred)
			) {
				// Preserve the admitted Attempt without entering settling or
				// invoking settlement without an outcome.
				receipt.phase = "admitted";
				delete receipt.outcome;
				if (laneState.turnEndDeferred) {
					// Resume needs the live-attempt receipt shape: no pending
					// proof and no terminal outcome.
					delete receipt.pendingCommitProof;
					delete receipt.failure;
				}
				this.save(path, receipt);
			} else if (
				receipt.phase !== "settled" &&
				(!laneState.preflightPaused || receipt.session)
			) {
				receipt.phase = "deferred";
				if (!laneState.admissionSent && interrupted) {
					// Keep correlation only; a fresh admission still owns the next lease and PID.
					Object.assign(receipt, {
						repo: interrupted.repo,
						sourceRepo: interrupted.sourceRepo,
						baseCommit: interrupted.baseCommit,
						session: interrupted.session,
						executorKey: interrupted.executorKey,
						attemptId: interrupted.attemptId,
						retainedAttemptId: interrupted.retainedAttemptId,
						admissionState: interrupted.admissionState,
						processIdentity: interrupted.processIdentity,
						outcome: interrupted.outcome,
						transportInterrupted: interrupted.transportInterrupted,
						laneResult: interrupted.laneResult,
					});
				}
			}
			if (receipt.admissionState === "unknown" && !this.stopping) {
				try {
					await this.resolveUnknownAdmission(receipt);
				} catch (error) {
					// Retain the recovered fence so the next pass retries settlement.
					this.log(
						"admission-recovery-deferred",
						receipt.itemId,
						String(error),
					);
				}
			}
			if (!laneState.preflightPaused && !laneState.turnEndDeferred)
				this.maintenance.scheduleCleanup(receipt, true);
			// A pre-flight pause before preparation has no receipt to update.
			if (!laneState.preflightPaused || receipt.session)
				this.save(path, receipt);
		}
	}
	/** The person signed in on this runner, asked when a task has no user owner. */
	private operatorUserId(item: DispatchItem) {
		if (item.accountableOwnerType === "user" && item.accountableOwnerId) return;
		const at = this.options.scope.indexOf("--workspace");
		const { workspace } = resolveCliSelectors(
			{ workspace: at < 0 ? undefined : this.options.scope[at + 1] },
			{ fallbackWorkspace: "" },
		);
		return workspace ? readWorkspaceCredentials(workspace)?.loginId : undefined;
	}
	/**
	 * Make a parked revision visible: record the hold on the Work, which takes
	 * it off the ready list until someone revises it, and ask its owner once.
	 * Each step starts from the server's state, so a restart or a lost response
	 * repeats nothing. Returns whether it spent a read.
	 */
	private async recordHold(receipt: Receipt, reason: string) {
		const key = `hold:${receipt.itemId}:${receipt.version}`;
		if (Date.now() < (this.recheckAfter.get(key) ?? 0)) return false;
		try {
			const { workItem } = await this.call<{ workItem: DispatchItem }>([
				"work",
				"get",
				receipt.itemId,
				"--input",
				'{"detail":"full"}',
			]);
			if (workItem?.id !== receipt.itemId)
				throw new Error("Hold could not read its Work");
			const plan = dispatchPlan(workItem).data;
			const held =
				plan?.state === "held" &&
				plan.reason === reason &&
				workItem.version === receipt.version + 1;
			// A finished or revised Work has nothing left to hold or ask about.
			if (
				workItem.disposition === "accepted" &&
				(held || workItem.version === receipt.version)
			) {
				if (workItem.activeAttempt && leaseMayBeLive(workItem.activeAttempt)) {
					this.holdRecheck(key);
					return true;
				}
				const note = (receipt.completionError ?? receipt.note)?.slice(0, 1000);
				let version = workItem.version;
				if (!held) {
					const updated = await this.call<{ version?: unknown }>([
						"work",
						"edit",
						receipt.itemId,
						"--input",
						JSON.stringify({
							expectedWorkItemVersion: version,
							laneDispatch: {
								state: "held",
								reason,
								...(note ? { note } : {}),
							},
						}),
					]);
					if (typeof updated?.version !== "number")
						throw new Error("Hold returned no Work version");
					version = updated.version;
				}
				const request = laneHoldRequest(
					{ ...workItem, version },
					{ reason, note },
					this.operatorUserId(workItem),
				);
				if (request) {
					const created = await this.call<{ id?: unknown }>([
						"work",
						"interaction-create",
						"--input",
						JSON.stringify(request),
					]);
					if (typeof created?.id !== "string")
						throw new Error("Hold request returned no id");
					this.log("owner-request", receipt.itemId, `Request ${created.id}`);
				}
				this.log("hold-recorded", receipt.itemId, reason);
			}
			receipt.holdRecorded = true;
			this.save(
				this.path({ id: receipt.itemId, version: receipt.version }),
				receipt,
			);
		} catch (error) {
			this.holdRecheck(key);
			this.log("hold-record-failed", receipt.itemId, String(error));
		}
		return true;
	}
	/**
	 * A run that can only continue after a date: record that date as the Work's
	 * start date, so no runner is handed the Work earlier and readiness says
	 * why. Starts from the server's state, so a restart repeats nothing; a Work
	 * that was revised or already waits at least that long is left alone.
	 * Returns whether it spent a read.
	 */
	private async recordNotBefore(receipt: Receipt, notBefore: string) {
		const key = `not-before:${receipt.itemId}:${receipt.version}`;
		if (Date.now() < (this.recheckAfter.get(key) ?? 0)) return false;
		try {
			const { workItem } = await this.call<{ workItem: DispatchItem }>([
				"work",
				"get",
				receipt.itemId,
				"--input",
				'{"detail":"full"}',
			]);
			if (workItem?.id !== receipt.itemId)
				throw new Error("Start date could not read its Work");
			if (
				workItem.disposition === "accepted" &&
				workItem.version === receipt.version &&
				!(
					workItem.startAt &&
					Date.parse(workItem.startAt) >= Date.parse(notBefore)
				)
			) {
				if (workItem.activeAttempt && leaseMayBeLive(workItem.activeAttempt)) {
					this.holdRecheck(key);
					return true;
				}
				const updated = await this.call<{ version?: unknown }>([
					"work",
					"edit",
					receipt.itemId,
					"--input",
					JSON.stringify({
						expectedWorkItemVersion: workItem.version,
						startAt: notBefore,
					}),
				]);
				if (typeof updated?.version !== "number")
					throw new Error("Start date returned no Work version");
				this.log("not-before-recorded", receipt.itemId, notBefore);
				const reason =
					receipt.laneResult?.outcome === "deferred"
						? receipt.laneResult.reason.slice(0, 1000)
						: "";
				await this.call([
					"work",
					"comment",
					receipt.itemId,
					"--body",
					`The agent reported that this task cannot continue before ${notBefore}: ${reason}\nThe runner set that as the task's start date, so no runner starts it earlier. Clear or change the start date to start it sooner.`,
				]).catch((error) =>
					this.log("not-before-comment-failed", receipt.itemId, String(error)),
				);
			}
			receipt.notBeforeRecorded = true;
			this.save(
				this.path({ id: receipt.itemId, version: receipt.version }),
				receipt,
			);
		} catch (error) {
			this.holdRecheck(key);
			this.log("not-before-record-failed", receipt.itemId, String(error));
		}
		return true;
	}
	/** Raise or reuse the one owner request a delegation skip needs. */
	private async requestDelegation(item: DispatchItem, reason: string) {
		if (!reason.startsWith(OWNER_HOLD)) return;
		const request = laneDelegationRequest(
			item,
			reason,
			this.operatorUserId(item),
		);
		if (!request) return;
		const key = `${item.id}:${item.version}:${request.requestedFrom.id}`;
		if (this.delegationRequests.has(key)) return;
		const receipt = join(
			this.directory,
			`delegation-${createHash("sha256").update(key).digest("hex")}.state`,
		);
		if (existsSync(receipt)) return;
		try {
			const created = await this.call<{ id: string }>([
				"work",
				"interaction-create",
				"--input",
				JSON.stringify(request),
			]);
			if (typeof created.id !== "string")
				throw new Error("Delegation request returned no id");
			this.delegationRequests.set(key, created.id);
			writeFileSync(`${receipt}.tmp`, JSON.stringify({ key, id: created.id }), {
				mode: 0o600,
			});
			renameSync(`${receipt}.tmp`, receipt);
			this.log("owner-request", item.id, `Request ${created.id}`);
		} catch (error) {
			this.log("owner-request-failed", item.id, String(error));
		}
	}
	private async holdForLogin(): Promise<boolean> {
		const at = this.options.scope.indexOf("--workspace");
		const { workspace } = resolveCliSelectors(
			{ workspace: at < 0 ? undefined : this.options.scope[at + 1] },
			{ fallbackWorkspace: "" },
		);
		if (!workspace) return false;
		const credential = readWorkspaceCredentials(workspace);
		const { signInReason } = storedLoginHealth(credential);
		if (!credential || !signInReason) return false;
		const status =
			signInReason === "renewal-uncertain"
				? await this.deps.confirmLogin(workspace, credential)
				: "rejected";
		const held = status !== "usable";
		const key = loginRecoveryKey(workspace, credential);
		const latest = readWorkspaceCredentials(workspace);
		if (!latest || loginRecoveryKey(workspace, latest) !== key) return held;
		const lock = await acquireCredentialLock(`login-recovery:${key}`);
		if (!lock) return held;
		try {
			const state = readLoginRecovery(key) ?? { status, checkedAt: Date.now() };
			if (state.decision?.requestId) return held;
			if (Date.now() < (state.notifyAfter ?? 0)) return held;
			state.notifyAfter = Date.now() + 60_000;
			saveLoginRecovery(key, state);
			if (!state.decision) {
				const { receipts } = this.scanReceipts();
				const reporter =
					receipts.find(
						(row) =>
							row.session &&
							row.executorKey &&
							row.attemptId &&
							row.phase === "running",
					) ??
					receipts.find(
						(row) => row.session && row.executorKey && row.attemptId,
					);
				if (!reporter?.session || !reporter.executorKey) {
					this.log(
						"login-blocked",
						undefined,
						`Run tedix login --workspace ${workspace}; no admitted reporting session is available for a Decision`,
					);
					return held;
				}
				// Keep the same creator/session and content after an uncertain response:
				// the existing Interaction deduplication then returns the same Decision.
				state.decision = {
					session: reporter.session,
					executorKey: reporter.executorKey,
					workItemId: reporter.itemId,
				};
				saveLoginRecovery(key, state);
			}
			const decision = state.decision;
			const request = await this.call<{ id: string }>(
				[
					"work",
					"interaction-create",
					"--input",
					JSON.stringify({
						workItemId: decision.workItemId,
						kind: "input",
						subject: `Sign in again on ${hostname()}`,
						prompt: `Terminal fallback on ${hostname()}: tedix login --workspace ${workspace}`,
						reason:
							"Only you can complete sign-in and consent to keep this machine connected.",
						notificationReason: "failure",
						requestedFrom: { type: "user", id: credential.loginId },
						metadata: {
							source: "stored-login-renewal",
							cardContent:
								"Open the Tedix app on that Mac and sign in again to keep tasks running.",
							renewalKey: key,
							workspace,
							machine: hostname(),
						},
					}),
				],
				decision.session,
				decision.executorKey,
			);
			if (typeof request.id !== "string")
				throw new Error("Login Decision returned no request id");
			decision.requestId = request.id;
			saveLoginRecovery(key, state);
			this.log(
				"login-blocked",
				decision.workItemId,
				`Sign-in Decision ${request.id}; renewal blocked until the login changes`,
			);
		} finally {
			lock.release();
		}
		return held;
	}
	private async recordUnpushedCommits(receipt: Receipt) {
		// Any kind of task can commit: a documentation task that could not push
		// left its commit in a checkout nothing had on record.
		if (!receipt.repo || receipt.repoFree) return;
		try {
			const commits = await this.deps.unpushedCommits(receipt.repo);
			receipt.unpushedCommits = commits;
			const path = this.path({ id: receipt.itemId, version: receipt.version });
			this.save(path, receipt);
			const signature = JSON.stringify([receipt.repo, commits]);
			if (!commits.length || receipt.unpushedCommented === signature) return;
			const ref = evictedLaneRef(receipt.repo);
			const fetchArgs = [receipt.sourceRepo ?? this.options.repo, ref]
				.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
				.join(" ");
			await this.call(
				[
					"work",
					"comment",
					receipt.itemId,
					`Unpushed commits retained for Attempt ${receipt.attemptId}: ${commits.join(", ")}. Checkout: ${receipt.repo}. If the runner removes the checkout while it still holds these commits, it saves them in the dispatcher's source repository at ${ref}. To fetch them:\n\n\`\`\`sh\ngit fetch ${fetchArgs}\n\`\`\``,
				],
				receipt.session,
				receipt.executorKey,
			);
			receipt.unpushedCommented = signature;
			this.save(path, receipt);
		} catch (error) {
			this.log("unpushed-record-deferred", receipt.itemId, String(error));
		}
	}
	/**
	 * A runner whose folder is no Git repository gives every task an empty
	 * folder, so it can write documents and answers but not change code.
	 */
	private needsProjectFolder(item: DispatchItem): string | undefined {
		return item.workKind === "coding" &&
			!requiredRepository(item) &&
			!this.deps.hasRepository(this.options.repo)
			? "This computer has no project folder; code tasks need one"
			: undefined;
	}
	private recoverUndeclaredResult(receipt: Receipt) {
		return this.recovery.recoverUndeclaredResult(receipt);
	}
	private archiveEndedRun(
		receipt: Receipt,
		attempt: WorkAttempt,
		ownRun = false,
	) {
		return this.recovery.archiveEndedRun(receipt, attempt, ownRun);
	}
	private readonly settlement: RunnerSettlement;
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
	private reconcileOpenCodeTerminalEvidence(
		receipt: Receipt,
		evidence: Extract<
			OpenCodeTerminalEvidence,
			{ kind: "terminal_result" | "terminal_error" }
		>,
	) {
		return this.recovery.reconcileOpenCodeTerminalEvidence(receipt, evidence);
	}
	private readonly settlements = new Map<string, Promise<void>>();
	private resolveUnknownAdmission(receipt: Receipt) {
		return this.recovery.resolveUnknownAdmission(receipt);
	}
	private recoverOrphan(
		receipt: Receipt,
		known?: { data: WorkAttempt[]; nextCursor: string | null },
	) {
		return this.recovery.recoverOrphan(receipt, known);
	}
	private retrySettlement(receipt: Receipt) {
		return this.recovery.retrySettlement(receipt);
	}
	drain(deadlineMs = Number.POSITIVE_INFINITY): Promise<boolean> {
		return this.lifecycle.drain(deadlineMs);
	}
	inFlight(): string[] {
		return this.lifecycle.inFlight();
	}
}

/**
 * How long a stopping runner waits for in-flight work. The replacement runner
 * waits on this executor's lock meanwhile, so an unbounded drain froze the
 * lane for a whole model turn (claude-code, 5 Nov 2026: 61 minutes).
 */
export const LANE_STOP_DRAIN_MS = RUNNER_STOP_DRAIN_MS;

export async function serveWork(
	args: string[],
	installedVersion: () =>
		| string
		| undefined
		| Promise<string | undefined> = newerInstalledVersion(),
	deps?: Partial<RunnerDeps>,
): Promise<number> {
	return runServeLifecycle(WorkRunner, args, installedVersion, deps);
}
