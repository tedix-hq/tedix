import { type CronFirePayload, resolveCronSessionKey } from "./cron-schedule";
import { armCronExpiry } from "./cron-expiry";
import { cronSchedulesSupersededByName } from "./conversational-cron-schedule";
import {
	cronScheduleCeilingError,
	isCronFireExpired,
	resolveCronExpiry,
} from "./cron-schedule-policy";
import {
	deleteEditableCronRevision,
	editableScheduleRow,
	type EditableCronJob,
	type EditableCronSchedule,
	type EditableCronWake,
	listEditableCrons,
	nextEditableCronTime,
	prepareEditableCronWake,
	saveEditableCron,
	serializeCronChange,
} from "./editable-cron-jobs";
import type { CronToolInput } from "./cron-tool-input";
import type { RuntimeCronHost } from "./runtime-cron";

export async function cronInventory(host: RuntimeCronHost) {
	const editable = [...(await listEditableCrons(host.ctx.storage)).values()];
	const ids = new Set(editable.map((job) => job.id));
	const native = (await host.listSchedules()).filter(
		(schedule) => schedule.callback === "onCronFire" && !ids.has(schedule.id),
	);
	return { native, editable };
}

type CronJobPatch = NonNullable<CronToolInput["job"]>;

function editCronSchedule(
	current: EditableCronSchedule,
	patch: NonNullable<CronJobPatch["schedule"]>,
): EditableCronSchedule {
	const kind = patch.kind ?? current.kind;
	const ceiling = cronScheduleCeilingError({ ...patch, kind }, 0, -1);
	if (ceiling) throw new Error(ceiling);
	if (patch.tz !== undefined && kind !== "cron") {
		throw new Error("schedule.tz requires kind=cron");
	}
	if (kind === "cron") {
		const expr = patch.expr ?? (current.kind === "cron" ? current.expr : "");
		if (!expr.trim())
			throw new Error("schedule.expr is required for kind=cron");
		return {
			kind,
			expr,
			tz: patch.tz ?? (current.kind === "cron" ? current.tz : undefined),
		};
	}
	if (kind === "every") {
		const everyMs =
			patch.everyMs ?? (current.kind === "every" ? current.everyMs : 0);
		if (!Number.isFinite(everyMs) || everyMs <= 0 || everyMs > 30 * 86400_000) {
			throw new Error("schedule.everyMs must be positive and at most 30 days");
		}
		return { kind, everyMs: Math.round(everyMs / 1000) * 1000 };
	}
	const at =
		patch.at === undefined
			? current.kind === "at"
				? current.at
				: NaN
			: Date.parse(patch.at);
	if (!Number.isFinite(at))
		throw new Error("schedule.at must be an ISO-8601 timestamp");
	return { kind, at };
}

export async function changeEditableCron(
	host: RuntimeCronHost,
	previous: EditableCronJob,
	action: "edit" | "pause" | "resume",
	patch: CronJobPatch | undefined,
	boundSessionKey?: string,
	scheduledBy?: string,
) {
	if (
		(action === "pause" && previous.paused) ||
		(action === "resume" && !previous.paused)
	) {
		return previous;
	}
	if (action === "edit" && !patch) throw new Error("job is required for edit");

	const now = Date.now();
	const name = patch?.name?.trim() ?? previous.payload.name;
	if (patch?.name !== undefined && !name)
		throw new Error("job.name must not be blank");
	if (name !== previous.payload.name) {
		const protection = await host.cronProtectionError(name, "replace");
		if (protection) throw new Error(protection);
		const { native, editable } = await cronInventory(host);
		if (
			cronSchedulesSupersededByName(name, [
				...native,
				...editable.map(editableScheduleRow),
			]).length
		) {
			throw new Error(`a cron job named "${name}" already exists`);
		}
	}
	const message = (
		patch?.message ??
		patch?.payload?.message ??
		patch?.payload?.text ??
		previous.payload.message
	).trim();
	if (!message) throw new Error("job.message must not be blank");
	const schedule = patch?.schedule
		? editCronSchedule(previous.schedule, patch.schedule)
		: previous.schedule;
	const paused = action === "pause" || (action === "edit" && previous.paused);
	const expiry =
		patch?.expiresAt !== undefined || schedule.kind !== previous.schedule.kind
			? resolveCronExpiry(schedule.kind, patch?.expiresAt, now)
			: { expiresAtMs: previous.payload.expiresAtMs };
	if ("error" in expiry) throw new Error(expiry.error);
	const sessionTarget = patch?.sessionTarget ?? patch?.session;
	const sessionKey =
		sessionTarget === undefined
			? previous.payload.sessionKey
			: resolveCronSessionKey(sessionTarget, boundSessionKey);
	const payload: CronFirePayload = {
		...previous.payload,
		// Whoever changes what the job does or when answers for its runs.
		scheduledBy: action === "edit" ? scheduledBy : previous.payload.scheduledBy,
		message,
		name,
		sessionKey,
		expiresAtMs: expiry.expiresAtMs,
		pacing:
			schedule.kind === "cron"
				? { expr: schedule.expr, tz: schedule.tz }
				: { everyMs: schedule.kind === "every" ? schedule.everyMs : 0 },
	};
	const at =
		action === "pause"
			? 0
			: patch?.schedule || !previous.wake
				? nextEditableCronTime(schedule, now)
				: previous.wake.at;
	if (
		!paused &&
		schedule.kind === "at" &&
		at <= now &&
		(previous.paused || patch?.schedule)
	) {
		throw new Error(
			"The one-time job's time has passed. Edit job.schedule.at before resuming.",
		);
	}
	if (!paused && isCronFireExpired(payload, now)) {
		throw new Error("The job has expired. Edit job.expiresAt to renew it.");
	}
	if (payload.expiresAtMs !== previous.payload.expiresAtMs)
		await armCronExpiry(host, previous.id, payload.expiresAtMs);
	return saveEditableCron(
		host,
		{ ...previous, revision: crypto.randomUUID(), schedule, paused, payload },
		at,
		previous,
	);
}

export async function onEditableCronWake(
	host: RuntimeCronHost,
	wake: EditableCronWake,
) {
	const storage = host.ctx.storage;
	const job = await serializeCronChange(storage, () =>
		prepareEditableCronWake(host, wake, Date.now()),
	);
	if (!job) return;
	await host.onCronFire(job.payload, {
		id: job.id,
		time: wake.at / 1000,
		editable: job,
	});
	if (job.schedule.kind === "at") {
		await serializeCronChange(storage, () =>
			deleteEditableCronRevision(host, wake),
		);
	}
}
