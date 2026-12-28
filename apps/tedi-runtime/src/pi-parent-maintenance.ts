import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { Schedule } from "agents";
import {
	digest,
	type AcceptedServiceOperation,
	type ParentServiceAdmissionHost,
	type ParentServiceClaim,
	type ParentServiceOperation,
} from "./pi-parent-service-admission";

export const PARENT_MAINTENANCE_TASKS = {
	"isolate-daily-log-flush": 300,
	"isolate-directive-compile": 14_400,
	"isolate-brain-digest": 14_400,
	"isolate-corpus-audit": 86_400,
	"isolate-skill-guidance-refresh": 14_400,
} as const;

export type ParentMaintenanceTask = keyof typeof PARENT_MAINTENANCE_TASKS;
export interface MaintenancePayload {
	taskId: ParentMaintenanceTask;
	bridge?: true;
}

export interface MaintenanceEffectReceipt {
	status: "acknowledged";
	operationId: string;
	requestHash: string;
	taskId: ParentMaintenanceTask;
	acknowledgmentId: string;
	/** Hash of the actual persisted effect journal, independently checked by completeOriginal. */
	receiptHash: string;
}
export interface MaintenanceUncertainEffect {
	status: "uncertain";
	operationId: string;
	requestHash: string;
	taskId: ParentMaintenanceTask;
	reason: "timeout" | "failed" | "unconfirmed";
}
export type MaintenanceEffectResult =
	| MaintenanceEffectReceipt
	| MaintenanceUncertainEffect;
function maintenanceEffect(
	operation: ParentServiceOperation,
	value: unknown,
): MaintenanceEffectResult {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Maintenance effect acknowledgment missing");
	const receipt = value as Record<string, unknown>;
	if (
		receipt.operationId !== operation.operationId ||
		receipt.requestHash !== operation.requestHash ||
		receipt.taskId !== operation.input.taskId
	)
		throw new Error("Maintenance effect original identity changed");
	const identity = {
		operationId: operation.operationId,
		requestHash: operation.requestHash,
		taskId: receipt.taskId as ParentMaintenanceTask,
	};
	if (
		receipt.status === "uncertain" &&
		["timeout", "failed", "unconfirmed"].includes(String(receipt.reason))
	)
		return {
			status: "uncertain",
			...identity,
			reason: receipt.reason as MaintenanceUncertainEffect["reason"],
		};
	if (
		receipt.status !== "acknowledged" ||
		typeof receipt.acknowledgmentId !== "string" ||
		!receipt.acknowledgmentId ||
		receipt.acknowledgmentId.length > 512 ||
		typeof receipt.receiptHash !== "string" ||
		!/^[a-f0-9]{64}$/.test(receipt.receiptHash)
	)
		throw new Error("Maintenance effect acknowledgment missing");
	return {
		status: "acknowledged",
		...identity,
		acknowledgmentId: receipt.acknowledgmentId,
		receiptHash: receipt.receiptHash,
	};
}
/** Root independently verifies this exact receipt against its actual operation journal. */
export async function maintenanceCompletionReceiptHash(
	operation: ParentServiceOperation,
	receipt: MaintenanceEffectReceipt,
): Promise<string> {
	const effectReceipt = maintenanceEffect(operation, receipt);
	if (effectReceipt.status !== "acknowledged")
		throw new Error("Maintenance effect remains uncertain");
	return digest({ operation, effectReceipt });
}
interface MaintenanceFire extends AcceptedServiceOperation {
	stage: "accepted" | "running" | "acknowledged" | "completed" | "uncertain";
	effectReceipt?: MaintenanceEffectReceipt;
	uncertainEffect?: MaintenanceUncertainEffect;
}
interface MaintenanceHost extends ParentServiceAdmissionHost {
	storage: DurableObjectStorage;
	schedule(
		at: Date,
		callback: "onParentMaintenance",
		payload: MaintenancePayload,
		options: { idempotent: true; retry: { maxAttempts: number } },
	): Promise<Schedule<MaintenancePayload>>;
	scheduleEvery(
		interval: number,
		callback: "onParentMaintenance",
		payload: MaintenancePayload,
		options: { retry: { maxAttempts: number } },
	): Promise<Schedule<MaintenancePayload>>;
	getScheduleById(id: string): Promise<Schedule<unknown> | undefined>;
	cancelSchedule(id: string): Promise<boolean>;
	listSchedules(): Promise<Schedule<unknown>[]>;
	/** False only when the canonical-owner lookup proves this DO is orphaned. */
	isCanonical(): Promise<boolean>;
	/** True only when the stored tedi is paused; a failed read answers false. */
	isPaused(): Promise<boolean>;
	dailyLogHasWork(): boolean;
	run(
		taskId: ParentMaintenanceTask,
		operation: ParentServiceOperation,
	): Promise<MaintenanceEffectResult>;
}

