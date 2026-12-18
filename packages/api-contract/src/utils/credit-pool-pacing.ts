import type {
	CreditPoolReading,
	ProviderCreditPool,
} from "../schemas/runner-providers";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function creditBudgetWindow(period: "day" | "week", now: number) {
	const day = Math.floor(now / DAY_MS);
	// The Unix epoch was a Thursday. UTC budget weeks start on Monday.
	const start = (period === "day" ? day : day - ((day + 3) % 7)) * DAY_MS;
	return { start, duration: DAY_MS * (period === "day" ? 1 : 7) };
}

export function creditBalanceConstraint(pool: ProviderCreditPool, now: number) {
	if (Date.parse(pool.expiresAt) <= now) return "expired";
	if (!pool.balance) return "missing balance";
	const at = Date.parse(pool.balance.asOf);
	if (at > now) return "future balance";
	if (now - at >= DAY_MS) return "stale balance";
	return null;
}

export function creditPoolReading(
	id: string,
	name: string,
	pool: ProviderCreditPool,
	now: number,
	spend: { sinceBalanceUsd: number; inWindowUsd: number } | null,
): CreditPoolReading {
	const { balance, budget, expiresAt, originalUsd } = pool;
	const window = budget && creditBudgetWindow(budget.period, now);
	const windowElapsed = window ? (now - window.start) / window.duration : null;
	const unavailable = creditBalanceConstraint(pool, now);
	const remainingUsd =
		!unavailable && spend && balance
			? Math.max(0, balance.remainingUsd - spend.sinceBalanceUsd)
			: null;
	const windowSpentUsd =
		!unavailable && spend && balance && window
			? (Date.parse(balance.asOf) >= window.start
					? (balance.windowSpentUsd ?? 0)
					: 0) + spend.inWindowUsd
			: null;
	let constraint: CreditPoolReading["constraint"] = unavailable ?? "available";
	if (!unavailable) {
		if (remainingUsd === null) constraint = "spend unavailable";
		else if (remainingUsd <= 0) constraint = "balance exhausted";
		else if (budget && windowSpentUsd !== null && windowElapsed !== null) {
			if (windowSpentUsd >= budget.usd) constraint = "budget exhausted";
			else if (windowSpentUsd > budget.usd * windowElapsed)
				constraint = "ahead of budget";
		}
	}
	const observedHours = balance
		? (now - Date.parse(balance.asOf)) / HOUR_MS
		: 0;
	const runwayHours =
		remainingUsd !== null &&
		spend &&
		spend.sinceBalanceUsd > 0 &&
		observedHours >= 1
			? (remainingUsd * observedHours) / spend.sinceBalanceUsd
			: Infinity;
	return {
		id,
		name,
		asOf: balance?.asOf ?? null,
		expiresAt,
		originalUsd,
		remainingUsd,
		budget,
		windowSpentUsd,
		windowElapsed,
		...(constraint === "available" &&
			runwayHours < (Date.parse(expiresAt) - now) / HOUR_MS && { runwayHours }),
		constraint,
	};
}

export function describeCreditPool(
	reading: CreditPoolReading,
	constraint: string = reading.constraint,
) {
	return `${reading.name} credit pool ${constraint} (balance ${reading.asOf ?? "missing"})`;
}
