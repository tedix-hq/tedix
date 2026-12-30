import type { TediScheduleNotice } from "@tedix/api-contract/schemas/tedi-schedule-notice";
import { buildCronGovernanceAnalyticsDataPoint } from "@tedix/api-contract/schemas/cron-governance-analytics";
import {
	cronStopNotice,
	cronStopTime,
	type CronFirePayload,
	type ScheduleLike,
} from "./cron-schedule";
import {
	deleteEditableCron,
	editableScheduleRow,
	listEditableCrons,
	readEditableCron,
	serializeCronChange,
} from "./editable-cron-jobs";
import type { RuntimeCronHost } from "./runtime-cron";

const WARNING_LEAD_MS = 7 * 86_400_000;
const EXPIRY_MIGRATED = "cron-expiry-wakes-installed";
export const CRON_EXPIRY_CALLBACK = "onCronExpiryWake";

export type CronExpiryWake = {
	id: string;
	expiresAtMs: number;
	phase: TediScheduleNotice["phase"];
};

/** Separate from the task cadence: a job may not run at all in its last week. */
export async function armCronExpiry(
	host: RuntimeCronHost,
	id: string,
	expiresAtMs: number | null | undefined,
) {
	if (expiresAtMs == null) return;
	const now = Date.now();
	const schedule = (at: number, phase: CronExpiryWake["phase"]) =>
		host.schedule(
			new Date(Math.ceil(Math.max(now, at) / 1000) * 1000),
			CRON_EXPIRY_CALLBACK,
			{ id, expiresAtMs, phase } satisfies CronExpiryWake,
			{
				idempotent: true,
				retry: { maxAttempts: 8, baseDelayMs: 5000, maxDelayMs: 60_000 },
			},
		);
	await schedule(expiresAtMs, "stopped");
	if (now < expiresAtMs)
		await schedule(expiresAtMs - WARNING_LEAD_MS, "warning");
}

export function migrateCronExpiryWakes(host: RuntimeCronHost) {
	return serializeCronChange(host.ctx.storage, async () => {
		const storage = host.ctx.storage;
		if (await storage.get(EXPIRY_MIGRATED)) return;
		const editable = await listEditableCrons(storage);
		const native = (await host.listSchedules()).filter(
			(row) => row.callback === "onCronFire" && !editable.has(row.id),
		);
		for (const row of [
			...native,
			...[...editable.values()].map(editableScheduleRow),
		])
			await armCronExpiry(host, row.id, cronStopTime(row));
		await storage.put(EXPIRY_MIGRATED, true);
	});
}

export function onCronExpiryWake(host: RuntimeCronHost, wake: CronExpiryWake) {
	return serializeCronChange(host.ctx.storage, async () => {
		const editable = await readEditableCron(host, wake.id);
		const row: ScheduleLike | undefined = editable
			? editableScheduleRow(editable)
			: await host.getScheduleById(wake.id);
		if (
			row?.callback !== "onCronFire" ||
			cronStopTime(row) !== wake.expiresAtMs
		)
			return;
		const now = Date.now();
		const stopped = wake.phase === "stopped";
		if (
			stopped
				? now < wake.expiresAtMs
				: now < wake.expiresAtMs - WARNING_LEAD_MS || now >= wake.expiresAtMs
		)
			return;

		const { orgId, tediId } = host.state;
		const payload = row.payload as CronFirePayload;
		const api = host.env.API_SERVICE as unknown as {
			postTediScheduleNotice(input: TediScheduleNotice): Promise<void>;
		};
		await api.postTediScheduleNotice({
			organizationId: orgId,
			tediId,
			isolateId: host.name,
			scheduleId: wake.id,
			name: payload.name || "Scheduled task",
			expiresAtMs: wake.expiresAtMs,
			stopNotice: cronStopNotice(wake.expiresAtMs, row.timeZone),
			phase: wake.phase,
		});
		if (!stopped) return;

		if (editable) await deleteEditableCron(host, editable);
		else await host.cancelSchedule(wake.id);
		try {
			host.env.RUNTIME_ANALYTICS?.writeDataPoint(
				buildCronGovernanceAnalyticsDataPoint({
					action: "expired_cancelled",
					tediId,
					jobName: payload.name ?? "",
					scheduleId: wake.id,
					expiredByMs: now - wake.expiresAtMs,
				}),
			);
		} catch {
			/* Analytics is best-effort. */
		}
	});
}
