import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { z } from "zod";
import { RunnerSubscriptionUsageSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import type { BudgetSnapshot } from "./scheduler-pacing";

type SubscriptionPricing = Extract<
	AttemptPricing,
	{ basis: "subscription_share" }
>;
export type SubscriptionUsage = z.infer<typeof RunnerSubscriptionUsageSchema>;

export function measureSubscriptionUsage(
	price: SubscriptionPricing,
	before: BudgetSnapshot | undefined,
	after: BudgetSnapshot | undefined,
	startedAt: number,
	finishedAt: number,
	maxAgeMs: number,
): SubscriptionUsage | undefined {
	if (
		before?.source !== "native" ||
		after?.source !== "native" ||
		before.plan !== after.plan ||
		before.observedAt > startedAt ||
		startedAt - before.observedAt > maxAgeMs ||
		after.observedAt < startedAt ||
		Math.abs(after.observedAt - finishedAt) > maxAgeMs
	)
		return undefined;
	const initial = pricingWindows(price, before);
	const final = pricingWindows(price, after);
	if (initial.length !== 1 || final.length !== 1) return undefined;
	const [from] = initial;
	const [to] = final;
	if (!from || !to || from.name !== to.name || from.resetAt !== to.resetAt)
		return undefined;
	return RunnerSubscriptionUsageSchema.safeParse({
		window: from.name,
		windowMinutes: price.windowMinutes,
		monthlyPriceUsd: price.monthlyPriceUsd,
		resetAt: from.resetAt,
		before: from.usedPercent,
		after: to.usedPercent,
		beforeAt: before.observedAt,
		afterAt: after.observedAt,
	}).data;
}

function pricingWindows(
	price: Pick<SubscriptionPricing, "window" | "windowMinutes">,
	reading: BudgetSnapshot,
) {
	const eligible = (reading.windows ?? []).filter(
		(window) =>
			(!price.window || window.name === price.window) &&
			window.resetAt !== undefined &&
			window.usedPercent !== undefined &&
			(window.durationMinutes === undefined ||
				window.durationMinutes === price.windowMinutes),
	);
	if (price.window || eligible.length <= 1) return eligible;
	const exact = eligible.filter(
		(window) => window.durationMinutes === price.windowMinutes,
	);
	if (exact.length === 1) return exact;
	// The T3 runner reports the account-wide allowance alongside model-specific windows.
	if (price.windowMinutes === 10_080) {
		const weekly = exact.filter((window) => window.name === "Weekly");
		if (
			weekly.length === 1 &&
			exact.every(
				(window) =>
					window.name === "Weekly" || window.name.startsWith("Weekly · "),
			)
		)
			return weekly;
	}
	const preferredPattern =
		price.windowMinutes >= 1440
			? /(?:week|7d|secondary)/i
			: price.windowMinutes <= 360
				? /(?:5h|hour|primary)/i
				: null;
	if (!preferredPattern) return eligible;
	const narrowed = eligible.filter((window) =>
		preferredPattern.test(window.name),
	);
	return narrowed.length === 1 ? narrowed : eligible;
}

export async function estimateSubscriptionShare(
	price: SubscriptionPricing,
	reading: BudgetSnapshot | undefined,
	startedAt: number,
	finishedAt: number,
	maxAgeMs: number,
	attemptUsage: { input: number; output: number } | null | undefined,
	windowTokensSince: (since: number, until: number) => Promise<number>,
	launchReading?: BudgetSnapshot,
): Promise<number | undefined> {
	if (!attemptUsage) return;
	const attemptTokens = attemptUsage.input + attemptUsage.output;
	if (!Number.isSafeInteger(attemptTokens) || attemptTokens <= 0) return;

	const priceFromWindow = async (
		snapshot: BudgetSnapshot,
		asOf: number,
		includesAttempt: boolean,
	) => {
		const windows = pricingWindows(price, snapshot);
		const window = windows[0];
		if (windows.length !== 1 || !window?.resetAt || !window.usedPercent) return;
		const windowStart = window.resetAt - price.windowMinutes * 60_000;
		if (
			startedAt < windowStart ||
			snapshot.observedAt < windowStart ||
			Math.max(snapshot.observedAt, asOf) >= window.resetAt
		)
			return;
		try {
			const windowTokens = await windowTokensSince(
				windowStart,
				includesAttempt ? finishedAt : snapshot.observedAt,
			);
			if (
				!Number.isSafeInteger(windowTokens) ||
				windowTokens < (includesAttempt ? attemptTokens : 1)
			)
				return;
			const usedWindowUsd =
				(window.usedPercent / 100) *
				price.monthlyPriceUsd *
				(price.windowMinutes / (30 * 24 * 60));
			const usdPerToken = usedWindowUsd / windowTokens;
			const usd = attemptTokens * usdPerToken;
			if (Number.isSafeInteger(Math.round(usd * 1_000_000)) && usd > 0)
				return usd;
		} catch {
			// A missing ledger prevents pricing from this reading.
		}
	};

	if (
		reading?.source === "native" &&
		reading.observedAt >= startedAt &&
		Math.abs(finishedAt - reading.observedAt) <= maxAgeMs
	) {
		const estimate = await priceFromWindow(reading, finishedAt, true);
		if (estimate !== undefined) return estimate;
	}

	// Launch quota and its ledger describe an earlier price per token.
	// Neither the end of that quota window nor the size of this run changes that sample.
	if (
		launchReading?.source === "native" &&
		launchReading.observedAt <= startedAt &&
		startedAt - launchReading.observedAt <= maxAgeMs
	)
		return priceFromWindow(launchReading, startedAt, false);
}

function tokenTotal(
	usage: { input_tokens?: number; output_tokens?: number } | undefined,
) {
	if (
		typeof usage?.input_tokens !== "number" ||
		typeof usage.output_tokens !== "number"
	)
		return undefined;
	const total = usage.input_tokens + usage.output_tokens;
	return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

type Ledger = "cumulative" | "messages";
type Provenance = "interactive" | "runner" | "other" | "unknown";

function isRunnerDirectory(cwd: unknown) {
	return (
		typeof cwd === "string" &&
		/[/\\]\.tedix[/\\](?:dispatchers|machine-workspaces)[/\\]/.test(cwd)
	);
}

function codexProvenance(meta: {
	cwd?: unknown;
	originator?: unknown;
	source?: unknown;
	thread_source?: unknown;
}): Provenance {
	if (
		meta.originator === "tedix-lane-dispatcher" ||
		isRunnerDirectory(meta.cwd)
	)
		return "runner";
	if (
		meta.source === "exec" ||
		(meta.thread_source != null && meta.thread_source !== "user") ||
		typeof meta.source === "object"
	)
		return "other";
	if (
		(meta.thread_source === "user" && meta.source === "vscode") ||
		(meta.source === "cli" && meta.originator === "codex_cli_rs")
	)
		return "interactive";
	return "unknown";
}

export async function subscriptionWindowTokens(
	transcripts: Ledger,
	env: NodeJS.ProcessEnv,
	since: number,
	until: number,
) {
	const [window] = await readSubscriptionTokens(
		transcripts,
		env,
		[since],
		until,
	);
	return Object.values(window!).reduce((sum, amount) => sum + amount, 0);
}

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export async function estimateWeeklySubscriptionUse(
	transcripts: Ledger,
	env: NodeJS.ProcessEnv,
	reading: BudgetSnapshot,
): Promise<BudgetSnapshot["subscriptionUse"]> {
	// Only the account-wide allowance can calibrate the whole local ledger.
	const windows = (reading.windows ?? []).filter(({ name, durationMinutes }) =>
		/^weekly$/i.test(name)
			? durationMinutes === undefined || durationMinutes === 10_080
			: durationMinutes === 10_080 && /^(?:primary|secondary|7d)$/i.test(name),
	);
	const window = windows[0];
	if (
		reading.source !== "native" ||
		!Number.isFinite(reading.observedAt) ||
		windows.length !== 1 ||
		!window?.resetAt ||
		!Number.isFinite(window.resetAt) ||
		typeof window.usedPercent !== "number" ||
		!Number.isFinite(window.usedPercent) ||
		window.usedPercent <= 0 ||
		window.usedPercent > 100 ||
		window.resetAt <= reading.observedAt ||
		window.resetAt > reading.observedAt + WEEK_MS
	)
		return;
	const weekStart = reading.observedAt - WEEK_MS;
	const quotaStart = window.resetAt - WEEK_MS;
	const days = Array.from(
		{ length: 8 },
		(_, day) => weekStart + (day - 1) * DAY_MS,
	);
	const starts = [...new Set([...days, quotaStart])].sort((a, b) => a - b);
	try {
		const buckets = await readSubscriptionTokens(
			transcripts,
			env,
			starts,
			reading.observedAt,
		);
		const observedDays = new Set<number>();
		let quotaTokens = 0;
		let interactiveTokens = 0;
		let runnerTokens = 0;
		for (const [index, counts] of buckets.entries()) {
			const start = starts[index]!;
			const total = Object.values(counts).reduce(
				(sum, amount) => sum + amount,
				0,
			);
			if (total > 0)
				observedDays.add(Math.min(6, Math.floor((start - weekStart) / DAY_MS)));
			if (start < weekStart) continue;
			if (counts.unknown) return;
			interactiveTokens += counts.interactive;
			runnerTokens += counts.runner;
			if (start >= quotaStart) quotaTokens += total;
		}
		// Lack of activity in an interval could mean incomplete local history.
		if (observedDays.size !== days.length || quotaTokens <= 0) return;
		const percent = (tokens: number) =>
			Math.round((tokens / quotaTokens) * window.usedPercent! * 10) / 10;
		return {
			asOf: reading.observedAt,
			interactivePercent: percent(interactiveTokens),
			runnerPercent: percent(runnerTokens),
		};
	} catch {
		// An unavailable or unreadable local ledger leaves the policy reserve intact.
		return;
	}
}

type CountedMessage = { bucket: number; count: number; origin: Provenance };

async function readSubscriptionTokens(
	transcripts: Ledger,
	env: NodeJS.ProcessEnv,
	starts: number[],
	until: number,
) {
	const codex = transcripts === "cumulative";
	const attribute = starts.length > 1;
	const root = codex
		? join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions")
		: join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
	const files = new Bun.Glob(codex ? "*/*/*/*.jsonl" : "**/*.jsonl");
	const tokens = starts.map(() => ({
		interactive: 0,
		runner: 0,
		other: 0,
		unknown: 0,
	}));
	const messages = new Map<string, CountedMessage>();
	for await (const path of files.scan({ cwd: root, absolute: true })) {
		if ((await stat(path)).mtimeMs < starts[0]!) continue;
		let prior = 0;
		let origin: Provenance = "unknown";
		let codexMeta = false;
		let outsideSubscription = false;
		let claudeInteractive = false;
		let claudeUnattended = false;
		const legacyTokens = starts.map(() => 0);
		const sessionMessages = new Map<string, CountedMessage>();
		for await (const line of createInterface({
			input: createReadStream(path),
			crlfDelay: Infinity,
		})) {
			const metadata =
				attribute &&
				(codex
					? line.includes('"session_meta"')
					: line.includes('"entrypoint"'));
			if (
				!metadata &&
				(codex
					? !line.includes('"token_count"') &&
						!line.includes('"token_usage_record"')
					: !line.includes('"usage"'))
			)
				continue;
			let row;
			try {
				row = JSON.parse(line);
			} catch (error) {
				if (attribute) throw error;
				continue;
			}
			if (metadata) {
				if (codex && row?.type === "session_meta" && row.payload) {
					const next = codexProvenance(row.payload);
					if (origin !== "runner" && (next === "runner" || !codexMeta))
						origin = next;
					codexMeta = true;
					if (
						row.payload.model_provider &&
						row.payload.model_provider !== "openai"
					)
						outsideSubscription = true;
				} else if (!codex && row) {
					if (isRunnerDirectory(row.cwd)) origin = "runner";
					if (
						(typeof row.entrypoint === "string" &&
							row.entrypoint.startsWith("sdk")) ||
						row.isSidechain
					)
						claudeUnattended = true;
					if (
						row.type === "user" &&
						!row.isMeta &&
						!row.toolUseResult &&
						row.origin?.kind === "human"
					)
						claudeInteractive = true;
				}
			}
			const at = Date.parse(row?.timestamp ?? row?.created_at);
			if (!Number.isFinite(at) || at > until) continue;
			let bucket = starts.length - 1;
			while (bucket >= 0 && at < starts[bucket]!) bucket--;
			if (codex) {
				if (row.type === "token_usage_record" && bucket >= 0) {
					const request = row.payload;
					const count = tokenTotal(request?.usage);
					if (typeof request?.response_id === "string" && count !== undefined)
						sessionMessages.set(request.response_id, { bucket, count, origin });
					continue;
				}
				if (row.type !== "event_msg" || row.payload?.type !== "token_count")
					continue;
				const info = row.payload.info;
				const total = tokenTotal(info?.total_token_usage);
				if (total === undefined || total === prior) continue;
				// The first reading of a resumed or forked log can include older usage.
				const delta =
					prior && total > prior
						? total - prior
						: (tokenTotal(info?.last_token_usage) ?? total);
				prior = total;
				if (bucket >= 0) legacyTokens[bucket]! += delta;
			} else if (bucket >= 0 && row.type === "assistant") {
				const id = row.message?.id;
				const usage = row.message?.usage;
				const total = tokenTotal(usage);
				if (typeof id !== "string" || total === undefined) continue;
				const count =
					total +
					(usage.cache_read_input_tokens ?? 0) +
					(usage.cache_creation_input_tokens ?? 0);
				if (Number.isSafeInteger(count) && count >= total)
					keepMessage(sessionMessages, id, { bucket, count, origin });
			}
		}
		if (codex) {
			if (outsideSubscription) continue;
			const requests = starts.map(() => 0);
			for (const { bucket, count } of sessionMessages.values())
				requests[bucket]! += count;
			// A transcript can persist both forms for the same request.
			for (const [bucket, amount] of legacyTokens.entries())
				tokens[bucket]![origin] += Math.max(amount, requests[bucket]!);
		} else {
			if (origin !== "runner")
				origin = claudeUnattended
					? "other"
					: claudeInteractive
						? "interactive"
						: "unknown";
			for (const [id, message] of sessionMessages)
				keepMessage(messages, id, { ...message, origin });
		}
	}
	for (const { bucket, count, origin } of messages.values())
		tokens[bucket]![origin] += count;
	return tokens;
}

function keepMessage(
	messages: Map<string, CountedMessage>,
	id: string,
	message: CountedMessage,
) {
	const previous = messages.get(id);
	if (!previous) {
		messages.set(id, message);
		return;
	}
	messages.set(id, {
		bucket: Math.min(previous.bucket, message.bucket),
		count: Math.max(previous.count, message.count),
		origin: previous.origin === message.origin ? message.origin : "unknown",
	});
}