interface MaintenanceRecord {
	nextRunAt: number;
	nativeScheduleId?: string;
	recurringScheduleId?: string;
}

/** Native Agents scheduling; no Think class, declarations or alarm override. */
export class ParentMaintenanceServices {
	private readonly inFlight = new Map<string, Promise<void>>();
	private ensuring: Promise<boolean> = Promise.resolve(true);
	constructor(private readonly host: MaintenanceHost) {}

	private key(taskId: ParentMaintenanceTask): string {
		return `tedix:pi:maintenance:v1:${taskId}`;
	}

	ensure(): Promise<boolean> {
		const next = this.ensuring
			.catch(() => true)
			.then(() => this.ensureSchedules());
		this.ensuring = next;
		return next;
	}

	wakeDailyLogFlush(): Promise<boolean> {
		const next = this.ensuring
			.catch(() => true)
			.then(async () => {
				const record = await this.host.storage.get<MaintenanceRecord>(
					this.key("isolate-daily-log-flush"),
				);
				for (const id of [
					record?.nativeScheduleId,
					record?.recurringScheduleId,
				])
					if (id && (await this.host.getScheduleById(id))) return true;
				return this.ensureSchedules();
			});
		this.ensuring = next;
		return next;
	}

	private async ensureSchedules(): Promise<boolean> {
		// Maintenance is owned by the canonical parent DO.
		await this.host.assertRuntimeActive();
		if (!(await this.host.isCanonical())) return false;
		for (const taskId of Object.keys(
			PARENT_MAINTENANCE_TASKS,
		) as ParentMaintenanceTask[]) {
			let record = await this.host.storage.get<MaintenanceRecord>(
				this.key(taskId),
			);
			if (!record) {
				record = {
					nextRunAt: Date.now() + PARENT_MAINTENANCE_TASKS[taskId] * 1000,
				};
				await this.host.assertRuntimeActive();
				await this.host.storage.put(this.key(taskId), record);
			} else if ("legacyScheduleIds" in record || "legacyCancelled" in record) {
				// Records written before the Think schedule cleanup was removed.
				const {
					legacyScheduleIds: _ids,
					legacyCancelled: _cancelled,
					...current
				} = record as MaintenanceRecord & {
					legacyScheduleIds?: unknown;
					legacyCancelled?: unknown;
				};
				record = current;
				await this.host.assertRuntimeActive();
				await this.host.storage.put(this.key(taskId), record);
			}
			if (
				taskId === "isolate-daily-log-flush" &&
				!this.host.dailyLogHasWork()
			) {
				// An empty queue is insufficient while an original effect needs recovery.
				const pending = [
					...this.host.storage.kv.list<MaintenanceFire>({
						prefix: "tedix:pi:maintenance:fire:",
					}),
				].some(
					([, fire]) =>
						fire.operation.input.taskId === taskId &&
						fire.stage !== "completed",
				);
				if (!pending) {
					for (const row of await this.host.listSchedules()) {
						if (
							row.callback === "onParentMaintenance" &&
							(row.payload as MaintenancePayload | null)?.taskId === taskId
						) {
							await this.host.assertRuntimeActive();
							await this.host.cancelSchedule(row.id);
						}
					}
					await this.host.storage.put(this.key(taskId), {
						...record,
						nativeScheduleId: undefined,
						recurringScheduleId: undefined,
						nextRunAt: Date.now() + PARENT_MAINTENANCE_TASKS[taskId] * 1000,
					});
					continue;
				}
			}
			if (
				record.recurringScheduleId &&
				(await this.host.getScheduleById(record.recurringScheduleId))
			)
				continue;
			// Recover a crash between native insertion and recording its id.
			const existingRecurring = (await this.host.listSchedules()).find(
				(row) =>
					row.callback === "onParentMaintenance" &&
					row.type === "interval" &&
					row.intervalSeconds === PARENT_MAINTENANCE_TASKS[taskId] &&
					(row.payload as MaintenancePayload | null)?.taskId === taskId &&
					!(row.payload as MaintenancePayload | null)?.bridge,
			);
			if (existingRecurring) {
				record.recurringScheduleId = existingRecurring.id;
				await this.host.assertRuntimeActive();
				await this.host.storage.put(this.key(taskId), record);
				continue;
			}
			if (
				record.nativeScheduleId &&
				(await this.host.getScheduleById(record.nativeScheduleId))
			)
				continue;
			await this.host.assertRuntimeActive();
			const bridge = await this.host.schedule(
				new Date(Math.max(Date.now() + 1000, record.nextRunAt)),
				"onParentMaintenance",
				{ taskId, bridge: true },
				{ idempotent: true, retry: { maxAttempts: 3 } },
			);
			record.nativeScheduleId = bridge.id;
			await this.host.assertRuntimeActive();
			await this.host.storage.put(this.key(taskId), record);
		}
		return true;
	}

