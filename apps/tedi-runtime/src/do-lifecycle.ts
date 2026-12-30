import { AgentTediDOToolGroups } from "./do-tool-groups";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { recordMaintenanceScheduleError } from "./runtime-diagnostics";
import type { EditableCronWake } from "./editable-cron-jobs";
import { runtimeEmailChannel } from "./runtime-email-channel";
import { cleanupOrphanSchedules } from "./orphan-schedules";
import { type CronFireOutcome, type CronFireRow } from "./runtime-cron";
import { onCronFire } from "./cron-fire";
import { onCronExpiryWake, type CronExpiryWake } from "./cron-expiry";
import { onEditableCronWake } from "./editable-crons";
import { runtimeMemory } from "./runtime-memory";
import type { LearningTraceJob } from "./runtime-memory-reflect";
import { runtimeComputerExecution } from "./runtime-computer-execution";
import type { BridgeTurnInput, RecentTurn } from "./bridge-turn-input";
import { readStoredRuntimeAdmission } from "./runtime-admission-do";
import type {
	MaintenancePayload,
	ParentMaintenanceServices,
} from "./pi-parent-maintenance";
import type { Schedule } from "agents";
import type { AgentEmail } from "agents/email";
import type { CronFirePayload } from "./cron-schedule";
import type { ArtifactsPushReceipt } from "./artifacts-git";

/** Alarm recovery, scheduled callbacks, and maintenance on the parent Durable Object. */
export abstract class AgentTediDOLifecycle extends AgentTediDOToolGroups {
	protected abstract readonly maintenance: ParentMaintenanceServices;

	protected override async onBeforeFacetLifecycleAlarm(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const admission = readStoredRuntimeAdmission(
					this.ctx.storage,
					this.ctx.id.toString(),
				);
				if (admission && admission.state !== "active")
					throw new Error(
						"Facet lifecycle dispatch denied by original parent admission",
					);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onParentMaintenance(
		payload: MaintenancePayload,
		schedule: Schedule<MaintenancePayload>,
	): Promise<void> {
		if (payload.taskId === "isolate-brain-digest") {
			// A digest fire (including journal recovery) can spend 45s in inference.
			// Keep the object alive while the scheduler advances to other jobs.
			const release = await this.keepAlive();
			this.ctx.waitUntil(
				this.retry(
					() =>
						withCoreStore(
							this.env,
							() => this.maintenance.run(payload, schedule),
							(promise) => this.ctx.waitUntil(promise),
							undefined,
							"brain-digest-maintenance",
							true,
						),
					{ maxAttempts: 3 },
				)
					.catch((error) =>
						this._emit("schedule:error", {
							callback: schedule.callback,
							id: schedule.id,
							error,
						}),
					)
					.finally(release),
			);
			return;
		}
		return withCoreStore(
			this.env,
			async () => {
				await this.maintenance.run(payload, schedule);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	protected override _emit(
		type: string,
		payload: Record<string, unknown> = {},
	): void {
		super._emit(type as never, payload);
		if (type === "alarm:memory_limit_reset") {
			this.ctx.waitUntil(
				withCoreStore(
					this.env,
					() => this.recordAlarmMemoryLimitResetTelemetry(payload),
					(promise) => this.ctx.waitUntil(promise),
				),
			);
		}
		if (type === "schedule:error")
			this.ctx.waitUntil(
				withCoreStore(
					this.env,
					() => recordMaintenanceScheduleError(this.memoryHost(), payload),
					(promise) => this.ctx.waitUntil(promise),
				),
			);
	}

	async onRefreshSkillGuidance(admittedRunId?: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onRefreshSkillGuidance.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * One look at a detached command. Terminal wakes the tedi; anything else
	 * re-arms until the record is collected, abandoned, or the deadline passes.
	 */
	async onComputerExecutionWake(
		input: Parameters<
			typeof runtimeComputerExecution.onComputerExecutionWake
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeComputerExecution.onComputerExecutionWake.call(
					this.workstationHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onCompileDirectives(admittedRunId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onCompileDirectives.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onAuditCorpus(admittedRunId?: string): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onAuditCorpus.call(this.memoryHost(), admittedRunId),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onCompileBrainDigest(admittedRunId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onCompileBrainDigest.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private enqueueDailyLogPair(user: RecentTurn, assistant: RecentTurn): void {
		runtimeMemory.enqueueDailyLogPair.call(this.memoryHost(), user, assistant);
		// The queued maintenance wake can reach the custody query after the turn's pool closes.
		this.ctx.waitUntil(
			withCoreStore(
				this.env,
				() => this.maintenance.wakeDailyLogFlush(),
				undefined,
				undefined,
				"daily-log-maintenance-wake",
				true,
			),
		);
	}

	async onDailyLogFlush(
		admittedRunId?: string,
	): Promise<ArtifactsPushReceipt | null> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onDailyLogFlush.call(this.memoryHost(), admittedRunId),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async cleanupOrphanSchedules(input?: { expectedSlugs?: string[] }): Promise<{
		doName: string;
		tediId: string;
		slug: string;
		orphaned: boolean;
		skippedReason?: "identity_missing" | "slug_mismatch" | "tedi_paused";
		cancelledScheduleIds: string[];
		failedScheduleIds: string[];
		remainingScheduleIds: string[];
	}> {
		return withCoreStore(
			this.env,
			() => cleanupOrphanSchedules(this.cronHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onEditableCronWake(wake: EditableCronWake): Promise<void> {
		await onEditableCronWake(this.cronHost(), wake);
	}

	async onCronExpiryWake(wake: CronExpiryWake): Promise<void> {
		await onCronExpiryWake(this.cronHost(), wake);
	}

	async onCronFire(
		payload: CronFirePayload,
		row?: CronFireRow,
	): Promise<CronFireOutcome> {
		return withCoreStore(
			this.env,
			() => onCronFire(this.cronHost(), payload, row),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onBridgeTurn(payload: BridgeTurnInput): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onBridgeTurn.call(this.memoryHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onLearningTrace(job: LearningTraceJob): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onLearningTrace.call(this.memoryHost(), job),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onCompactSession(
		payload: Parameters<typeof runtimeMemory.onCompactSession>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onCompactSession.call(this.memoryHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onEmail(email: AgentEmail): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeEmailChannel.onEmail.call(this.channelsHost(), email),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}
