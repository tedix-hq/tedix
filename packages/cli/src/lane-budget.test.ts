import { resolveAttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cachedExecutorBudgets,
	readExecutorBudgets,
	recordExecutorUsageSignal,
} from "./lane-budget";
import {
	estimateSubscriptionShare,
	estimateWeeklySubscriptionUse,
	measureSubscriptionUsage,
	subscriptionWindowTokens,
} from "./lane-attempt-pricing";
import { codexQuota } from "./native-plan-limits";
import * as laneSubprocess from "./lane-command";
import {
	defaultRoutingPolicy,
	readRoutingPolicy,
	routeLocalWork,
	weeklyPace,
} from "./lane-routing";
import { testRoutingPolicy } from "./lane-routing.fixture";
import { readToolLoad, recordToolPick } from "./lane-tool-load";
const dirs: string[] = [];
it("measures a fresh, matching quota window and rejects a reset", () => {
	const at = Date.parse("2026-11-30T00:01:00Z");
	const resetAt = at + 2 * 60 * 60_000;
	const before = {
		source: "native" as const,
		observedAt: at - 1_000,
		windows: [{ name: "primary", usedPercent: 12, resetAt }],
	};
	const after = {
		...before,
		observedAt: at + 60_000,
		windows: [{ name: "primary", usedPercent: 15, resetAt }],
	};
	const pricing = {
		basis: "subscription_share" as const,
		monthlyPriceUsd: 100,
		windowMinutes: 300,
		window: "primary",
	};
	expect(
		measureSubscriptionUsage(pricing, before, after, at, at + 60_000, 300_000),
	).toMatchObject({ before: 12, after: 15, resetAt });
	expect(
		measureSubscriptionUsage(
			pricing,
			before,
			{
				...after,
				windows: [{ name: "primary", usedPercent: 15, resetAt: resetAt + 1 }],
			},
			at,
			at + 60_000,
			300_000,
		),
	).toBeUndefined();
	const dualBefore = {
		source: "native" as const,
		observedAt: at - 1_000,
		windows: [
			{ name: "5h", usedPercent: 10, resetAt },
			{ name: "weekly", usedPercent: 31, resetAt: resetAt + 86_400_000 },
		],
	};
	const dualAfter = {
		source: "native" as const,
		observedAt: at + 60_000,
		windows: [
			{ name: "5h", usedPercent: 12, resetAt },
			{ name: "weekly", usedPercent: 32, resetAt: resetAt + 86_400_000 },
		],
	};
	expect(
		measureSubscriptionUsage(
			{
				basis: "subscription_share",
				monthlyPriceUsd: 200,
				windowMinutes: 10_080,
			},
			dualBefore,
			dualAfter,
			at,
			at + 60_000,
			300_000,
		),
	).toMatchObject({
		window: "weekly",
		before: 31,
		after: 32,
	});
});
it("prices Codex usage from window tokens without a quota change", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-subscription-test-"));
	dirs.push(dir);
	const sessions = join(dir, "sessions", "2026", "11", "30");
	mkdirSync(sessions, { recursive: true });

	const startedAt = Date.parse("2026-11-30T04:30:00Z");
	const finishedAt = startedAt + 60_000;
	const resetAt = Date.parse("2026-11-30T05:00:00Z");
	const record = (at: string, input: number, output: number) =>
		JSON.stringify({
			timestamp: at,
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					total_token_usage: { input_tokens: input, output_tokens: output },
				},
			},
		});
	writeFileSync(
		join(sessions, "older.jsonl"),
		[
			record("2026-11-29T23:59:00Z", 100, 40),
			record("2026-11-30T00:01:00Z", 160, 50),
			record("2026-11-30T00:02:00Z", 160, 50),
		].join("\n"),
	);
	const request = JSON.stringify({
		timestamp: "2026-11-30T04:30:30Z",
		type: "token_usage_record",
		payload: {
			response_id: "request-1",
			usage: { input_tokens: 25, output_tokens: 5 },
		},
	});
	writeFileSync(
		join(sessions, "attempt.jsonl"),
		[request, request, record("2026-11-30T04:30:30Z", 5, 1)].join("\n"),
	);
	const pricing = {
		basis: "subscription_share" as const,
		monthlyPriceUsd: 144,
		windowMinutes: 300,
	};
	const reading = {
		source: "native" as const,
		observedAt: finishedAt,
		windows: [{ name: "primary", usedPercent: 20, resetAt }],
	};
	const estimate = (started: number, usage = { input: 25, output: 5 }) =>
		estimateSubscriptionShare(
			pricing,
			reading,
			started,
			finishedAt,
			300_000,
			usage,
			(since, until) =>
				subscriptionWindowTokens(
					"cumulative",
					{ CODEX_HOME: dir },
					since,
					until,
				),
		);
	expect(await estimate(startedAt)).toBeCloseTo(0.06);
	expect(await estimate(startedAt, { input: 100, output: 1 })).toBeUndefined();
	expect(await estimate(Date.parse("2026-11-29T23:59:00Z"))).toBeUndefined();
});

