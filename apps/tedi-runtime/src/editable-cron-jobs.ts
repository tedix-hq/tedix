import {
	type CronFirePayload,
	type ScheduleLike,
	scheduleToCronJob,
} from "./cron-schedule";
import { isCronFireExpired } from "./cron-schedule-policy";
import { nextLocalCronTime } from "./local-cron-time";
import type { RuntimeCronHost } from "./runtime-cron";

export type EditableCronSchedule =
	| { kind: "at"; at: number }
	| { kind: "every"; everyMs: number }
	| { kind: "cron"; expr: string; tz?: string };

export type EditableCronJob = {
	id: string;
	revision: string;
	schedule: EditableCronSchedule;
	payload: CronFirePayload;
	paused: boolean;
	wake?: { id: string; at: number };
	legacy?: boolean;
};

export type EditableCronWake = { id: string; revision: string; at: number };

export const EDITABLE_CRON_PREFIX = "editable-cron:";
export const EDITABLE_CRON_CALLBACK = "onEditableCronWake";
const queues = new WeakMap<DurableObjectStorage, Promise<unknown>>();

export function serializeCronChange<T>(
	storage: DurableObjectStorage,
	change: () => Promise<T>,
): Promise<T> {
	const result = (queues.get(storage) ?? Promise.resolve()).then(
		change,
		change,
	);
	queues.set(storage, result);
	const release = () => {
		if (queues.get(storage) === result) queues.delete(storage);
	};
	void result.then(release, release);
	return result;
}

export function readEditableCron(host: RuntimeCronHost, id: string) {
	return host.ctx.storage.get<EditableCronJob>(EDITABLE_CRON_PREFIX + id);
}

export function listEditableCrons(
	storage: DurableObjectStorage,
): Promise<Map<string, EditableCronJob>> {
	return storage.list<EditableCronJob>({ prefix: EDITABLE_CRON_PREFIX });
}

export function editableScheduleRow(job: EditableCronJob): ScheduleLike {
	const schedule = job.schedule;
	return {
		id: job.id,
		callback: "onCronFire",
		payload: job.payload,
		time: job.wake && job.wake.at / 1000,
		type:
			schedule.kind === "every"
				? "interval"
				: schedule.kind === "at"
					? "scheduled"
					: "cron",
		...(schedule.kind === "every"
			? { intervalSeconds: schedule.everyMs / 1000 }
			: {}),
		...(schedule.kind === "cron"
			? { cron: schedule.expr, timeZone: schedule.tz }
			: {}),
		paused: job.paused,
	};
}

export function editableCronReceipt(job: EditableCronJob) {
	return {
		...scheduleToCronJob(editableScheduleRow(job)),
		paused: job.paused,
		...(job.schedule.kind === "cron" ? { tz: job.schedule.tz ?? "UTC" } : {}),
	};
}

export function adoptCronSchedule(row: ScheduleLike): EditableCronJob {
	const schedule: EditableCronSchedule =
		row.type === "cron" && row.cron
			? { kind: "cron", expr: row.cron }
			: row.type === "interval" && row.intervalSeconds
				? { kind: "every", everyMs: row.intervalSeconds * 1000 }
				: { kind: "at", at: (row.time ?? 0) * 1000 };
	return {
		id: row.id,
		revision: crypto.randomUUID(),
		schedule,
		payload: row.payload as CronFirePayload,
		paused: false,
		wake:
			row.time === undefined ? undefined : { id: row.id, at: row.time * 1000 },
		legacy: true,
	};
}

export function nextEditableCronTime(
	schedule: EditableCronSchedule,
	after: number,
) {
	if (schedule.kind === "at") return schedule.at;
	if (schedule.kind === "every")
		return Math.floor((after + schedule.everyMs) / 1000) * 1000;
	return nextLocalCronTime(schedule.expr, schedule.tz ?? "UTC", after);
}

async function armEditableCron(
	host: RuntimeCronHost,
	job: EditableCronJob,
	at: number,
) {
	at = Math.floor(at / 1000) * 1000;
	const wake = await host.schedule(
		new Date(at),
		EDITABLE_CRON_CALLBACK,
		{ id: job.id, revision: job.revision, at } satisfies EditableCronWake,
		{ idempotent: true },
	);
	return { id: wake.id, at };
}

/** Publish a new revision after arming it. Stale wakes cannot dispatch it. */
export async function saveEditableCron(
	host: RuntimeCronHost,
	job: EditableCronJob,
	at: number,
	previous?: EditableCronJob,
) {
	const wake = job.paused ? undefined : await armEditableCron(host, job, at);
	const saved = { ...job, wake };
	await host.ctx.storage.put(EDITABLE_CRON_PREFIX + job.id, saved);
	if (previous?.wake) await cancelStaleWake(host, previous.wake.id);
	return saved;
}

async function cancelStaleWake(host: RuntimeCronHost, id: string) {
	try {
		await host.cancelSchedule(id);
	} catch (error) {
		console.warn("[isolate.cron] stale wake cancellation failed", id, error);
	}
}

export async function deleteEditableCron(
	host: RuntimeCronHost,
	job: EditableCronJob,
) {
	// If adoption could not retire the original SDK schedule, cancel it before
	// dropping the record that fences its callbacks.
	if (job.legacy) await host.cancelSchedule(job.id);
	await host.ctx.storage.delete(EDITABLE_CRON_PREFIX + job.id);
	if (job.wake) await cancelStaleWake(host, job.wake.id);
}

export async function prepareEditableCronWake(
	host: RuntimeCronHost,
	wake: EditableCronWake,
	now: number,
) {
	const job = await readEditableCron(host, wake.id);
	if (!job || job.paused || job.revision !== wake.revision) return;
	if (isCronFireExpired(job.payload, now)) return job;
	if (job.schedule.kind !== "at" && job.wake?.at === wake.at) {
		const nextAt = nextEditableCronTime(job.schedule, Math.max(wake.at, now));
		const nextWake = await armEditableCron(host, job, nextAt);
		await host.ctx.storage.put(EDITABLE_CRON_PREFIX + job.id, {
			...job,
			wake: nextWake,
		});
	}
	return job;
}

export async function deleteEditableCronRevision(
	host: RuntimeCronHost,
	target: Pick<EditableCronJob, "id" | "revision">,
) {
	const job = await readEditableCron(host, target.id);
	if (job?.revision === target.revision) {
		await deleteEditableCron(host, job);
	}
}
