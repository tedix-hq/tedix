import type { DispatcherRules } from "./lane-dispatch-rules";
import { agentTraits } from "./agent-traits";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	LocalExecutorPreflightError,
	type LocalExecutor,
} from "./lane-routing";
import { allowanceForRouting, nearLimitFor } from "./scheduler-pacing";
import { machineToolsIdentity } from "./machine-tools-identity";
import { dispatcherReporterId } from "./dispatcher-health";
import { type ToolLoad } from "./lane-tool-load";
import { isSharedDeferral } from "./lane-deferrals";
import type { WorkAttempt, Receipt } from "./lane-receipts";
import {
	type QueueReadiness,
	type PollWorkReads,
	type DispatchItem,
	requiredRepository,
	assignedExecutor,
} from "./lane-dispatch-skips";
import { type RunnerDeps } from "./runner-deps";
import { MIN_FREE_DISK_BYTES } from "./lane-worktree";
import { tryRunFolderLock } from "./lane-run-guard";
import type { WorkRunner } from "./work-runner";

/**
 * The owner revised the Work, or another runner moved it to another tool,
 * while this runner prepared it. Not an execution failure: the next poll
 * admits the new revision on whichever tool it is assigned to.
 */
export class WorkRevisedDuringPreparationError extends Error {
	constructor(prepared: number, current: unknown) {
		super(
			`Work revised from ${prepared} to ${String(current)} while this runner prepared it; the new revision is admitted next. No model turn launched`,
		);
	}
}

/**
 * Reassignment keeps the Work version, so a version check alone misses it;
 * on 2 Dec 2026 a Work moved to codex still started on claude-code.
 */
class WorkReassignedDuringPreparationError extends WorkRevisedDuringPreparationError {
	constructor(prepared: unknown, current: unknown) {
		super(0, 0);
		this.message = `Work moved from ${String(prepared)} to ${String(current)} while this runner prepared it; its assigned tool admits it next. No model turn launched`;
	}
}

/** A stopping runner hands prepared Work back instead of launching it. */
export class RunnerStoppingError extends Error {
	constructor() {
		super("The runner stopped during Work preparation. No model turn launched");
	}
}

export class RunnerAdmission {
	constructor(private readonly host: ReturnType<WorkRunner["admissionHost"]>) {}

	private attemptLimitHolds = new Map<
		string,
		{ version: number; grantCount: number; reason: string }
	>();

	rememberAttemptLimit(item: DispatchItem, readiness: QueueReadiness) {
		if (readiness.ready || !readiness.attemptLimitReached) return false;
		// Older servers omit the grant count. Keep checking in that case so
		// their owner-granted retries still work.
		const hold = this.attemptLimitHolds.get(item.id);
		if (
			item.attemptGrantCount !== undefined &&
			(!hold ||
				hold.version < item.version ||
				(hold.version === item.version &&
					hold.grantCount < item.attemptGrantCount))
		) {
			const reason = readiness.reasons[0]?.detail ?? "Attempt limit reached";
			this.attemptLimitHolds.set(item.id, {
				version: item.version,
				grantCount: item.attemptGrantCount,
				reason,
			});
			this.host.log(
				"attempt-limit-read",
				item.id,
				reason,
				undefined,
				item.version,
			);
		}
		return true;
	}

	attemptLimitHold(item: DispatchItem) {
		const hold = this.attemptLimitHolds.get(item.id);
		if (
			hold?.version === item.version &&
			hold.grantCount === item.attemptGrantCount
		)
			return hold.reason;
	}