it("prices thread host tokens against the account-wide weekly allowance", async () => {
	const startedAt = Date.parse("2026-12-03T22:00:00Z");
	const finishedAt = startedAt + 60_000;
	const resetAt = Date.parse("2026-12-07T04:00:00Z");
	const windowMinutes = 10_080;
	const pricing = {
		basis: "subscription_share" as const,
		monthlyPriceUsd: 200,
		windowMinutes,
	};
	const reading = {
		source: "native" as const,
		observedAt: finishedAt,
		windows: [
			{
				name: "Weekly · Fable",
				usedPercent: 7,
				resetAt,
				durationMinutes: windowMinutes,
			},
			{
				name: "Weekly",
				usedPercent: 58,
				resetAt,
				durationMinutes: windowMinutes,
			},
		],
	};
	const usage = { input: 276_770, output: 1_541 };
	const dir = mkdtempSync(join(tmpdir(), "lane-subscription-test-"));
	dirs.push(dir);
	const project = join(dir, "projects", "test");
	mkdirSync(project, { recursive: true });
	writeFileSync(
		join(project, "claude.jsonl"),
		JSON.stringify({
			type: "assistant",
			timestamp: new Date(finishedAt).toISOString(),
			message: {
				id: "message",
				usage: {
					input_tokens: 2 * usage.input,
					output_tokens: 2 * usage.output,
				},
			},
		}),
	);
	const terms = resolveAttemptPricing(
		{ attemptPricing: { "claude-code": pricing } },
		"thread-host",
		"claudeAgent",
		"claude-sonnet-5-5",
	);
	expect(terms).toEqual(pricing);
	if (terms?.basis !== "subscription_share")
		throw new Error("Missing Claude plan");
	const estimate = (policy: typeof pricing & { window?: string }) =>
		estimateSubscriptionShare(
			policy,
			reading,
			startedAt,
			finishedAt,
			300_000,
			usage,
			(since, until) =>
				subscriptionWindowTokens(
					"messages",
					{ CLAUDE_CONFIG_DIR: dir },
					since,
					until,
				),
		);

	expect(await estimate(terms)).toBeCloseTo((0.58 * 200 * (7 / 30)) / 2, 8);
	expect(await estimate({ ...terms, window: "Weekly · Fable" })).toBeCloseTo(
		(0.07 * 200 * (7 / 30)) / 2,
		8,
	);
});

it("prices hosted Claude from the launch token rate when final pricing is unavailable", async () => {
	const minute = 60_000;
	const windowMinutes = 10_080;
	const startedAt = Date.parse("2026-12-04T10:17:30Z");
	const finishedAt = startedAt + 6 * minute;
	const resetAt = startedAt + 60 * minute;
	const launchReading = {
		source: "native" as const,
		observedAt: startedAt - 2 * minute,
		windows: [
			{
				name: "Weekly",
				usedPercent: 60,
				resetAt,
				durationMinutes: windowMinutes,
			},
		],
	};
	const finalReading = { ...launchReading, observedAt: finishedAt };
	const history = mock(async (_since: number, until: number): Promise<number> =>
		until === launchReading.observedAt ? 1_000 : 2_000,
	);
	const estimate = (
		reading: typeof launchReading | undefined,
		before = launchReading,
		finish = finishedAt,
	) =>
		estimateSubscriptionShare(
			{ basis: "subscription_share", monthlyPriceUsd: 200, windowMinutes },
			reading,
			startedAt,
			finish,
			5 * minute,
			{ input: 240, output: 10 },
			history,
			before,
		);

	expect(
		await estimate(undefined, launchReading, startedAt + minute),
	).toBeCloseTo(7);
	expect(await estimate(undefined)).toBeCloseTo(7);
	expect(await estimate(launchReading)).toBeCloseTo(7);
	history.mockImplementationOnce(async () => 200);
	expect(await estimate(undefined)).toBeCloseTo(35);
	expect(
		await estimate(undefined, launchReading, resetAt + minute),
	).toBeCloseTo(7);
	expect(history).toHaveBeenLastCalledWith(
		resetAt - windowMinutes * minute,
		launchReading.observedAt,
	);
	expect(await estimate(finalReading)).toBeCloseTo(3.5);
	history.mockImplementationOnce(async () => 10);
	expect(await estimate(finalReading)).toBeCloseTo(7);
	expect(
		await estimate(undefined, {
			...launchReading,
			observedAt: startedAt - 6 * minute,
		}),
	).toBeUndefined();
	expect(
		await estimate(undefined, {
			...launchReading,
			windows: [
				{ ...launchReading.windows[0]!, resetAt: launchReading.observedAt },
			],
		}),
	).toBeUndefined();
});

