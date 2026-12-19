import type { BudgetSnapshot, UsageWindow } from "./scheduler-budget";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function parseBudgetSignal(
	signal: unknown,
	now = Date.now(),
): BudgetSnapshot {
	const snapshot: BudgetSnapshot = { observedAt: now, source: "unknown" };
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const root = record(signal);
	const limits = record(root.rate_limits ?? root.rateLimits ?? signal);
	const credits = record(limits.credits ?? root.credits);
	const balance = Number(credits.balance);
	const total = Number(credits.total);
	if (
		(typeof credits.balance === "number" ||
			(typeof credits.balance === "string" && credits.balance.trim() !== "")) &&
		Number.isFinite(balance) &&
		balance >= 0
	) {
		snapshot.credits = {
			balance,
			observedAt: now,
			...(Number.isFinite(total) && total > 0 ? { total } : {}),
		};
		snapshot.source = "native";
	}
	const candidates = [
		limits.primary,
		limits.secondary,
		limits.five_hour,
		limits.seven_day,
		limits,
	];
	for (const raw of candidates) {
		const window = record(raw);
		const used = window.used_percent ?? window.utilization;
		const remaining =
			typeof window.remainingPercent === "number"
				? window.remainingPercent
				: typeof used === "number"
					? 100 - used
					: undefined;
		if (
			remaining !== undefined &&
			Number.isFinite(remaining) &&
			remaining >= 0 &&
			remaining <= 100
		) {
			snapshot.remainingPercent = Math.min(
				snapshot.remainingPercent ?? 100,
				remaining,
			);
			snapshot.source = "native";
			const reset = window.resets_at ?? window.resetAt;
			const at =
				typeof reset === "number"
					? reset * 1000
					: typeof reset === "string"
						? Date.parse(reset)
						: NaN;
			if (Number.isFinite(at))
				snapshot.resetAt = Math.max(snapshot.resetAt ?? 0, at);
		}
	}
	if (root.status === "rejected" || root.status === "allowed_warning") {
		snapshot.remainingPercent = root.status === "rejected" ? 0 : 10;
		snapshot.remainingFromWindows = false;
		snapshot.source = "native";
		snapshot.remainingResetAt = epochMs(root.resetsAt ?? root.reset_at) ?? null;
		if (snapshot.remainingResetAt !== null)
			snapshot.resetAt = snapshot.remainingResetAt;
	}
	const used = root.sessions_used,
		cap = root.session_limit;
	if (
		typeof used === "number" &&
		typeof cap === "number" &&
		cap > 0 &&
		used >= 0
	) {
		snapshot.remainingPercent = Math.max(0, (100 * (cap - used)) / cap);
		snapshot.source = "native";
	}
	if (
		typeof root.estimatedCostUsd === "number" &&
		Number.isFinite(root.estimatedCostUsd) &&
		root.estimatedCostUsd >= 0
	) {
		snapshot.estimatedCostUsd = root.estimatedCostUsd;
		snapshot.source = "native";
	}
	const usage = usageWindows(limits, root);
	if (usage.plan) snapshot.plan = usage.plan;
	if (usage.windows.length) snapshot.windows = usage.windows;
	// A nested report (Claude's unifiedWindows, Codex's per-window entries)
	// still bounds the snapshot's remaining share for routing. The measured
	// windows are the truer share than a coarse status warning, while a hard
	// refusal counts as fully spent even when a window shows headroom.
	const floor = usage.windows.reduce<number | undefined>(
		(best, window) =>
			window.usedPercent !== undefined
				? Math.min(best ?? 100, 100 - window.usedPercent)
				: best,
		undefined,
	);
	if (floor !== undefined) {
		snapshot.remainingPercent =
			root.status === "rejected"
				? Math.min(snapshot.remainingPercent ?? 100, floor)
				: floor;
		if (root.status !== "rejected") {
			snapshot.remainingFromWindows = true;
			delete snapshot.remainingResetAt;
		}
		snapshot.source = "native";
		const resets = usage.windows
			.map((window) => window.resetAt)
			.filter((at): at is number => at !== undefined);
		if (resets.length)
			snapshot.resetAt = Math.max(snapshot.resetAt ?? 0, ...resets);
	}
	return snapshot;
}

