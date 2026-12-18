import {
	createDispatcherCall,
	type DispatcherCall,
} from "./lane-dispatch-gateway";
import { LaneResultProof } from "./lane-result-proof";
import { RunnerPlacement } from "./lane-dispatch-policy";
import { RunMaintenance } from "./lane-run-maintenance";
import { RunnerLog } from "./runner-log";
import { DispatcherRules } from "./lane-dispatch-rules";
import { type ServeOptions } from "./lane-serve-options";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { WorkWaitResultSchema } from "@tedix/api-contract/schemas/work-wait";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import * as z from "zod";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityCommand } from "./antigravity-config";
import {
	localExecutors,
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_PERMISSION_FAILURE_NOTE,
	type LocalExecutor,
	type ExecutorAvailability,
} from "./lane-routing";
import {
	executorBackoff,
	type AttemptQuotaSample,
	type ExecutorBudgets,
} from "./scheduler-pacing";
import {
	cachedExecutorProbe,
	probeExecutorVersion,
} from "./lane-executor-probe";
import { cachedExecutorPreflight } from "./lane-executor-preflight";
import { devinAvailability } from "./devin-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { childLaneWorker } from "./lane-child-worker";
import { createLeaseWatch } from "./lane-leases";
import { machineToolsIdentity } from "./machine-tools-identity";
import { type LocalDispatcherHealth } from "./dispatcher-health";
import { recordDispatcherNextCheck } from "./dispatcher-health-record";
import {
	readDispatcherIdentityApprovals,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import { type UnavailableRunner } from "./lane-idle";
import type { Receipt } from "./lane-receipts";
import {
	type DispatchItem,
	HELD_ITEM_RECHECK_MS,
	requiredRepository,
	revisionDispatchSkip,
} from "./lane-dispatch-skips";
import {
	requestedRun,
	serialCalls,
	READ_CEILING_MS,
	latestLeaseAttempt,
} from "./lane-dispatch-calls";
import { type RunnerDeps, defaultDeps } from "./runner-deps";
import { alive } from "./lane-processes";
import { evictedLaneRef } from "./lane-worktree-cleanup";
import { RunnerToolChoice } from "./runner-placement";
import { RunnerOffers } from "./runner-offers";
import { RunnerLeases } from "./runner-leases";
import { RunnerSettlement } from "./runner-settlement";
import { settlementKey } from "./runner-settlement-helpers";
import { RunnerAdmission } from "./runner-admission";
import { createLaneStorage } from "./lane-storage";
import { createLaneRecovery } from "./lane-recovery";
import { createLaneServeLifecycle } from "./lane-serve-lifecycle";
import { runDispatchPass } from "./runner-tick";
import { startRequestedWork } from "./runner-request";
import { wakeRunner } from "./runner-reassignment";
import { prepareAndRun } from "./runner-run";

/** Owns the per-runner state and wires the dispatch and execution stages together. */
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

	readonly running = new Map<string, Promise<void>>();
	private identityReads = new Set<Promise<void>>();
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
	/** Work revisions whose owner delegation comment was already read. */
	readonly delegated = new Set<string>();
	unavailable = new Map<LocalExecutor, UnavailableRunner>();
	readonly identityApprovals: Record<string, string>;
	peerIdentityApprovals: Record<string, string> = {};
	identityRecheckAt = 0;
	readonly identityRegistration = new Map<
		string,
		ReturnType<typeof serialCalls>
	>();
	health: LocalDispatcherHealth[] = [];
	healthCheckedAt = 0;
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
	private renewLease: ReturnType<typeof createLaneHeartbeat>;
	private latestAttempt: ReturnType<typeof latestLeaseAttempt>;
	readonly watchLease: ReturnType<typeof createLeaseWatch>;
	private readonly startedAt = Date.now();
	/** Lease renewals for runs a previous runner left, by Attempt ID. */
	private bridgedLeases = new Map<string, () => void>();
	private refusedBridges = new Set<string>();
	readonly sendSteps: ReturnType<typeof createLaneStepSender>;
	readonly pollMessages: ReturnType<typeof createLaneStepSender>;
	readonly reportInspection: ReturnType<typeof createLaneInspectionReporter>;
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
		this.renewLease = this.deps.createHeartbeat(options.scope);
		this.latestAttempt = latestLeaseAttempt(
			options.scope,
			deps.cli ? { env: this.ownerEnv, read: deps.cli } : undefined,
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
	get admissionClosed() {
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
	captureIdentityLater(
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
	saveBudgets() {
		const path = join(this.directory, "budgets.state");
		writeFileSync(`${path}.tmp`, JSON.stringify(this.budgets), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
		this.offers.reportProviderAllowances();
	}
	recordLimit(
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

	recordTurnRefusal(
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
		const now = Date.now();
		if (this.itemFailureHolds.size > 256)
			for (const [held, at] of this.itemFailureHolds)
				if (at <= now) this.itemFailureHolds.delete(held);
		this.itemFailureHolds.set(key, until);
	}
	holdRecheck(key: string, until?: number) {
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
	sourceFor(required: string) {
		return this.storage.sourceFor(required);
	}
	availableRepository(item: DispatchItem) {
		return this.storage.availableRepository(item);
	}
	/** Project-only runners can keep the server filter. Repository runners
	 * check the Work's target after listing, including across projects. */
	async acceptedProject() {
		return this.options.project && !(await this.registeredSources()).size
			? this.options.project
			: undefined;
	}
	async pollRevisionSkip(item: DispatchItem) {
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
	path(item: Pick<DispatchItem, "id" | "version">) {
		return this.storage.path(item);
	}
	readonly leases: RunnerLeases;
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
			archiveEndedRun: (
				...args: Parameters<WorkRunner["recovery"]["archiveEndedRun"]>
			) => this.recovery.archiveEndedRun(...args),
			reconcileUsage: (row: Receipt) => this.recovery.reconcileUsage(row),
			renewLease: this.renewLease,
			log: this.log,
			save: this.save.bind(this),
			path: this.path.bind(this),
			maintenance: this.maintenance,
			watchLease: this.watchLease,
		};
	}
	scanReceipts() {
		return this.storage.scanReceipts();
	}
	save(path: string, receipt: Receipt) {
		return this.storage.save(path, receipt);
	}
	finishPreparation(itemId: string) {
		this.preparing.delete(itemId);
		const requested = requestedRun.getStore();
		if (requested) requested.direct = false;
	}
	/**
	 * A pass walks items one call at a time. Allow a full read at the start
	 * of the pass and around each call, even when there are no runs to renew.
	 */
	notePassProgress() {
		if (!this.ticking || this.stopping) return;
		recordDispatcherNextCheck(
			this.directory,
			new Date(Date.now() + READ_CEILING_MS).toISOString(),
		);
	}
	cooldownUntil() {
		return this.lifecycle.cooldownUntil();
	}
	nextTickDelayMs(now = Date.now()) {
		return this.lifecycle.nextTickDelayMs(now);
	}
	tick() {
		return runDispatchPass(this);
	}
	/**
	 * Starts the Work Item a person asked for in chat when its request arrives,
	 * also in the middle of a pass, and without waiting in the call queue. An
	 * item this runner already knows, or may not take now, is left to the pass.
	 * On shutdown or update, return false so the request stays in the folder
	 * for the replacement runner.
	 */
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
		};
	}
	async recordUnpushedCommits(receipt: Receipt) {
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
	needsProjectFolder(item: DispatchItem): string | undefined {
		return item.workKind === "coding" &&
			!requiredRepository(item) &&
			!this.deps.hasRepository(this.options.repo)
			? "This computer has no project folder; code tasks need one"
			: undefined;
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