it("counts streamed Claude messages once across project logs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-subscription-test-"));
	dirs.push(dir);
	const project = join(dir, "projects", "test");
	mkdirSync(project, { recursive: true });
	const startedAt = Date.parse("2026-11-30T04:30:00Z");
	const finishedAt = startedAt + 60_000;
	const message = (id: string, at: number, output: number) =>
		JSON.stringify({
			type: "assistant",
			timestamp: new Date(at).toISOString(),
			message: {
				id,
				usage: {
					input_tokens: 5,
					cache_read_input_tokens: 10,
					cache_creation_input_tokens: 5,
					output_tokens: output,
				},
			},
		});
	const earlier = message("earlier", startedAt - 1000, 60);
	writeFileSync(join(project, "earlier.jsonl"), earlier);
	writeFileSync(
		join(project, "attempt.jsonl"),
		[
			earlier,
			message("current", startedAt, 2),
			message("current", startedAt + 10, 0),
		].join("\n"),
	);
	const usd = await estimateSubscriptionShare(
		{ basis: "subscription_share", monthlyPriceUsd: 144, windowMinutes: 300 },
		{
			source: "native",
			observedAt: finishedAt,
			windows: [
				{
					name: "5-hour",
					usedPercent: 20,
					resetAt: Date.parse("2026-11-30T05:00:00Z"),
				},
			],
		},
		startedAt,
		finishedAt,
		300_000,
		{ input: 20, output: 2 },
		(since, until) =>
			subscriptionWindowTokens(
				"messages",
				{ CLAUDE_CONFIG_DIR: dir },
				since,
				until,
			),
	);
	expect(usd).toBeCloseTo(0.2 * (22 / 102), 8);
});