const CLAUDE_WINDOW_NAMES: Record<string, string> = {
	five_hour: "5-hour",
	seven_day: "Weekly",
	seven_day_opus: "Weekly Opus",
	seven_day_sonnet: "Weekly Sonnet",
	seven_day_overage_included: "Weekly extra usage",
	overage: "Extra usage",
};
const CODEX_WINDOW_NAMES: Record<number, string> = {
	300: "5-hour",
	10080: "Weekly",
	43200: "Monthly",
};
function epochMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value))
		return value > 1e12 ? value : value * 1000;
	if (typeof value === "string") {
		const at = Date.parse(value);
		return Number.isFinite(at) ? at : undefined;
	}
	return undefined;
}
/** Plan, credit source and each named window a tool reports for itself. */
function usageWindows(
	limits: Record<string, unknown>,
	root: Record<string, unknown>,
): { plan?: string; windows: UsageWindow[] } {
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const windows: UsageWindow[] = [];
	let plan: string | undefined;
	const planType = limits.plan_type ?? limits.planType;
	if (typeof planType === "string" && planType) plan = planType;
	const credits = record(limits.credits);
	if (credits.unlimited === true)
		plan = plan ? `${plan} · unlimited` : "Unlimited";
	else if (typeof credits.balance === "string" && credits.balance)
		windows.push({ name: "Credits", detail: `${credits.balance} left` });
	const limitName =
		typeof limits.limit_name === "string" && limits.limit_name
			? limits.limit_name
			: typeof limits.limit_id === "string" && limits.limit_id
				? limits.limit_id
				: undefined;
	for (const key of ["primary", "secondary"]) {
		const window = record(limits[key]);
		const used = window.used_percent ?? window.usedPercent;
		if (typeof used !== "number" || !Number.isFinite(used)) continue;
		const duration = window.window_minutes ?? window.windowDurationMins;
		const minutes = typeof duration === "number" ? duration : undefined;
		const span = minutes
			? (CODEX_WINDOW_NAMES[minutes] ?? `${minutes} minutes`)
			: key;
		const entry: UsageWindow = {
			name: limitName ? `${limitName} ${span}` : span,
			usedPercent: Math.min(100, Math.max(0, used)),
			resetAt: epochMs(window.resets_at ?? window.resetsAt ?? window.resetAt),
			...(minutes ? { durationMinutes: minutes } : {}),
		};
		windows.push(entry);
	}
	for (const key of ["five_hour", "seven_day"]) {
		const window = record(limits[key]);
		const used = window.used_percent ?? window.utilization;
		if (typeof used !== "number" || !Number.isFinite(used)) continue;
		windows.push({
			name: CLAUDE_WINDOW_NAMES[key]!,
			usedPercent: Math.min(100, Math.max(0, used)),
			resetAt: epochMs(window.resets_at ?? window.resetsAt ?? window.resetAt),
		});
	}
	const unified = record(limits.unifiedWindows);
	for (const [key, name] of Object.entries(CLAUDE_WINDOW_NAMES)) {
		const window = record(unified[key]);
		const utilization = window.utilization;
		if (typeof utilization !== "number" || !Number.isFinite(utilization))
			continue;
		windows.push({
			name,
			usedPercent: Math.min(100, Math.max(0, utilization * 100)),
			resetAt: epochMs(window.resetsAt ?? window.reset_at),
		});
	}
	const type = limits.rateLimitType ?? limits.rate_limit_type;
	if (typeof type === "string" && type && !(type in unified)) {
		windows.push({
			name: CLAUDE_WINDOW_NAMES[type] ?? type.replaceAll("_", " "),
			usedPercent:
				root.status === "rejected"
					? 100
					: typeof limits.used_percent === "number"
						? limits.used_percent
						: undefined,
			resetAt: epochMs(limits.resetsAt ?? limits.reset_at),
		});
	}
	const used = root.sessions_used,
		cap = root.session_limit;
	if (
		typeof used === "number" &&
		typeof cap === "number" &&
		cap > 0 &&
		used >= 0
	)
		windows.push({
			name: "Sessions",
			usedPercent: Math.min(100, Math.max(0, (100 * used) / cap)),
			detail: `${used} of ${cap} sessions`,
		});
	return { plan, windows };
}
/** One plain line per tool: plan or credit source, each limit used and reset. */
export function describeUsage(snapshot: BudgetSnapshot | undefined): string {
	if (!snapshot) return "";
	const parts: string[] = [];
	if (snapshot.plan) parts.push(snapshot.plan);
	for (const window of snapshot.windows ?? []) {
		const name = window.name.charAt(0).toUpperCase() + window.name.slice(1);
		if (window.usedPercent !== undefined) {
			let text = `${name}: ${Math.round(window.usedPercent)}% used`;
			if (window.detail) text += ` (${window.detail})`;
			if (window.resetAt && window.resetAt > Date.now())
				text += `, resets ${new Date(window.resetAt).toLocaleString(undefined, {
					month: "short",
					day: "numeric",
					hour: "numeric",
					minute: "2-digit",
				})}`;
			parts.push(text);
		} else if (window.detail) parts.push(`${name}: ${window.detail}`);
	}
	if (
		snapshot.credits &&
		!snapshot.windows?.some((window) => window.name === "Credits")
	)
		parts.push(
			`Credits: ${snapshot.credits.balance}${snapshot.credits.total ? ` of ${snapshot.credits.total}` : ""} left`,
		);
	if (snapshot.estimatedCostUsd !== undefined)
		parts.push(`cost $${snapshot.estimatedCostUsd.toFixed(2)} today`);
	if (!parts.length && snapshot.note) return snapshot.note;
	const text = parts.join(" · ");
	return snapshot.note ? `${text} — ${snapshot.note}` : text;
}
/** True when any reported window is at or above ~90% used. */
export function nearUsageLimit(snapshot: BudgetSnapshot | undefined): boolean {
	return (snapshot?.windows ?? []).some(
		(window) => window.usedPercent !== undefined && window.usedPercent >= 90,
	);
}

/** Keep a rolling baseline even when probes are more frequent than an hour. */
export function withPreviousUsage(
	reading: BudgetSnapshot,
	prior: BudgetSnapshot | undefined,
): BudgetSnapshot {
	if (
		reading.source !== "native" ||
		prior?.source !== "native" ||
		prior.observedAt > reading.observedAt ||
		prior.plan !== reading.plan
	)
		return reading;
	const {
		observedAt,
		source,
		windows,
		remainingPercent,
		remainingFromWindows,
		resetAt,
		plan,
	} = prior;
	const anchor = prior.usageAnchor ?? {
		observedAt,
		source,
		windows,
		remainingPercent,
		remainingFromWindows,
		resetAt,
		plan,
	};
	const age = reading.observedAt - anchor.observedAt;
	if (age < 6 * HOUR_MS)
		return {
			...reading,
			previousUsage: age >= HOUR_MS ? anchor : prior.previousUsage,
			usageAnchor: anchor,
		};
	return {
		...reading,
		previousUsage: age <= DAY_MS ? anchor : reading.previousUsage,
		usageAnchor: undefined,
	};
}
