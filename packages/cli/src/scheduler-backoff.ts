import type { BudgetSnapshot } from "./scheduler-budget";

interface StatedReset {
	/** The time the tool's own limit message names, if any. */
	at: number | undefined;
	/**
	 * A date-bearing statement — a full date, epoch or ISO time — names an
	 * exact reset. A bare clock time ("resets 9pm") guesses at the day, so
	 * a single failure does not wait on it past the next window.
	 */
	exact: boolean;
}

/**
 * When a tool says it works again, read from its own limit message, as a
 * time. Codex: "try again at Nov 23rd, 2026 12:18 AM". Claude Code: "usage
 * limit reached|1732321080" or "resets 9pm" / "resets at 3:30 AM". Any tool:
 * "resets at <ISO time>". Clock times are this Mac's local time; a time
 * already past today means tomorrow.
 */
function statedReset(message: string, now = Date.now()): StatedReset {
	const codex = message.match(
		/try again (?:at|after) ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}(?: ?[AP]M)?)/,
	);
	if (codex) {
		const at = Date.parse(`${codex[1]}, ${codex[2]} ${codex[3]}`);
		if (Number.isFinite(at)) return { at, exact: true };
	}
	const epoch = message.match(/limit reached\|(\d{10})\b/i);
	if (epoch) return { at: Number(epoch[1]) * 1000, exact: true };
	const iso = message.match(
		/\bresets?(?: at)? (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i,
	);
	if (iso && Number.isFinite(Date.parse(iso[1]!)))
		return { at: Date.parse(iso[1]!), exact: true };
	const clock = message.match(
		/\bresets?(?: at)? (\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b/i,
	);
	if (clock) {
		const hour =
			(Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "p" ? 12 : 0);
		const at = new Date(now);
		at.setHours(hour, Number(clock[2] ?? 0), 0, 0);
		if (at.getTime() <= now) at.setDate(at.getDate() + 1);
		return { at: at.getTime(), exact: false };
	}
	return { at: undefined, exact: false };
}

/** An absolute UTC timestamp stays meaningful in retained logs and comments. */
export function backoffEta(until: number): string {
	return new Date(until).toISOString();
}
/** Wait until the soonest window reset the tool's last reading reported. */
function nextWindowReset(
	previous: BudgetSnapshot | undefined,
	now: number,
): number | undefined {
	const resets = (previous?.windows ?? [])
		.map((window) => window.resetAt)
		.filter((at): at is number => at !== undefined && at > now);
	return resets.length ? Math.min(...resets) - now : undefined;
}
export function executorBackoff(
	message: string,
	previous?: BudgetSnapshot,
	now = Date.now(),
	backoffKind?: "preparation" | "auth",
	configuredLimit = false,
): BudgetSnapshot | undefined {
	if (
		!backoffKind &&
		!configuredLimit &&
		!/\b429\b|\b529\b|overloaded|rate.?limit|usage limit|usageLimitExceeded|limit reached|hit your limit|quota exceeded|insufficient_quota|resource_exhausted|session limit|(?:weekly|monthly|daily) (?:usage )?(?:limit|quota)|capacity exhausted|purchase more credits|out of credits|credit balance is too low|quota\b[^\n]{0,40}\bexhausted|\bexhausted\b[^\n]{0,40}\bquota|usage quota|on-demand usage|auto-?reload|insufficient (?:balance|credits?|funds)/i.test(
			message,
		)
	)
		return;
	const consecutiveLimits = (previous?.consecutiveLimits ?? 0) + 1;
	const retry = message.match(/retry[- ]after[\s:=]+(\d+)/i);
	const retryMs = retry ? Number(retry[1]) * 1000 : 0;
	// The tool's own reset time wins over the doubling guess, so a long
	// outage is not retried every hour, and the tool counts as back at once
	// when that time passes.
	const stated = statedReset(message, now);
	const until = stated.at ?? Number.NaN;
	const toolWait =
		Number.isFinite(until) && until > now && until - now < 8 * 86_400_000
			? until - now
			: 0;
	// One refusal alone must not idle a lane through a long window: when the
	// message states no exact reset — only a bare clock time, or none — a
	// first failure's wait ends at the soonest window reset the last reading
	// reported, or about an hour when no reading names one.
	// An exhausted quota stays exhausted until its stated reset, so a bare
	// clock time counts in full there.
	const exhausted =
		/quota\b[^\n]{0,40}\bexhausted|\bexhausted\b[^\n]{0,40}\bquota|usage quota|(?:weekly|monthly|daily) (?:usage )?(?:limit|quota)|insufficient (?:balance|credits?|funds)/i.test(
			message,
		);
	const singleWait =
		consecutiveLimits === 1 &&
		!stated.exact &&
		!(exhausted && toolWait > 0) &&
		!(retryMs > 0)
			? Math.min(nextWindowReset(previous, now) ?? Infinity, 60 * 60_000)
			: Number.POSITIVE_INFINITY;
	const duration = Math.min(
		Math.max(
			Number.isFinite(new Date(now + retryMs).getTime()) ? retryMs : 0,
			toolWait,
			Math.min(60 * 60_000, 60_000 * 2 ** Math.min(consecutiveLimits - 1, 6)),
		),
		singleWait,
	);
	return {
		...previous,
		source: "error",
		observedAt: now,
		consecutiveLimits,
		backoffKind,
		backoffUntil: Math.max(previous?.backoffUntil ?? 0, now + duration),
		backoffStartedAt: now,
	};
}

/**
 * The tool stayed too slow to answer through its own retries. Pause the lane
 * briefly (1, 2, 4 … 15 min) instead of trying the next ready item against
 * the same slow tool; a later successful preparation clears the pause. A
 * pause already in place is kept: runs that were preparing together fail
 * together in one outage, and that outage lengthens the pause only once.
 */
export function unavailableBackoff(
	previous: BudgetSnapshot | undefined,
	now = Date.now(),
): BudgetSnapshot {
	if ((previous?.backoffUntil ?? 0) > now) return previous!;
	const consecutiveLimits = (previous?.consecutiveLimits ?? 0) + 1;
	const duration = Math.min(
		15 * 60_000,
		60_000 * 2 ** Math.min(consecutiveLimits - 1, 4),
	);
	return {
		...previous,
		source: "error",
		observedAt: now,
		consecutiveLimits,
		backoffKind: "preparation",
		backoffUntil: Math.max(previous?.backoffUntil ?? 0, now + duration),
		backoffStartedAt: now,
	};
}