it("keeps a seven-day interactive reserve only when runner provenance and coverage are known", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-subscription-use-"));
	dirs.push(dir);
	const sessions = join(dir, "sessions", "2026", "12", "04");
	mkdirSync(sessions, { recursive: true });
	const now = Date.parse("2026-12-04T18:00:00Z");
	const day = 86_400_000;
	const reading = {
		source: "native" as const,
		observedAt: now,
		windows: [{ name: "Weekly", usedPercent: 40, resetAt: now + 3 * day }],
	};
	const writeSession = (
		name: string,
		at: number,
		count: number,
		meta: Record<string, string>,
	) =>
		writeFileSync(
			join(sessions, name + ".jsonl"),
			[
				{ type: "session_meta", payload: meta },
				{
					type: "token_usage_record",
					timestamp: new Date(at).toISOString(),
					payload: {
						response_id: name,
						usage: { input_tokens: count - 1, output_tokens: 1 },
					},
				},
			]
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
	const desktop = { source: "vscode", thread_source: "user" };
	const launch = { ...desktop, originator: "tedix-lane-dispatcher" };
	const estimate = () =>
		estimateWeeklySubscriptionUse("cumulative", { CODEX_HOME: dir }, reading);
	writeSession("runner", now - 1_000, 28, launch);
	writeSession("interactive", now - day - 500, 10, desktop);
	writeSession("previous-window", now - 5 * day - 500, 2, desktop);
	writeSession("preceding-week", now - 7 * day - 1_000, 100, desktop);
	expect(await estimate()).toBeUndefined();

	const unattended = { source: "exec", originator: "codex_exec" };
	for (const offset of [3, 4, 5, 7])
		writeSession(
			"day-" + offset,
			now - (offset - 1) * day - 1_000,
			1,
			unattended,
		);
	const subscriptionUse = await estimate();
	expect(subscriptionUse).toEqual({
		asOf: now,
		interactivePercent: 12,
		runnerPercent: 28,
	});
	const policy = { paceReservePercent: { codex: 40 } };
	expect(
		weeklyPace(policy, "codex", { ...reading, subscriptionUse }, now),
	).toMatchObject({ reservePercent: 12, subscriptionUse });
	expect(
		weeklyPace(
			policy,
			"codex",
			{ ...reading, subscriptionUse },
			now + 46 * 60_000,
		),
	).toMatchObject({ reservePercent: 40 });
	expect(
		weeklyPace(
			{ paceReservePercent: { codex: 0 } },
			"codex",
			{ ...reading, subscriptionUse },
			now,
		),
	).toBeUndefined();

	writeSession("ambiguous", now - 1_000, 5, { source: "vscode" });
	expect(await estimate()).toBeUndefined();
	expect(weeklyPace(policy, "codex", reading, now)).toMatchObject({
		reservePercent: 40,
	});
});

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
it("reads native usage and explicit plan caps, omitting secrets and keeping absent allowances unknown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-budget-test-"));
	dirs.push(dir);
	const sessions = join(dir, "sessions", "2026", "10", "21");
	mkdirSync(sessions, { recursive: true });
	const at = new Date().toISOString();
	writeFileSync(
		join(sessions, "rollout.jsonl"),
		JSON.stringify({
			timestamp: at,
			payload: { rate_limits: { primary: { used_percent: 96 } } },
			token: "never-project-this",
		}) + "\n",
	);
	const cap = join(dir, "plan.json");
	writeFileSync(
		cap,
		JSON.stringify(
			{ session_limit: 10, sessions_used: 9, token: "never-project-this" },
			null,
			2,
		),
	);
	const policy = structuredClone(defaultRoutingPolicy);
	policy.budgetFiles = { devin: [cap] };
	const command = spyOn(laneSubprocess, "laneCommand");
	try {
		const budgets = await readExecutorBudgets(policy, {
			PATH: "/missing",
			TEDIX_CONFIG_DIR: join(dir, "config"),
			CODEX_HOME: dir,
			CLAUDE_CONFIG_DIR: join(dir, "absent"),
		});
		expect(budgets.codex?.remainingPercent).toBe(4);
		expect(budgets.devin?.remainingPercent).toBe(10);
		expect(budgets["claude-code"]?.source).toBe("unknown");
		expect(budgets.opencode?.remainingPercent).toBeUndefined();
		expect(JSON.stringify(budgets)).not.toContain("never-project-this");
		const options = command.mock.calls[0]?.[2];
		expect(options?.killSignal).toBe("SIGKILL");
		expect(options?.timeout).toBeGreaterThan(0);
	} finally {
		command.mockRestore();
	}
});

it("retains separately reported credits and counts handoffs once across midnight and restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-resources-"));
	dirs.push(dir);
	const now = Date.parse("2026-11-30T00:01:00Z");
	recordToolPick(dir, "work-a", 1, "codex", now - 120_000);
	recordToolPick(dir, "work-a", 2, "codex", now - 60_000);
	recordToolPick(dir, "work-b", 1, "opencode", now - 30_000);
	recordToolPick(dir, "expired", 1, "codex", now - 86_400_001);
	writeFileSync(
		join(dir, "receipt.json"),
		JSON.stringify({
			itemId: "work-a",
			version: 1,
			session: "codex:session",
			routing: { at: new Date(now - 90_000).toISOString() },
		}),
	);
	expect(readToolLoad(dir, now, true).codex.picks).toBe(1);
	expect(readToolLoad(dir, now, true).opencode.picks).toBe(1);
	const credits = join(dir, "credits.jsonl");
	writeFileSync(
		credits,
		[
			JSON.stringify({
				timestamp: new Date(now - 1000).toISOString(),
				credits: { balance: 9000, total: 10000 },
			}),
			JSON.stringify({
				timestamp: new Date(now).toISOString(),
				remainingPercent: 90,
			}),
		].join("\n"),
	);
	const policy = structuredClone(testRoutingPolicy);
	policy.budgetFiles = { opencode: [credits] };
	const budgets = await readExecutorBudgets(policy, {
		PATH: "/missing",
		TEDIX_CONFIG_DIR: dir,
		CODEX_HOME: dir,
		CLAUDE_CONFIG_DIR: dir,
	});
	expect(budgets.opencode).toMatchObject({
		remainingPercent: 90,
		credits: { balance: 9000, total: 10000, observedAt: now - 1000 },
	});
});
it("keeps the freshest run signal and says plainly what a tool does not expose", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-usage-test-"));
	dirs.push(dir);
	const env = {
		PATH: "/missing",
		TEDIX_CONFIG_DIR: join(dir, "config"),
		CODEX_HOME: join(dir, "codex"),
		CLAUDE_CONFIG_DIR: join(dir, "claude"),
	};
	const policy = structuredClone(defaultRoutingPolicy);
	const command = spyOn(laneSubprocess, "laneCommand");
	try {
		recordExecutorUsageSignal(
			"claude-code",
			{
				status: "allowed",
				unifiedWindows: {
					seven_day: { utilization: 0.96, resetsAt: 4_000_000_000 },
				},
			},
			env,
		);
		recordExecutorUsageSignal("devin", { unrelated: true }, env);
		const budgets = await readExecutorBudgets(policy, env);
		expect(budgets["claude-code"]?.windows?.[0]?.usedPercent).toBeCloseTo(96);
		expect(budgets["claude-code"]?.note).toBeUndefined();
		expect(budgets.devin?.note).toContain("no scriptable account read");
		expect(budgets.opencode?.note).toContain("plan usage is unavailable");
		expect(budgets.codex?.note).toContain("session records");
	} finally {
		command.mockRestore();
	}
});

