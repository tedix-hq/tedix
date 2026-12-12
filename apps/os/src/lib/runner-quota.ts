import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sentenceCase } from "@/lib/format";
import {
	attemptExecutorKey,
	isStaleRunnerReport,
	type WorkAttemptProjection,
} from "./work-runners";

export type RunnerQuotaWindow = {
	name: string;
	remainingPercent: number | null;
	usedPercent: number | null;
	resetAt: string | null;
	detail?: string;
};

export type RunnerQuotaSummary = {
	planType: string | null;
	windows: RunnerQuotaWindow[];
};

const QUOTA_WINDOW_NAMES: Record<string, string> = {
	five_hour: "5-hour",
	fivehour: "5-hour",
	"5-hour": "5-hour",
	"5h": "5-hour",
	seven_day: "Weekly",
	sevenday: "Weekly",
	weekly: "Weekly",
	"7d": "Weekly",
	seven_day_opus: "Weekly Opus",
	weeklyopus: "Weekly Opus",
	seven_day_sonnet: "Weekly Sonnet",
	weeklysonnet: "Weekly Sonnet",
	seven_day_overage_included: "Weekly extra usage",
	overage: "Extra usage",
	monthly: "Monthly",
};

const QUOTA_MINUTES_NAMES: Record<number, string> = {
	300: "5-hour",
	10080: "Weekly",
	43200: "Monthly",
};

