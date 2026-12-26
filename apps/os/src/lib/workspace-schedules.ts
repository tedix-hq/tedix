import type {
	OsWorkspaceSchedule,
	OsWorkspaceSchedulePersonalRead,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { osLocale, osTimeZone } from "@/lib/format";
import {
	normalizeD1Timestamp,
	formatDateTime,
	dateTimeParts,
	dayKey,
} from "@/lib/time";

/**
 * Plain-language lines for a scheduled skill in a workspace's Resources:
 * when it runs, how its last run went and when it runs next, all in the
 * viewer's own clock.
 */

const DAY_MS = 86_400_000;

type ClockOptions = { locale?: string; timeZone?: string };

function clockParts(options: ClockOptions) {
	const timeZone = options.timeZone ?? osTimeZone();
	return {
		locale: options.locale ?? osLocale(),
		zone: timeZone ? { timeZone } : {},
	};
}

/** "8:17" or "8:17 AM", following the viewer's locale and time zone. */
export function clockTime(iso: string, options: ClockOptions = {}): string {
	const { locale, zone } = clockParts(options);
	return formatDateTime(
		new Date(normalizeD1Timestamp(iso)),
		{
			hour: "numeric",
			minute: "2-digit",
			...zone,
		},
		locale,
	);
}

/** Minutes past local midnight, to order daily times by the viewer's clock. */
function minuteOfDay(iso: string, options: ClockOptions): number {
	const { locale, zone } = clockParts(options);
	const parts = dateTimeParts(
		new Date(iso),
		{
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
			...zone,
		},
		locale,
	);
	const value = (type: string) =>
		Number(parts.find((part) => part.type === type)?.value ?? 0);
	return value("hour") * 60 + value("minute");
}

function joinWithAnd(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * "Every day at 8:17, 13:17 and 18:17", "Paused", "Runs when asked" (no
 * schedule at all) or "On a custom schedule".
 */
export function scheduleWhen(
	schedule: Pick<
		OsWorkspaceSchedule,
		"enabled" | "dailyTimes" | "nextRunAt"
	> & { cron?: string | null },
	options: ClockOptions = {},
): string {
	if (!schedule.enabled)
		return schedule.cron === null ? "Runs when asked" : "Paused";
	if (schedule.dailyTimes.length > 0) {
		const times = [...schedule.dailyTimes]
			.sort((a, b) => minuteOfDay(a, options) - minuteOfDay(b, options))
			.map((iso) => clockTime(iso, options));
		return `Every day at ${joinWithAnd([...new Set(times)])}`;
	}
	if (schedule.nextRunAt) return "On a custom schedule";
	return "No run time is coming up";
}

/** "13:17" today, "Yesterday 18:17", or "Oct 14, 18:17" for older runs. */
export function dayAndTime(
	iso: string,
	now: Date = new Date(),
	options: ClockOptions = {},
): string {
	const { locale, zone } = clockParts(options);
	const at = new Date(normalizeD1Timestamp(iso));
	const day = (date: Date) => dayKey(date.toISOString(), zone.timeZone);
	const time = clockTime(at.toISOString(), options);
	if (day(at) === day(now)) return time;
	const tomorrow = new Date(now.getTime() + DAY_MS);
	if (day(at) === day(tomorrow)) return `tomorrow ${time}`;
	const yesterday = new Date(now.getTime() - DAY_MS);
	if (day(at) === day(yesterday)) return `yesterday ${time}`;
	const date = formatDateTime(
		at,
		{
			month: "short",
			day: "numeric",
			...zone,
		},
		locale,
	);
	return `${date}, ${time}`;
}

/**
 * The platform's refusal marker: a run whose declared tool calls were all
 * refused surfaces in the ledger as
 * `Error: WorkflowToolsRefused: WORKFLOW_TOOLS_REFUSED: a tool capability in
 * step <name> was wholly refused` — an exception class, a code and an internal
 * step name, none of which a person should have to read.
 */
const TOOLS_REFUSED = /\bWORKFLOW_TOOLS_REFUSED\b|\bWorkflowToolsRefused\b/;

/** How the API refuses a run whose permission no longer matches its account. */
const PERMISSION_LAPSED =
	/renew consent|not shared with you|personal account is disconnected|Personal consent dependencies/i;

/**
 * What to say about a permission that stopped matching its account, and the
 * one button that gives it again; `action` is null while the account itself
 * must be connected first.
 */
export function lapsedAccessCopy(
	access: Pick<OsWorkspaceSchedulePersonalRead, "providerId" | "providerName">,
	lapsed: NonNullable<OsWorkspaceSchedulePersonalRead["lapsed"]>,
): { problem: string; action: string | null } {
	const account = lapsed.accountName
		? `${access.providerName} (${lapsed.accountName})`
		: access.providerName;
	if (lapsed.reason === "disconnected")
		return {
			problem: `This skill can't read your ${account}: the account is disconnected. Connect it again, then come back here to renew the permission.`,
			action: null,
		};
	if (lapsed.reason === "reconnected")
		return {
			problem: `This skill lost access to your ${account} because the account was reconnected or its permissions changed. It can't read anything until you renew this.`,
			action:
				lapsed.level === "organise"
					? `Renew access to my ${account} (read and organise; never sends or deletes)`
					: `Renew access to my ${account} (read-only)`,
		};
	return {
		problem: lapsed.accountName
			? `This skill can't read your ${access.providerName}: you allowed it for a different account than the one attached now, ${lapsed.accountName}.`
			: `This skill can't read your ${access.providerName}: the account you allowed is no longer attached here.`,
		action: `Let this read my ${account} (read-only)`,
	};
}

/**
 * Why a failed run stopped, in plain English, and who can resolve it.
 * `details` keeps the recorded error for the card's "Technical details" and is
 * null when the reason already is the recorded error.
 */
export function lastRunFailure(
	lastRun: NonNullable<OsWorkspaceSchedule["lastRun"]>,
	schedule: Pick<OsWorkspaceSchedule, "personalRead"> | null = null,
): { reason: string; details: string | null } {
	const recorded = lastRun.error ?? null;
	const lapsed = schedule?.personalRead?.lapsed;
	if (
		recorded &&
		lapsed &&
		(PERMISSION_LAPSED.test(recorded) || TOOLS_REFUSED.test(recorded))
	)
		return {
			reason: `The run could not use your ${schedule.personalRead?.providerName} because its permission no longer matches the account. You can fix this below.`,
			details: recorded,
		};
	if (recorded && TOOLS_REFUSED.test(recorded)) {
		const access = schedule?.personalRead;
		if (access && !access.grantId) {
			return {
				reason:
					`The run could not read ${access.providerName} because access was refused. ` +
					(access.canAllow
						? "You can allow it below."
						: "The workspace's owner can allow it."),
				details: recorded,
			};
		}
		return {
			reason:
				"The run stopped because access to a tool it needs was refused. " +
				"It will try again on its next run.",
			details: recorded,
		};
	}
	return { reason: recorded ?? "no reason was recorded", details: null };
}

/** What the last run did, in a few words. */
function lastRunResult(
	run: NonNullable<OsWorkspaceSchedule["lastRun"]>,
): string {
	if (run.cards !== null) {
		if (run.cards === 0) return "no new cards";
		return run.cards === 1 ? "made 1 card" : `made ${run.cards} cards`;
	}
	return run.summary ?? "finished";
}

/** "Last run 13:17: made 4 cards" or "Last run failed: Gmail search failed". */
export function lastRunLine(
	lastRun: OsWorkspaceSchedule["lastRun"],
	now: Date = new Date(),
	options: ClockOptions = {},
): string {
	if (!lastRun) return "Has not run yet";
	if (lastRun.status === "failed")
		return `Last run failed: ${lastRunFailure(lastRun).reason}`;
	const at = lastRun.startedAt ?? lastRun.completedAt;
	const when = at ? ` ${dayAndTime(at, now, options)}` : "";
	return `Last run${when}: ${lastRunResult(lastRun)}`;
}

/** "Next run 18:17" or "Next run tomorrow 8:17"; null when none is coming up. */
export function nextRunLine(
	nextRunAt: string | null,
	now: Date = new Date(),
	options: ClockOptions = {},
): string | null {
	if (!nextRunAt) return null;
	return `Next run ${dayAndTime(nextRunAt, now, options)}`;
}