it("uses an optional launcher-adjacent OpenCode default, with explicit policy taking precedence", () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-config-test-"));
	dirs.push(dir);
	writeFileSync(
		join(dir, "opencode-routing.json"),
		JSON.stringify({ defaultModel: "fictional/model" }),
	);
	const env = { TEDIX_LANE_LOG: join(dir, "lane.log") };
	expect(readRoutingPolicy(undefined, env).opencodeModel).toBe(
		"fictional/model",
	);
	const path = join(dir, "routing.json");
	writeFileSync(path, JSON.stringify(defaultRoutingPolicy));
	expect(readRoutingPolicy(path, env).opencodeModel).toBeUndefined();
});

it("does not select an automatic executor without an operator policy, while retaining named assignments", () => {
	const policy = readRoutingPolicy(undefined, {});
	const available = {
		codex: { available: true },
		"claude-code": { available: true },
		cursor: { available: true },
		antigravity: { available: true },
		opencode: { available: true },
		devin: { available: true },
		tedi: { available: false },
	};
	expect(policy.rules.flatMap((rule) => rule.routes)).toEqual([]);
	expect(() =>
		routeLocalWork({ executor: "any-local" }, policy, available, {}),
	).toThrow("--routing-config");
	for (const executor of [
		"codex",
		"claude-code",
		"devin",
		"antigravity",
	] as const) {
		expect(routeLocalWork({ executor }, policy, available, {})).toMatchObject({
			executor,
			model:
				executor === "devin"
					? "swe-2-1-high"
					: executor === "antigravity"
						? "gemini-4-carbon-medium"
						: undefined,
		});
	}
});

it("uses explicit choices without merging managed preferences and fails closed on missing or invalid files", () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-policy-test-"));
	dirs.push(dir);
	const path = join(dir, "routing.json");
	const configured = structuredClone(testRoutingPolicy);
	configured.rules = [
		{
			name: "only-configured",
			tags: [],
			sizes: [],
			risks: [],
			routes: [{ executor: "devin", model: "fictional-choice" }],
		},
	];
	writeFileSync(path, JSON.stringify(configured));
	const policy = readRoutingPolicy(path, {});
	expect(policy).toEqual(configured);
	expect(
		routeLocalWork(
			{ executor: "any-local" },
			policy,
			{
				codex: { available: true },
				"claude-code": { available: true },
				cursor: { available: true },
				antigravity: { available: true },
				opencode: { available: true },
				devin: { available: true },
				tedi: { available: false },
			},
			{},
		).executor,
	).toBe("devin");
	writeFileSync(path, JSON.stringify({ ...configured, version: 2 }));
	expect(() => readRoutingPolicy(path, {})).toThrow();
	expect(() => readRoutingPolicy(join(dir, "missing.json"), {})).toThrow();
});

