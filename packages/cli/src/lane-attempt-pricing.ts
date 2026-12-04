import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { z } from "zod";
import { RunnerSubscriptionUsageSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import type { BudgetSnapshot } from "./lane-routing";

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

function pricingWindows(price: SubscriptionPricing, reading: BudgetSnapshot) {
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
	// The thread host reports the account-wide allowance alongside model-specific windows.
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
	priorReading?: BudgetSnapshot,
): Promise<number | undefined> {
	const recent = (
		snapshot: BudgetSnapshot | undefined,
	): snapshot is BudgetSnapshot =>
		snapshot?.source === "native" &&
		Math.abs(finishedAt - snapshot.observedAt) <= maxAgeMs;
	const hasFinalReading = recent(reading) && reading.observedAt >= startedAt;
	const snapshot = hasFinalReading ? reading : priorReading;
	if (
		!recent(snapshot) ||
		(!hasFinalReading && snapshot.observedAt > startedAt) ||
		!attemptUsage
	)
		return undefined;
	const attemptTokens = attemptUsage.input + attemptUsage.output;
	if (!Number.isSafeInteger(attemptTokens) || attemptTokens <= 0) return;
	const windows = pricingWindows(price, snapshot);
	const window = windows[0];
	if (windows.length !== 1 || !window?.resetAt || !window.usedPercent) return;
	const windowStart = window.resetAt - price.windowMinutes * 60_000;
	if (
		startedAt < windowStart ||
		snapshot.observedAt < windowStart ||
		finishedAt >= window.resetAt
	)
		return;
	try {
		// Pair a pre-run quota snapshot with usage through the same instant.
		const windowTokens = await windowTokensSince(
			windowStart,
			hasFinalReading ? finishedAt : snapshot.observedAt,
		);
		if (windowTokens < attemptTokens) return;
		const usedWindowUsd =
			(window.usedPercent / 100) *
			price.monthlyPriceUsd *
			(price.windowMinutes / (30 * 24 * 60));
		const usd = (attemptTokens / windowTokens) * usedWindowUsd;
		if (Number.isSafeInteger(Math.round(usd * 1_000_000)) && usd > 0)
			return usd;
	} catch {
		// Inaccessible local history leaves the estimate unknown.
	}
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

export async function subscriptionWindowTokens(
	transcripts: "cumulative" | "messages",
	env: NodeJS.ProcessEnv,
	since: number,
	until: number,
) {
	const codex = transcripts === "cumulative";
	const root = codex
		? join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions")
		: join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
	const files = new Bun.Glob(codex ? "*/*/*/*.jsonl" : "**/*.jsonl");
	let tokens = 0;
	const claudeMessages = new Map<string, number>();
	for await (const path of files.scan({ cwd: root, absolute: true })) {
		if ((await stat(path)).mtimeMs < since) continue;
		let prior = 0;
		let legacyTokens = 0;
		const codexRequests = new Map<string, number>();
		for await (const line of createInterface({
			input: createReadStream(path),
			crlfDelay: Infinity,
		})) {
			if (
				codex
					? !line.includes('"token_count"') &&
						!line.includes('"token_usage_record"')
					: !line.includes('"usage"')
			)
				continue;
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				continue;
			}
			const at = Date.parse(row?.timestamp ?? row?.created_at);
			if (!Number.isFinite(at) || at > until) continue;
			if (codex) {
				if (row.type === "token_usage_record" && at >= since) {
					const request = row.payload;
					const total = tokenTotal(request?.usage);
					if (typeof request?.response_id === "string" && total !== undefined)
						codexRequests.set(request.response_id, total);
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
				if (at >= since) legacyTokens += delta;
			} else if (at >= since && row.type === "assistant") {
				const id = row.message?.id;
				const usage = row.message?.usage;
				const total = tokenTotal(usage);
				if (typeof id !== "string" || total === undefined) continue;
				const includingCache =
					total +
					(usage.cache_read_input_tokens ?? 0) +
					(usage.cache_creation_input_tokens ?? 0);
				if (Number.isSafeInteger(includingCache) && includingCache >= total)
					claudeMessages.set(
						id,
						Math.max(claudeMessages.get(id) ?? 0, includingCache),
					);
			}
		}
		// Codex can persist both forms for the same request.
		tokens += Math.max(
			legacyTokens,
			[...codexRequests.values()].reduce((sum, amount) => sum + amount, 0),
		);
	}
	for (const total of claudeMessages.values()) tokens += total;
	return tokens;
}