function clampPercent(value: number): number {
	return Math.round(Math.min(100, Math.max(0, value)));
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toIsoReset(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		const ms = value > 1e12 ? value : value * 1000;
		return new Date(ms).toISOString();
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return null;
}

function normalizeQuotaWindowName(
	rawName: unknown,
	windowMinutes?: unknown,
): string | null {
	const minutes = finiteNumber(windowMinutes);
	if (minutes !== null && QUOTA_MINUTES_NAMES[minutes]) {
		const prefix =
			typeof rawName === "string" &&
			rawName.trim() &&
			!/^(primary|secondary|five_?hour|seven_?day|weekly|monthly)$/i.test(
				rawName.trim(),
			)
				? rawName.trim()
				: null;
		const span = QUOTA_MINUTES_NAMES[minutes]!;
		if (!prefix) return span;
		return prefix.toLowerCase().includes(span.toLowerCase())
			? prefix
			: `${prefix} ${span}`;
	}
	if (typeof rawName !== "string" || !rawName.trim()) return null;
	const trimmed = rawName.trim();
	const normalizedKey = trimmed.toLowerCase().replace(/\s+/g, "");
	const mapped =
		QUOTA_WINDOW_NAMES[trimmed.toLowerCase()] ??
		QUOTA_WINDOW_NAMES[normalizedKey];
	if (mapped) return mapped;
	return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function parseQuotaWindowRecord(
	raw: Record<string, unknown>,
	fallbackName?: string,
): RunnerQuotaWindow | null {
	const name = normalizeQuotaWindowName(
		raw.name ?? raw.label ?? raw.window ?? fallbackName,
		raw.windowMinutes ?? raw.window_minutes,
	);
	if (!name) return null;

	const rawRemaining = finiteNumber(
		raw.remainingPercent ?? raw.remaining_percent,
	);
	const rawUsed = finiteNumber(raw.usedPercent ?? raw.used_percent);
	const rawUtilization = finiteNumber(raw.utilization);

	let remainingPercent: number | null = null;
	let usedPercent: number | null = null;

	if (rawRemaining !== null) {
		remainingPercent = clampPercent(rawRemaining);
		usedPercent =
			rawUsed !== null ? clampPercent(rawUsed) : 100 - remainingPercent;
	} else if (rawUsed !== null) {
		usedPercent = clampPercent(rawUsed);
		remainingPercent = 100 - usedPercent;
	} else if (rawUtilization !== null) {
		usedPercent = clampPercent(
			rawUtilization <= 1 ? rawUtilization * 100 : rawUtilization,
		);
		remainingPercent = 100 - usedPercent;
	}

	const detail =
		typeof raw.detail === "string" && raw.detail.trim().length > 0
			? raw.detail.trim()
			: undefined;
	if (remainingPercent === null && !detail) return null;

	const resetAt = toIsoReset(
		raw.resetAt ?? raw.resetsAt ?? raw.reset_at ?? raw.resets_at,
	);

	return {
		name,
		remainingPercent,
		usedPercent,
		resetAt,
		...(detail ? { detail } : {}),
	};
}

function runnerQuotaSummary(
	lane: DispatcherHealthReport,
	attempts: readonly WorkAttemptProjection[] = [],
	now = Date.now(),
): RunnerQuotaSummary | null {
	const laneRecord = lane as unknown as Record<string, unknown>;
	const dutyRecord: Record<string, unknown> = isRecord(lane.duty)
		? lane.duty
		: {};

	const candidates: Record<string, unknown>[] = [];
	const pushCandidate = (value: unknown) => {
		if (isRecord(value)) candidates.push(value);
	};

	for (const container of [laneRecord, dutyRecord]) {
		pushCandidate(container.quota);
		pushCandidate(container.rateLimits);
		pushCandidate(container.rate_limits);
		pushCandidate(container.subscription);
		pushCandidate(container.budget);
		if (isRecord(container.budgets)) {
			pushCandidate(container.budgets[lane.executor]);
		}
	}
	pushCandidate(laneRecord);
	pushCandidate(dutyRecord);

	let planType: string | null = null;
	const windowsByKey = new Map<string, RunnerQuotaWindow>();
	const addWindow = (window: RunnerQuotaWindow | null) => {
		if (!window) return;
		const key = window.name.toLowerCase();
		if (!windowsByKey.has(key)) {
			windowsByKey.set(key, window);
		}
	};

	for (const source of candidates) {
		if (!planType) {
			const rawPlan = source.planType ?? source.plan_type ?? source.plan;
			if (typeof rawPlan === "string" && rawPlan.trim().length > 0) {
				planType = sentenceCase(rawPlan.trim());
			}
		}

		if (Array.isArray(source.windows)) {
			for (const entry of source.windows) {
				if (isRecord(entry)) addWindow(parseQuotaWindowRecord(entry));
			}
		}

		if (isRecord(source.unifiedWindows)) {
			for (const [key, entry] of Object.entries(source.unifiedWindows)) {
				if (isRecord(entry)) addWindow(parseQuotaWindowRecord(entry, key));
			}
		}

		const namedProps: Array<[string, string]> = [
			["fiveHour", "5-hour"],
			["five_hour", "5-hour"],
			["weekly", "Weekly"],
			["sevenDay", "Weekly"],
			["seven_day", "Weekly"],
			["weeklyOpus", "Weekly Opus"],
			["seven_day_opus", "Weekly Opus"],
			["weeklySonnet", "Weekly Sonnet"],
			["seven_day_sonnet", "Weekly Sonnet"],
			["primary", "Primary"],
			["secondary", "Secondary"],
		];
		for (const [prop, fallback] of namedProps) {
			if (isRecord(source[prop])) {
				addWindow(
					parseQuotaWindowRecord(
						source[prop] as Record<string, unknown>,
						fallback,
					),
				);
			}
		}

		if (
			windowsByKey.size === 0 &&
			(finiteNumber(source.remainingPercent ?? source.remaining_percent) !==
				null ||
				finiteNumber(source.usedPercent ?? source.used_percent) !== null)
		) {
			const fallbackName =
				typeof (source.rateLimitType ?? source.rate_limit_type) === "string"
					? String(source.rateLimitType ?? source.rate_limit_type)
					: "Quota";
			addWindow(parseQuotaWindowRecord(source, fallbackName));
		}
	}

	// Enrich from recent settled Attempts carrying native subscription readings whose window has not yet reset.
	const matchingAttempts = attempts
		.filter(({ attempt }) => attemptExecutorKey(attempt) === lane.executor)
		.sort((a, b) =>
			(b.attempt.finishedAt ?? b.attempt.startedAt).localeCompare(
				a.attempt.finishedAt ?? a.attempt.startedAt,
			),
		);

	for (const { attempt } of matchingAttempts) {
		const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
		const metrics = isRecord(metadata.runnerMetrics)
			? metadata.runnerMetrics
			: {};
		const sub = isRecord(metadata.runnerSubscription)
			? metadata.runnerSubscription
			: isRecord(metrics.subscription)
				? metrics.subscription
				: null;
		if (!sub) continue;
		const after = finiteNumber(sub.after);
		const resetIso = toIsoReset(sub.resetAt);
		if (after === null || !resetIso) continue;
		if (Date.parse(resetIso) <= now) continue;
		const name = normalizeQuotaWindowName(sub.window, sub.windowMinutes);
		if (!name) continue;
		const usedPercent = clampPercent(after);
		addWindow({
			name,
			usedPercent,
			remainingPercent: 100 - usedPercent,
			resetAt: resetIso,
		});
	}

	const windows = [...windowsByKey.values()];
	if (!planType && windows.length === 0) return null;
	return { planType, windows };
}

export function machineRunnerQuotas(
	reports: readonly DispatcherHealthReport[],
	attempts: readonly WorkAttemptProjection[],
	now: number,
) {
	const fresh = reports.filter((report) => !isStaleRunnerReport(report, now));
	const planReadings = fresh.flatMap(({ duty }) => [
		...Object.entries(duty?.planUsage ?? {}),
		...(duty?.providers ?? []).flatMap((provider) =>
			provider.planUsage ? [[provider.id, provider.planUsage] as const] : [],
		),
	]);
	planReadings.sort(([, a], [, b]) => b.observedAt - a.observedAt);

	const quotas = new Map<string, RunnerQuotaSummary>();
	function merge(provider: string, quota: RunnerQuotaSummary) {
		const providerId = provider === "claudeAgent" ? "claude-code" : provider;
		const existing = quotas.get(providerId);
		if (!existing) {
			quotas.set(providerId, quota);
			return;
		}
		existing.planType ??= quota.planType;
		for (const window of quota.windows) {
			if (
				!existing.windows.some(
					({ name }) => name.toLowerCase() === window.name.toLowerCase(),
				)
			) {
				existing.windows.push(window);
			}
		}
	}

	for (const [provider, reading] of planReadings) {
		const windows = reading.windows.flatMap((entry) => {
			const window = parseQuotaWindowRecord({
				...entry,
				windowMinutes: entry.durationMinutes,
			});
			return window ? [window] : [];
		});
		if (windows.length > 0) {
			merge(provider, { planType: reading.plan ?? null, windows });
		}
	}

	for (const report of fresh.sort((a, b) =>
		b.observedAt.localeCompare(a.observedAt),
	)) {
		const hasProviderReading = report.duty?.providers?.some(
			({ planUsage }) => planUsage,
		);
		const quota = runnerQuotaSummary(
			report,
			hasProviderReading ? [] : attempts,
			now,
		);
		if (quota) merge(report.executor, quota);
	}

	return quotas;
}