	async run(
		payload: MaintenancePayload,
		schedule: Schedule<MaintenancePayload>,
	): Promise<void> {
		const key = `${schedule?.id}:${schedule?.time}`;
		const existing = this.inFlight.get(key);
		if (existing) return existing;
		const next = this.recoverAndRun(payload, schedule).finally(() =>
			this.inFlight.delete(key),
		);
		this.inFlight.set(key, next);
		return next;
	}
	private async recoverAndRun(
		payload: MaintenancePayload,
		schedule: Schedule<MaintenancePayload>,
	): Promise<void> {
		// The API refuses every call of a paused tedi. Its timers stay, so
		// maintenance goes on by itself once the tedi is resumed.
		if (await this.host.isPaused()) return;
		// Scan one bounded page per cycle, retaining a cursor for old deployments
		// whose uncertain fires predate recovery support.
		const cursorKey = `memory:maintenance:recovery-cursor:${payload.taskId}`;
		const startAfter = await this.host.storage.get<string>(cursorKey);
		const page = await this.host.storage.list<MaintenanceFire>({
			prefix: "tedix:pi:maintenance:fire:",
			limit: 100,
			...(startAfter ? { startAfter } : {}),
		});
		let cursor = "";
		let stoppedForRecovery = false;
		for (const [key, fire] of page) {
			cursor = key;
			const op = fire.operation;
			if (
				op?.input.taskId !== payload.taskId ||
				// A detached digest can be interrupted after admission but before running.
				(!(
					payload.taskId === "isolate-brain-digest" && fire.stage === "accepted"
				) &&
					fire.stage !== "uncertain" &&
					fire.stage !== "running" &&
					fire.stage !== "acknowledged")
			)
				continue;
			if (op.operationId === `maintenance:${schedule?.id}:${schedule?.time}`)
				continue;
			const oldPayload: MaintenancePayload = {
				taskId: payload.taskId,
				...(op.input.bridge ? { bridge: true as const } : {}),
			};
			const oldSchedule = {
				id: op.input.scheduleId,
				callback: "onParentMaintenance",
				payload: oldPayload,
				type: op.input.scheduleType,
				time: Number(op.input.scheduledAt) / 1000,
			} as Schedule<MaintenancePayload>;
			const oldKey = `${oldSchedule.id}:${oldSchedule.time}`;
			if (!this.inFlight.has(oldKey)) {
				const recovery = this.runFire(oldPayload, oldSchedule).finally(() =>
					this.inFlight.delete(oldKey),
				);
				this.inFlight.set(oldKey, recovery);
				try {
					await recovery;
				} catch (error) {
					console.warn("[tedi.maintenance.recovery_pending]", {
						operationId: op.operationId,
						exception: exceptionTopology(error),
					});
				}
			}
			stoppedForRecovery = true;
			break;
		}
		// A pending old effect must not starve later recovery or today's fire.
		if (stoppedForRecovery || page.size >= 100 || startAfter)
			await this.host.storage.put(
				cursorKey,
				stoppedForRecovery || page.size >= 100 ? cursor : "",
			);
		await this.runFire(payload, schedule);
		if (
			payload.taskId === "isolate-daily-log-flush" &&
			!this.host.dailyLogHasWork()
		)
			await this.ensure();
	}
	private async runFire(
		payload: MaintenancePayload,
		schedule: Schedule<MaintenancePayload>,
	): Promise<void> {
		if (!(payload.taskId in PARENT_MAINTENANCE_TASKS))
			throw new Error("Invalid parent maintenance task");
		if (
			!schedule ||
			schedule.callback !== "onParentMaintenance" ||
			!schedule.id ||
			!Number.isFinite(schedule.time) ||
			JSON.stringify(schedule.payload) !== JSON.stringify(payload)
		)
			throw new Error(
				"Maintenance native schedule identity missing or mismatched",
			);
		const scheduledAt = schedule.time * 1000;
		const input = {
			taskId: payload.taskId,
			scheduleId: schedule.id,
			scheduleType: schedule.type,
			scheduledAt,
			bridge: payload.bridge === true,
		};
		const operation: ParentServiceOperation = {
			operationId: `maintenance:${schedule.id}:${schedule.time}`,
			kind: "maintenance",
			scheduledAt,
			input,
			requestHash: await digest(input),
		};
		const fireKey = `tedix:pi:maintenance:fire:${operation.operationId}`;
		let fire = await this.host.storage.get<MaintenanceFire>(fireKey);
		if (fire && JSON.stringify(fire.operation) !== JSON.stringify(operation))
			throw new Error("Maintenance accepted fire input changed");
		if (fire?.stage === "running" || fire?.stage === "uncertain") {
			await this.host.assertOriginal(fire.operation, fire.claim);
			await this.host.assertActive(fire.operation, fire.claim);
			// host.run reads the original durable effect journal before replaying any work.
			const outcome = maintenanceEffect(
				fire.operation,
				await this.host.run(payload.taskId, structuredClone(fire.operation)),
			);
			if (outcome.status !== "acknowledged")
				throw new Error("Maintenance effect remains uncertain");
			fire = { ...fire, stage: "acknowledged", effectReceipt: outcome };
			await this.host.storage.put(fireKey, fire);
		}
		if (fire?.stage === "completed" || fire?.stage === "acknowledged") {
			if (!fire.effectReceipt)
				throw new Error("Maintenance completed effect receipt missing");
			await this.host.assertOriginal(fire.operation, fire.claim);
			await this.host.completeOriginal(fire.operation, fire.claim, {
				terminal: "completed",
				receiptHash: await maintenanceCompletionReceiptHash(
					fire.operation,
					fire.effectReceipt,
				),
			});
			await this.host.storage.put(fireKey, { ...fire, stage: "completed" });
			return;
		}

		await this.host.assertRuntimeActive();
		if (!(await this.host.isCanonical())) return;
		if (!fire) {
			fire = {
				operation,
				claim: await this.host.admitAccepted(operation),
				stage: "accepted",
			};
			const admitted = fire;
			fire = await this.host.storage.transaction(async (transaction) => {
				const current = await transaction.get<typeof admitted>(fireKey);
				if (current) {
					if (JSON.stringify(current.operation) !== JSON.stringify(operation))
						throw new Error("Maintenance accepted fire input changed");
					return current;
				}
				await transaction.put(fireKey, admitted);
				return admitted;
			});
		}
		if (fire.stage === "completed" || fire.stage === "acknowledged") {
			if (!fire.effectReceipt)
				throw new Error("Maintenance completed effect receipt missing");
			await this.host.assertOriginal(fire.operation, fire.claim);
			await this.host.completeOriginal(fire.operation, fire.claim, {
				terminal: "completed",
				receiptHash: await maintenanceCompletionReceiptHash(
					fire.operation,
					fire.effectReceipt,
				),
			});
			await this.host.storage.put(fireKey, { ...fire, stage: "completed" });
			return;
		}
		if (fire.stage === "running" || fire.stage === "uncertain")
			throw new Error("Maintenance prior execution is uncertain");
		await this.host.assertActive(fire.operation, fire.claim);
		if (payload.bridge && fire.stage === "accepted") {
			const key = this.key(payload.taskId);
			const record = await this.host.storage.get<MaintenanceRecord>(key);
			if (!record) throw new Error("Maintenance migration record missing");
			if (
				!record.recurringScheduleId ||
				!(await this.host.getScheduleById(record.recurringScheduleId))
			) {
				await this.host.assertActive(fire.operation, fire.claim);
				const recurring = await this.host.scheduleEvery(
					PARENT_MAINTENANCE_TASKS[payload.taskId],
					"onParentMaintenance",
					{ taskId: payload.taskId },
					{ retry: { maxAttempts: 3 } },
				);
				await this.host.assertActive(fire.operation, fire.claim);
				await this.host.storage.put(key, {
					...record,
					recurringScheduleId: recurring.id,
				});
			}
		}
		await this.host.assertActive(fire.operation, fire.claim);
		if (fire.stage === "accepted") {
			await this.host.storage.transaction(async (transaction) => {
				const current = await transaction.get<
					AcceptedServiceOperation & { stage: string }
				>(fireKey);
				if (
					!current ||
					JSON.stringify(current.operation) !==
						JSON.stringify(fire.operation) ||
					current.stage !== "accepted"
				)
					throw new Error(
						"Maintenance original fire already executing or changed",
					);
				await this.host.assertActive(fire.operation, fire.claim);
				await transaction.put(fireKey, { ...fire, stage: "running" });
			});
			fire.stage = "running";
			await this.host.assertActive(fire.operation, fire.claim);
			try {
				const outcome = maintenanceEffect(
					operation,
					await this.host.run(payload.taskId, structuredClone(operation)),
				);
				if (outcome.status === "uncertain") {
					fire.stage = "uncertain";
					fire.uncertainEffect = outcome;
					await this.host.storage.put(fireKey, fire);
					throw new Error("Maintenance effect remains uncertain");
				}
				fire.effectReceipt = outcome;
				fire.stage = "acknowledged";
				await this.host.storage.put(fireKey, fire);
			} catch (error) {
				if (fire.stage === "running") {
					fire.stage = "uncertain";
					fire.uncertainEffect = {
						status: "uncertain",
						operationId: operation.operationId,
						requestHash: operation.requestHash,
						taskId: payload.taskId,
						reason: "unconfirmed",
					};
					await this.host.storage.put(fireKey, fire);
				}
				throw error;
			}
		}
		await this.host.assertOriginal(fire.operation, fire.claim);
		if (!fire.effectReceipt)
			throw new Error("Maintenance acknowledged effect receipt missing");
		await this.host.completeOriginal(fire.operation, fire.claim, {
			terminal: "completed",
			receiptHash: await maintenanceCompletionReceiptHash(
				fire.operation,
				fire.effectReceipt,
			),
		});
		await this.host.storage.put(fireKey, { ...fire, stage: "completed" });
	}
}
