import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { CronPacingSchedule } from "./cron-pacing";

/** Payload stored on a cron schedule and passed to `onCronFire`. */
export interface CronFirePayload {
	message: string;
	name?: string;
	sessionKey?: string;
	/**
	 * TTL stop-contract: unix ms after which a fire
	 * cancels the schedule instead of running. `null`/absent = no expiry
	 * (platform-managed template jobs). Stamped by the `cron` tool at add time.
	 */
	expiresAtMs?: number | null;
	/** Provenance: in-session `cron` tool add vs policy-pack template reconcile. */
	source?: "tool" | "template";
	/** Stamped by the trusted workspace guest turn, never by cron tool input. */
	guestReminder?: { userId: string; text: string };
	/**
	 * Sign-in subject of the member who last wrote this job, so its runs may
	 * use the site sign-ins they saved for this tedi. Every edit by anyone else
	 * replaces or clears it. Stamped from a verified sign-in, never tool input.
	 */
	scheduledBy?: string;
	/** Recurrence survives schedule replacement and lookup outages. */
	pacing?: CronPacingSchedule;
}

/** The subset of an Agents-SDK `Schedule` row `scheduleToCronJob` reads. */
export interface ScheduleLike {
	id: string;
	callback: string;
	payload: unknown;
	type: "scheduled" | "delayed" | "cron" | "interval";
	time?: number;
	cron?: string;
	intervalSeconds?: number;
	/** Where a cron job's time was named. Without it the time is UTC. */
	timeZone?: string;
	paused?: boolean;
}

/**
 * Resolve a cron `sessionTarget` to an isolate session key. An in-turn binding
 * always wins: an AI tool call belongs to the conversation whose facet exposed
 * it and cannot redirect a durable follow-up into another conversation. MCP
 * passes the session key itself. An omitted or blank target, or `"main"`,
 * selects the default session.
 */
export function resolveCronSessionKey(
	target: string | undefined,
	boundSessionKey?: string,
): string {
	if (boundSessionKey) return boundSessionKey;
	const key = target?.trim();
	return !key || key === "main" ? DEFAULT_SESSION_KEY : key;
}

/**
 * Map an Agents-SDK `Schedule` row to the cron-job shape the tool returns.
 * `type` → `kind`
 * (scheduled/delayed→at, interval→every, cron→cron); the stored payload carries
 * the message/name/sessionKey.
 *
 * Units: the SDK persists `Schedule.time` in unix seconds (it floors
 * `getTime()/1000` on insert — agents/dist/index.js schedule paths), so convert
 * to ms here. Treating it as ms renders every next-run as January 1970.
 */
export function scheduleToCronJob(s: ScheduleLike): Record<string, unknown> {
	const payload = (s.payload ?? {}) as Partial<CronFirePayload>;
	const kind =
		s.type === "cron" ? "cron" : s.type === "interval" ? "every" : "at";
	const nextRunMs = scheduleTimestampMs(s.time, 1000);
	const expiresAtMs = cronStopTime(s);
	return {
		id: s.id,
		name: typeof payload.name === "string" ? payload.name : null,
		kind,
		...(s.type === "cron" ? { expr: s.cron } : {}),
		...(s.type === "interval" && typeof s.intervalSeconds === "number"
			? { everyMs: s.intervalSeconds * 1000 }
			: {}),
		message: typeof payload.message === "string" ? payload.message : null,
		sessionTarget:
			typeof payload.sessionKey === "string" ? payload.sessionKey : null,
		nextRunMs,
		nextRunIso: nextRunMs !== null ? new Date(nextRunMs).toISOString() : null,
		expiresAtMs,
		expiresAt:
			expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
		...(expiresAtMs !== null
			? { stopNotice: cronStopNotice(expiresAtMs, s.timeZone) }
			: {}),
		source:
			payload.source === "tool" || payload.source === "template"
				? payload.source
				: null,
	};
}

