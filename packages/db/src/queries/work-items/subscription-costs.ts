import { RunnerPlanUsageSchema } from "@tedix/api-contract/schemas/runner-plan-usage";
import { resolveAttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import { type RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { RunnerSubscriptionUsageSchema } from "@tedix/api-contract/schemas/work-agent-sessions";

const WEEK_MINUTES = 7 * 24 * 60;
const MONTH_MINUTES = 30 * 24 * 60;

type SubscriptionRun = {
	attemptId: string;
	harness: string;
	model: string | null;
	provider: string | null;
	finishedAt: string | null;
	turnFinishedAt: unknown;
	input: number | null;
	output: number | null;
	settledCostUsd: number | null;
	reading: unknown;
	launch: unknown;
};

type WeightedRun = { id: string; finishedAt: number; tokens: number };
type SettledRun = WeightedRun & { costUsd: number | null };
type QuotaWindow = {
	provider: string;
	name: string;
	resetAt: number;
	windowMinutes: number;
	prices: Set<number>;
	configuredPrices: Set<number>;
	samples: Map<number, number>;
	runs: SettledRun[];
};

function decode(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

function quotaProvider(run: SubscriptionRun) {
	const provider = run.provider ?? run.harness;
	switch (provider) {
		case "openai":
		case "codex":
			return "openai";
		case "anthropic":
		case "claude-code":
		case "claudeAgent":
			return "anthropic";
		default:
			return provider;
	}
}

/** The plan window a run's readings belong to. `resetAt` is missing when it kept none. */
function planWindow(run: Pick<SubscriptionRun, "reading" | "launch">) {
	const reading = RunnerSubscriptionUsageSchema.safeParse(
		decode(run.reading),
	).data;
	const launch = RunnerPlanUsageSchema.safeParse(decode(run.launch)).data;
	// Older native runners sent only their launch reading. Recover the shared
	// account-wide window without pulling in the model-specific allowances.
	const weekly = launch?.windows.filter(({ name, durationMinutes }) =>
		/^weekly$/i.test(name)
			? durationMinutes === undefined || durationMinutes === WEEK_MINUTES
			: durationMinutes === WEEK_MINUTES &&
				/^(?:primary|secondary|7d)$/i.test(name),
	);
	const launchWindow = weekly?.length === 1 ? weekly[0] : undefined;
	return {
		reading,
		launch,
		launchWindow,
		resetAt: reading?.resetAt ?? launchWindow?.resetAt,
		windowMinutes: reading?.windowMinutes ?? WEEK_MINUTES,
	};
}

/** When the earliest plan window these runs were measured in began, as epoch ms. */
export function earliestPlanWindowStart(
	runs: Pick<SubscriptionRun, "reading" | "launch">[],
) {
	let start = Infinity;
	for (const run of runs) {
		const { resetAt, windowMinutes } = planWindow(run);
		if (resetAt) start = Math.min(start, resetAt - windowMinutes * 60_000);
	}
	return start;
}

/** Allocate each observed increase once and use a single token rate per quota window and UTC day. */
export function allocateSubscriptionCosts(
	runs: SubscriptionRun[],
	from: string,
	to: string,
	attemptPricing: RoutingPolicy["attemptPricing"],
) {
	const until = Date.parse(to);
	const since = Date.parse(from);
	const windows = new Map<string, QuotaWindow>();
	const unobserved: { provider: string; run: SettledRun }[] = [];
	for (const run of runs) {
		const provider = quotaProvider(run);
		const {
			reading,
			launch,
			launchWindow,
			resetAt: observedResetAt,
			windowMinutes,
		} = planWindow(run);
		if (!observedResetAt) {
			// An expired run keeps no plan reading; it joins its provider's window below.
			const finishedAt = runFinishedAt(run, undefined);
			if (Number.isFinite(finishedAt) && finishedAt <= until)
				unobserved.push({
					provider,
					run: {
						id: run.attemptId,
						finishedAt,
						tokens: (run.input ?? 0) + (run.output ?? 0),
						costUsd: run.settledCostUsd,
					},
				});
			continue;
		}
		// The provider's cycle reset joins the native and hosted observations, whose
		// window labels can differ. Keep explicitly named model windows separate.
		const name =
			windowMinutes === WEEK_MINUTES &&
			(!reading || /^(?:weekly|primary|secondary|7d)$/i.test(reading.window))
				? "weekly"
				: reading?.window.toLowerCase();
		// Claude's weekly reset is reported with sub-second drift around its scheduled minute.
		const resetAt =
			provider === "anthropic" && name === "weekly"
				? Math.round(observedResetAt / 60_000) * 60_000
				: observedResetAt;
		const key = JSON.stringify([provider, name, windowMinutes, resetAt]);
		let window = windows.get(key);
		if (!window) {
			window = {
				provider,
				name: name ?? "weekly",
				resetAt,
				windowMinutes,
				prices: new Set(),
				configuredPrices: new Set(),
				samples: new Map(),
				runs: [],
			};
			windows.set(key, window);
		}
		const record = (at: number, percent: number) => {
			if (at >= resetAt - windowMinutes * 60_000 && at < resetAt && at <= until)
				window.samples.set(at, Math.max(percent, window.samples.get(at) ?? 0));
		};
		if (reading) {
			window.prices.add(reading.monthlyPriceUsd);
			record(reading.beforeAt, reading.before);
			record(reading.afterAt, reading.after);
		} else if (launch && launchWindow?.usedPercent !== undefined) {
			record(launch.observedAt, launchWindow.usedPercent);
			const configured = resolveAttemptPricing(
				{ attemptPricing },
				run.harness,
				run.provider,
				run.model,
			);
			if (
				configured?.basis === "subscription_share" &&
				configured.windowMinutes === windowMinutes &&
				(!configured.window || configured.window === launchWindow.name)
			)
				window.configuredPrices.add(configured.monthlyPriceUsd);
		}
		const tokens = (run.input ?? 0) + (run.output ?? 0);
		const finishedAt = runFinishedAt(run, reading?.afterAt);
		if (finishedAt < resetAt && finishedAt <= until)
			window.runs.push({
				id: run.attemptId,
				finishedAt,
				tokens,
				costUsd: run.settledCostUsd,
			});
	}

	for (const { provider, run } of unobserved) {
		const open = [...windows.values()].filter(
			(window) =>
				window.provider === provider &&
				run.finishedAt >= window.resetAt - window.windowMinutes * 60_000 &&
				run.finishedAt < window.resetAt,
		);
		// The account-wide weekly window, never a model-specific allowance.
		const shared = open.filter((window) => window.name === "weekly");
		const window = shared.length === 1 ? shared[0] : undefined;
		window?.runs.push(run);
	}

	const costs = new Map<string, { usd: number; chargedAt: number }>();
	const planMovement = [];
	for (const window of windows.values()) {
		const prices = window.prices.size ? window.prices : window.configuredPrices;
		const monthlyPrice = prices.size === 1 ? [...prices][0] : undefined;
		const samples = [...window.samples.entries()].sort(([a], [b]) => a - b);
		const baseline = samples[0];
		if (!baseline) continue;
		const pending = window.runs
			.filter(({ finishedAt }) => finishedAt >= baseline[0])
			.sort((a, b) => a.finishedAt - b.finishedAt);
		let observedPercent = 0;
		let recordedAttemptCostUsd = 0;
		let unpricedAttempts = 0;
		let firstReadingAt: number | undefined;
		let lastReadingAt = baseline[0];
		// Keep the first baseline inside the report across flat readings.
		let reportBaselineAt = baseline[0];
		const days = new Map<
			number,
			{
				movement: number;
				runs: (WeightedRun & { chargedAt: number })[];
				tokens: number;
			}
		>();
		let percent = baseline[1];
		let cursor = 0;
		for (const [at, nextPercent] of samples) {
			if (nextPercent === percent && reportBaselineAt < since)
				reportBaselineAt = at;
			if (nextPercent <= percent) continue;
			const movement = nextPercent - percent;
			percent = nextPercent;
			const inReport = reportBaselineAt >= since;
			if (inReport) {
				firstReadingAt ??= reportBaselineAt;
				observedPercent += movement;
			}
			const day = Math.floor(at / 86_400_000);
			let pool = days.get(day);
			if (!pool) {
				pool = { movement: 0, runs: [], tokens: 0 };
				days.set(day, pool);
			}
			pool.movement += movement;
			while (cursor < pending.length && pending[cursor]!.finishedAt <= at) {
				const run = pending[cursor++]!;
				// Flat readings can precede the next increase. Include the runs
				// waiting across them in the same report as their allocation.
				if (firstReadingAt !== undefined && run.finishedAt > firstReadingAt) {
					if (run.costUsd === null) unpricedAttempts++;
					else recordedAttemptCostUsd += run.costUsd;
				}
				if (run.tokens > 0) {
					pool.runs.push({ ...run, chargedAt: at });
					pool.tokens += run.tokens;
				}
			}
			lastReadingAt = at;
			reportBaselineAt = at;
		}
		if (firstReadingAt !== undefined) {
			const observedUsd =
				monthlyPrice === undefined
					? null
					: (observedPercent / 100) *
						monthlyPrice *
						(window.windowMinutes / MONTH_MINUTES);
			planMovement.push({
				provider: window.provider,
				window: window.name,
				resetAt: window.resetAt,
				from: firstReadingAt,
				to: lastReadingAt,
				observedPercent,
				observedUsd,
				recordedAttemptCostUsd,
				unpricedAttempts,
				unexplainedUsd:
					observedUsd === null ? null : observedUsd - recordedAttemptCostUsd,
			});
		}
		if (monthlyPrice === undefined) continue;
		for (const pool of days.values()) {
			if (!pool.tokens) continue;
			const cost =
				(pool.movement / 100) *
				monthlyPrice *
				(window.windowMinutes / MONTH_MINUTES);
			for (const run of pool.runs)
				costs.set(run.id, {
					usd: (cost * run.tokens) / pool.tokens,
					chargedAt: run.chargedAt,
				});
		}
	}
	return { costs, planMovement };
}

function runFinishedAt(
	run: SubscriptionRun,
	readingAfterAt: number | undefined,
) {
	const turnFinishedAt =
		typeof run.turnFinishedAt === "string"
			? Date.parse(run.turnFinishedAt)
			: NaN;
	return Number.isFinite(turnFinishedAt)
		? turnFinishedAt
		: (readingAfterAt ?? Date.parse(run.finishedAt ?? ""));
}