it("shares budget probes until the cache expires and retries rejected reads", async () => {
	let now = 0;
	let calls = 0;
	let failed = false;
	const read = cachedExecutorBudgets(
		async () => {
			calls++;
			if (failed) throw new Error("unavailable");
			return {};
		},
		() => now,
	);
	await Promise.all([read(defaultRoutingPolicy), read(defaultRoutingPolicy)]);
	expect(calls).toBe(1);
	now = 60_000;
	failed = true;
	await expect(read(defaultRoutingPolicy)).rejects.toThrow("unavailable");
	failed = false;
	await read(defaultRoutingPolicy);
	expect(calls).toBe(3);
});

it("prefers an eligible thread host account and falls back when its sample is stale", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-codex-usage-test-"));
	dirs.push(dir);
	const now = Date.now();
	const reset = Math.floor(now / 1000) + 3600;
	const local = codexQuota({
		rateLimitsByLimitId: {
			codex: {
				planType: "pro",
				primary: { usedPercent: 17, resetsAt: reset, windowDurationMins: 300 },
			},
		},
	})!;
	expect(local).toMatchObject({
		readingSource: "app-server",
		plan: "pro",
		windows: [
			{
				name: "5-hour",
				usedPercent: 17,
				resetAt: reset * 1000,
				durationMinutes: 300,
			},
		],
	});
	let observedAt = now;
	let refreshSucceeds = true;
	const probe = async () => ({
		environmentId: "test",
		capabilities: [],
		providers: [
			{
				id: "custom-codex-profile",
				driver: "codex",
				available: true,
				headroom: () => undefined,
				quota: () => ({ ...local, observedAt, readingSource: "fixture-host" }),
				refreshQuota: async () =>
					refreshSucceeds
						? { ...local, observedAt: now, readingSource: "fixture-host" }
						: undefined,
			},
		],
	});
	const read = () =>
		readExecutorBudgets(
			defaultRoutingPolicy,
			{ PATH: "/missing", CODEX_HOME: dir, TEDIX_CONFIG_DIR: dir },
			["codex"],
			probe,
		);
	expect((await read()).codex).toMatchObject({
		readingSource: "fixture-host",
		observedAt: now,
	});
	observedAt -= 301_000;
	expect((await read()).codex).toMatchObject({
		readingSource: "fixture-host",
		observedAt: now,
	});
	refreshSucceeds = false;
	expect((await read()).codex?.readingSource).toBeUndefined();
});

it("reports Claude session and weekly usage from a project transcript", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-claude-usage-test-"));
	dirs.push(dir);
	const project = join(dir, "projects", "test");
	mkdirSync(project, { recursive: true });
	const reset = Math.floor(Date.now() / 1000) + 3600;
	writeFileSync(
		join(project, "session.jsonl"),
		JSON.stringify({
			type: "rate_limit_event",
			timestamp: new Date().toISOString(),
			rate_limit_info: {
				unifiedWindows: {
					five_hour: { utilization: 0.125, resetsAt: reset },
					seven_day: { utilization: 0.4875, resetsAt: reset },
				},
			},
		}),
	);
	const budgets = await readExecutorBudgets(
		defaultRoutingPolicy,
		{ PATH: "/missing", CLAUDE_CONFIG_DIR: dir, TEDIX_CONFIG_DIR: dir },
		["claude-code"],
	);
	expect(budgets["claude-code"]).toMatchObject({
		source: "native",
		readingSource: "transcript",
		windows: [
			{ name: "5-hour", usedPercent: 12.5, resetAt: reset * 1000 },
			{ name: "Weekly", usedPercent: 48.75, resetAt: reset * 1000 },
		],
	});
	const hosted = await readExecutorBudgets(
		defaultRoutingPolicy,
		{ PATH: "/missing", CLAUDE_CONFIG_DIR: dir, TEDIX_CONFIG_DIR: dir },
		["claude-code"],
		async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [
				{
					id: "claude",
					driver: "claudeAgent",
					available: true,
					headroom: () => undefined,
					quota: () => ({
						source: "native",
						readingSource: "fixture-host",
						observedAt: Date.now(),
						windows: [{ name: "Weekly", usedPercent: 40 }],
					}),
				},
			],
		}),
	);
	expect(hosted["claude-code"]).toMatchObject({
		readingSource: "fixture-host",
		windows: [{ name: "Weekly", usedPercent: 40 }],
		nativePlanUsage: {
			source: "transcript",
			windows: [
				expect.objectContaining({ name: "5-hour", usedPercent: 12.5 }),
				expect.objectContaining({ name: "Weekly" }),
			],
		},
	});
});