/**
 * One schedule row as exposed by the operator-only `GET /__admin/schedules`
 * endpoint on the DO (the org-scoped read behind `tedis.listSchedules` in
 * apps/api). Unlike {@link scheduleToCronJob} (the in-session `cron` tool
 * shape, which omits non-applicable keys), every field is explicitly present
 * so the contract schema stays stable across kinds and callbacks.
 */
export interface AdminScheduleSnapshot {
	id: string;
	/** DO callback the alarm invokes ("onCronFire" = operator/tedi cron job). */
	callback: string;
	name: string | null;
	kind: "cron" | "every" | "at";
	/** Cron expression (kind=cron only). */
	expr: string | null;
	/** Interval in milliseconds (kind=every only). */
	everyMs: number | null;
	/** Prompt message injected as a real tedi turn when the job fires. */
	message: string | null;
	sessionTarget: string | null;
	/** Next scheduled fire time (SDK persists unix seconds; converted to ms). */
	nextRunAtMs: number | null;
	nextRunAt: string | null;
	/** TTL stop-contract expiry (tool-added jobs); null = platform-managed. */
	expiresAtMs: number | null;
	expiresAt: string | null;
	source: "tool" | "template" | null;
	timeZone?: string;
	paused?: true;
	guestReminder?: CronFirePayload["guestReminder"];
	scheduledBy?: string;
}

/**
 * Map an Agents-SDK `Schedule` row to the {@link AdminScheduleSnapshot} the
 * `/__admin/schedules` operator read returns. Covers every schedule on the DO
 * (framework maintenance callbacks included, not just `onCronFire`), so the
 * payload may be anything — non-string payload fields degrade to null.
 * Same seconds→ms `time` conversion caveat as {@link scheduleToCronJob}.
 */
export function scheduleToAdminSchedule(
	s: ScheduleLike,
): AdminScheduleSnapshot {
	const payload = (s.payload ?? {}) as Partial<CronFirePayload>;
	const kind =
		s.type === "cron" ? "cron" : s.type === "interval" ? "every" : "at";
	const nextRunAtMs = scheduleTimestampMs(s.time, 1000);
	const expiresAtMs = cronStopTime(s);
	return {
		id: s.id,
		callback: s.callback,
		name: typeof payload.name === "string" ? payload.name : null,
		kind,
		expr: s.type === "cron" ? (s.cron ?? null) : null,
		everyMs:
			s.type === "interval" && typeof s.intervalSeconds === "number"
				? s.intervalSeconds * 1000
				: null,
		message: typeof payload.message === "string" ? payload.message : null,
		sessionTarget:
			typeof payload.sessionKey === "string" ? payload.sessionKey : null,
		nextRunAtMs,
		nextRunAt:
			nextRunAtMs !== null ? new Date(nextRunAtMs).toISOString() : null,
		expiresAtMs,
		expiresAt:
			expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
		source:
			payload.source === "tool" || payload.source === "template"
				? payload.source
				: null,
		...(s.timeZone ? { timeZone: s.timeZone } : {}),
		...(s.paused ? { paused: true as const } : {}),
		...(payload.guestReminder ? { guestReminder: payload.guestReminder } : {}),
		...(payload.source === "tool" && typeof payload.scheduledBy === "string"
			? { scheduledBy: payload.scheduledBy }
			: {}),
	};
}

export function cronStopTime(schedule: ScheduleLike): number | null {
	const payload = schedule.payload as Partial<CronFirePayload> | null;
	return (schedule.type !== "cron" && schedule.type !== "interval") ||
		payload?.source === "template" ||
		payload?.guestReminder
		? null
		: scheduleTimestampMs(payload?.expiresAtMs);
}

export function cronStopNotice(at: number, timeZone = "UTC"): string {
	const date = new Intl.DateTimeFormat("en-GB", {
		day: "numeric",
		month: "long",
		timeZone,
	}).format(at);
	return `Stops on ${date}`;
}

/** Invalid persisted timestamps degrade to null before ISO serialization. */
function scheduleTimestampMs(value: unknown, unitMs = 1): number | null {
	if (typeof value !== "number") return null;
	const ms = value * unitMs;
	return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}
