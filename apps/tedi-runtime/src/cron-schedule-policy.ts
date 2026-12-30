import type { CronFirePayload } from "./cron-schedule";

/**
 * Cron ceilings — the missing stop-contract on an L4 loop.
 *
 * Every cron fire runs a full agent turn (`onCronFire` → a normal LLM turn with
 * its tool loop). The `cron` tool is reachable from the tedi's own in-turn tool
 * selection (`do.ts`'s `cron: tool({...})` — "Manage YOUR OWN scheduled jobs"),
 * so one bad turn — or one prompt injection carried in untrusted content — could
 * durably install a schedule that re-executes forever. Before these ceilings the
 * only validation on `kind=every` was `everyMs > 0`, then
 * `Math.max(1, round(everyMs / 1000))`: `everyMs: 1000` bought a real agent turn
 * every second, in perpetuity, with no cap on how many such jobs could be added.
 * That is unbounded spend and a self-inflicted DoS on the DO.
 *
 * The rule: hard ceilings, always — a loop with no ceiling is a bug. These are
 * deliberately generous — they kill runaway, not legitimate use (reminders,
 * follow-ups, periodic checks). A human operator hitting a ceiling can still
 * schedule tighter cadences by other means; an agent cannot talk its way past
 * one, because the check is mechanical and lives below the tool surface.
 */

/** Floor for recurring schedules. One turn/minute is already a lot of spend. */
export const MIN_RECURRING_INTERVAL_MS = 60_000;

/** Ceiling on concurrently scheduled jobs per tedi. */
export const MAX_SCHEDULED_JOBS = 25;

/** A 6-field cron expression carries a seconds field — sub-minute granularity. */
function hasSecondsField(expr: string): boolean {
	return expr.trim().split(/\s+/).length >= 6;
}

export type CronScheduleGuardInput = {
	kind: "at" | "every" | "cron";
	everyMs?: number;
	expr?: string;
};

/**
 * Mechanical admission check for `cron add`. Returns an error string when the
 * requested schedule breaches a ceiling, or `null` when it is admissible.
 *
 * `currentJobCount` is the tedi's existing `onCronFire` schedule count, so the
 * job cap is enforced against real state rather than trusted from the caller.
 */
export function cronScheduleCeilingError(
	schedule: CronScheduleGuardInput,
	currentJobCount: number,
	maxScheduledJobs: number = MAX_SCHEDULED_JOBS,
): string | null {
	if (maxScheduledJobs >= 0 && currentJobCount >= maxScheduledJobs) {
		return `cron job limit reached (${maxScheduledJobs} scheduled jobs). Remove an existing job before adding another.`;
	}

	if (schedule.kind === "every") {
		// `everyMs > 0` is validated by the caller; only the floor is enforced here.
		if (
			typeof schedule.everyMs === "number" &&
			schedule.everyMs > 0 &&
			schedule.everyMs < MIN_RECURRING_INTERVAL_MS
		) {
			return `recurring interval too short: everyMs=${schedule.everyMs} is below the ${MIN_RECURRING_INTERVAL_MS}ms (${MIN_RECURRING_INTERVAL_MS / 1000}s) floor. Every fire runs a full agent turn; use a longer interval, or kind="at" for a one-shot.`;
		}
	}

	if (schedule.kind === "cron" && schedule.expr) {
		// A 5-field cron's tightest cadence is 1/minute (already at the floor). A
		// 6-field expression adds a seconds column and can fire every second.
		if (hasSecondsField(schedule.expr)) {
			return `sub-minute cron expressions are not allowed: "${schedule.expr}" carries a seconds field. Every fire runs a full agent turn; use a 5-field expression (minute granularity) or kind="every" with everyMs >= ${MIN_RECURRING_INTERVAL_MS}.`;
		}
	}

	return null;
}

/**
 * Default TTL for recurring jobs added through the in-session `cron` tool.
 * Agent-created watchers must not be immortal-by-forgetting: a job that matters
 * gets renewed (re-adding the same name refreshes the window via the named schedule
 * upsert); a forgotten one stops
 * burning turns after 30 days. Template-reconciled jobs (`source:"template"`)
 * are platform-managed in D1 and carry no expiry.
 */
export const DEFAULT_TOOL_CRON_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Ceiling on an explicit `expiresAt`: nothing agent-created outlives a year. */
export const MAX_TOOL_CRON_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Resolve the expiry to stamp on a tool-added job. One-shots (`at`) are
 * self-bounding → no expiry. Recurring jobs take the validated explicit
 * `expiresAt` (must parse, be in the future, and sit within
 * {@link MAX_TOOL_CRON_TTL_MS}) or default to now + 30d.
 */
export function resolveCronExpiry(
	kind: "at" | "every" | "cron",
	explicitExpiresAtIso: string | undefined,
	nowMs: number,
): { expiresAtMs: number | null } | { error: string } {
	if (kind === "at") return { expiresAtMs: null };
	if (explicitExpiresAtIso !== undefined) {
		const t = new Date(explicitExpiresAtIso).getTime();
		if (Number.isNaN(t)) {
			return {
				error: `job.expiresAt is not a valid ISO-8601 timestamp: ${explicitExpiresAtIso}`,
			};
		}
		if (t <= nowMs) {
			return { error: `job.expiresAt is in the past: ${explicitExpiresAtIso}` };
		}
		if (t - nowMs > MAX_TOOL_CRON_TTL_MS) {
			return {
				error: `job.expiresAt exceeds the ${MAX_TOOL_CRON_TTL_MS / 86_400_000}-day ceiling; renew the job (re-add the same name) instead of scheduling further out`,
			};
		}
		return { expiresAtMs: t };
	}
	return { expiresAtMs: nowMs + DEFAULT_TOOL_CRON_TTL_MS };
}

/** Whether a fire arrived past the payload's TTL (absent/null → never). */
export function isCronFireExpired(
	payload: Pick<CronFirePayload, "expiresAtMs">,
	nowMs: number,
): boolean {
	return (
		typeof payload.expiresAtMs === "number" && nowMs >= payload.expiresAtMs
	);
}

/**
 * Typed refusal for agent-tool mutations against a protected job name.
 * Protection is config-driven: `cronPolicy.protectedCronNames` on the tedi's
 * policy pack (D1) — settable only through the admin/policy surface, never
 * through the in-session tool, so an agent can neither delete a protected
 * watcher nor protect its own jobs into immortality. Returns null when the
 * mutation is admissible.
 */
export function protectedCronNameError(
	name: string | null | undefined,
	protectedNames: readonly string[],
	action: "remove" | "replace",
): string | null {
	const target = (name ?? "").trim();
	if (!target || !protectedNames.includes(target)) return null;
	return `cron job "${target}" is protected by policy (cronPolicy.protectedCronNames) and cannot be ${action === "remove" ? "removed" : "replaced"} from the in-session cron tool. Ask a platform operator to update the policy pack if this job should change.`;
}