	/**
	 * The one check that decides whether an executor may take a new run now.
	 * Returns the first refusal reason, or undefined when it has capacity.
	 */
	private capacityRefusal(
		executor: LocalExecutor,
		load: Record<LocalExecutor, ToolLoad>,
		now: number,
	): string | undefined {
		const tool = this.host.policy.tools?.[executor];
		const budget = this.host.budgets[executor];
		const allowance = allowanceForRouting(
			this.host.policy,
			executor,
			budget,
			now,
		);
		if (this.host.availability[executor]?.available !== true)
			return (
				this.host.availability[executor]?.reason ??
				`${executor} is not available`
			);
		if (this.host.identityApproval(executor))
			return `${executor} is waiting for identity approval`;
		if ((budget?.backoffUntil ?? 0) > now)
			return `${executor} is in backoff until ${new Date(budget!.backoffUntil!).toISOString()}`;
		if (this.host.unavailable.has(executor))
			return `${executor} is unavailable`;
		if (
			tool?.maxRunning !== undefined &&
			(load[executor]?.running ?? 0) >= tool.maxRunning
		)
			return `${executor} is at its run limit (${tool.maxRunning})`;
		if (allowance.pace?.floorReached)
			return `${executor} has reached its usage pace floor`;
		if (
			budget &&
			now - budget.observedAt <= this.host.policy.signalMaxAgeMs &&
			(allowance.nearLimitLeft ?? Infinity) <=
				nearLimitFor(this.host.policy, executor)
		)
			return `${executor} is near its usage limit`;
		return undefined;
	}

	hasToolCapacity(
		executor: LocalExecutor,
		load: Record<LocalExecutor, ToolLoad>,
		now: number,
	): boolean {
		return this.capacityRefusal(executor, load, now) === undefined;
	}

	diskHoldReason(path = this.host.directory) {
		const freeBytes = this.host.deps.freeDiskBytes(path);
		if (freeBytes < MIN_FREE_DISK_BYTES)
			return `At least ${MIN_FREE_DISK_BYTES / 1e9} GB of free disk space is required (${(freeBytes / 1e9).toFixed(1)} GB available); new runs are held`;
	}

	async execute(
		candidate: DispatchItem,
		previous?: Receipt,
		adopt?: WorkAttempt,
		reads?: PollWorkReads,
	) {
		if (!adopt && this.host.admissionClosed) return;
		if (this.host.maintenance.has(candidate.id)) {
			// The cleanup can be removing the checkout this run provisions; a
			// multi-GB removal took 15 minutes on 13 Dec 2026 and every pass
			// skipped the Work meanwhile. Wait for it instead of losing the turn.
			this.host.log(
				"cleanup-wait",
				candidate.id,
				"Waiting for the cleanup of this Work's retained run folder",
			);
			this.host.awaitingCleanup.add(candidate.id);
			try {
				await this.host.maintenance.settled(candidate.id);
			} finally {
				this.host.awaitingCleanup.delete(candidate.id);
			}
			if (this.host.stopping || (!adopt && this.host.admissionClosed)) return;
		}
		const diskHold = !adopt && this.diskHoldReason();
		if (diskHold) {
			this.host.log("disk-low", candidate.id, diskHold);
			return;
		}
		const reservation = this.host.deps.machineAdmission.reserve(
			this.host.path(candidate),
			!!adopt,
		);
		if (!reservation.release) {
			const reason = reservation.status.holdReason!;
			this.host.events.admissionErrors.set("runner", reason);
			this.host.log(
				"scheduler-admission-held",
				candidate.id,
				reason,
				undefined,
				candidate.version,
			);
			return;
		}
		// Supervisor retention runs outside this process's maintenance queue.
		// Hold the same lock from before checkout selection through settlement.
		let folderLock;
		try {
			folderLock = tryRunFolderLock(this.host.directory, candidate.id);
			if (!folderLock) {
				this.host.log(
					"cleanup-wait",
					candidate.id,
					"Run folder is in use; retrying next pass",
				);
				return;
			}
			this.host.preparing.add(candidate.id);
			await this.host.prepareAndRun(
				candidate,
				reservation,
				previous,
				adopt,
				reads,
			);
		} finally {
			// Settle-time cleanup may outlast the run slot. Keep its folder
			// locked until the last async removal finishes.
			if (folderLock && this.host.maintenance.has(candidate.id))
				void this.host.maintenance
					.settled(candidate.id)
					.then(folderLock.release);
			else folderLock?.release();
			this.host.finishPreparation(candidate.id);
			reservation.release();
		}
	}

	async startAttempt({
		item,
		candidate,
		receipt,
		path,
		required,
		executor,
		checkoutName,
		thread,
		rules,
		onHold,
		onSent,
	}: {
		item: DispatchItem;
		candidate: DispatchItem;
		receipt: Receipt;
		path: string;
		required?: string;
		executor: LocalExecutor;
		checkoutName?: string;
		thread: Awaited<ReturnType<RunnerDeps["thread"]>>;
		rules: Awaited<ReturnType<DispatcherRules["forRun"]>>;
		onHold: () => void;
		onSent: () => void;
	}) {
		const readiness = await this.host.call<QueueReadiness>(
			["work", "readiness", item.id],
			receipt.session,
			receipt.executorKey,
		);
		if (readiness.ready !== true) {
			this.rememberAttemptLimit(candidate, readiness);
			receipt.sharedDeferral = readiness.reasons.some((reason) =>
				isSharedDeferral(reason.detail),
			);
			if (
				readiness.reasons.length > 0 &&
				readiness.reasons.every((reason) => reason.code === "not_before")
			)
				receipt.notBeforeDeferred = true;
			throw new Error(
				`Admission not ready: ${JSON.stringify(readiness.reasons)}`,
			);
		}
		// Preparation can take minutes. Admission fences the revision current
		// at start, so an edit meanwhile would admit a revision this brief was
		// not built from. Re-read and stop before any Attempt exists.
		const current = await this.host.call<{ workItem?: DispatchItem }>([
			"work",
			"get",
			item.id,
			"--input",
			'{"detail":"full","view":"item"}',
		]);
		if (current.workItem?.version !== item.version)
			throw new WorkRevisedDuringPreparationError(
				item.version,
				current.workItem?.version,
			);
		if (
			assignedExecutor(current.workItem) !== assignedExecutor(item) ||
			current.workItem.executorType !== item.executorType
		)
			throw new WorkReassignedDuringPreparationError(
				assignedExecutor(item),
				assignedExecutor(current.workItem),
			);
		if (
			requiredRepository(current.workItem)?.toLowerCase() !==
			required?.toLowerCase()
		)
			throw new Error("Work repository changed before admission");
		if (this.host.admissionClosed) throw new RunnerStoppingError();
		const health = this.host.availability[executor];
		if (health?.preflightFailed)
			throw new LocalExecutorPreflightError(health.reason);
		const machine = this.host.deps.machineAdmission.status(path);
		const hold = this.diskHoldReason() ?? machine.holdReason;
		if (hold) {
			onHold();
			receipt.note = hold;
			this.host.events.admissionErrors.set("runner", hold);
			this.host.log("scheduler-admission-held", item.id, hold);
			return;
		}
		return this.host
			.call<{
				attempt: {
					id: string;
					expiresAt: string;
					executorId: string;
					startedAt?: string;
				};
				workItem: WorkItem;
			}>(
				[
					"work",
					"start",
					item.id,
					"--lane",
					"--input",
					JSON.stringify({
						metadata: {
							dispatchVersion: item.version,
							checkoutRepository: checkoutName,
							routing: receipt.routing,
							...(agentTraits(executor).recordsHostThreadId
								? { t3ThreadId: thread.thread.id }
								: {}),
							machineName: machineToolsIdentity(process.env).machineName,
							machineReporterId: dispatcherReporterId(this.host.ownerEnv),
							...(thread.thread.cliVersion
								? { harnessVersion: thread.thread.cliVersion }
								: {}),
							runnerRulesVersion: rules.runnerRulesVersion,
							...(rules.rulesId
								? {
										rulesId: rules.rulesId,
										rulesRevision: rules.rulesRevision,
									}
								: {}),
						},
					}),
				],
				receipt.session,
				receipt.executorKey,
				() => {
					// An update can arrive while this start waits in the call queue.
					if (this.host.admissionClosed) throw new RunnerStoppingError();
					receipt.admissionState = "unknown";
					receipt.firstTurnPending = true;
					this.host.save(path, receipt);
					onSent();
				},
			)
			.catch((error: unknown) => {
				// Moved after the re-read: admission refused this tool's session
				// before creating an Attempt.
				const moved = /Work is assigned to ([\w-]+); the verified session/.exec(
					String(error),
				);
				if (!moved) throw error;
				receipt.admissionState = "rejected";
				throw new WorkReassignedDuringPreparationError(
					assignedExecutor(item),
					moved[1],
				);
			});
	}
}
