import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateSubscriptionShare,
	estimateWeeklySubscriptionUse,
	subscriptionWindowTokens,
} from "./lane-attempt-pricing";

const DAY_MS = 86_400_000;
const now = Date.UTC(2025, 0, 10);
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "lane-attempt-pricing-"));
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

it("uses only attributed subscription tokens to estimate weekly use", async () => {
	const sessions = join(home, "sessions", "2025", "01", "10");
	await mkdir(sessions, { recursive: true });
	const records = Array.from({ length: 8 }, (_, index) => ({
		type: "token_usage_record",
		timestamp: new Date(now - (7.5 - index) * DAY_MS).toISOString(),
		payload: {
			response_id: `response-${index}`,
			usage: { input_tokens: 8, output_tokens: 2 },
		},
	}));
	for (const [name, payload, usage] of [
		[
			"interactive",
			{ source: "cli", originator: "codex_cli_rs", model_provider: "openai" },
			records,
		],
		[
			"runner",
			{ cwd: "/home/test/.tedix/dispatchers/fixture/repo" },
			records.slice(-1),
		],
		[
			"other-provider",
			{ source: "cli", originator: "codex_cli_rs", model_provider: "custom" },
			records.slice(-1),
		],
	] as const) {
		const rows = [{ type: "session_meta", payload }, ...usage];
		await Bun.write(
			join(sessions, `${name}.jsonl`),
			rows.map((row) => JSON.stringify(row)).join("\n"),
		);
	}

	const result = await estimateWeeklySubscriptionUse(
		"cumulative",
		{ CODEX_HOME: home },
		{
			source: "native",
			observedAt: now,
			windows: [{ name: "Weekly", resetAt: now + DAY_MS, usedPercent: 35 }],
		},
	);
	expect(result).toMatchObject({
		asOf: now,
		interactivePercent: 35,
		runnerPercent: 5,
	});
});

it("prices a share from cached Claude usage without counting repeated messages twice", async () => {
	const projects = join(home, "projects", "fixture");
	await mkdir(projects, { recursive: true });
	const row = JSON.stringify({
		type: "assistant",
		timestamp: new Date(now - 60_000).toISOString(),
		message: {
			id: "message",
			usage: {
				input_tokens: 36,
				output_tokens: 4,
				cache_read_input_tokens: 60,
			},
		},
	});
	await Bun.write(join(projects, "first.jsonl"), row);
	await Bun.write(join(projects, "duplicate.jsonl"), row);

	const estimate = await estimateSubscriptionShare(
		{ basis: "subscription_share", monthlyPriceUsd: 300, windowMinutes: 1440 },
		{
			source: "native",
			observedAt: now,
			windows: [{ name: "Daily", resetAt: now + DAY_MS / 2, usedPercent: 50 }],
		},
		now - 120_000,
		now,
		300_000,
		{ input: 18, output: 2 },
		(since, until) =>
			subscriptionWindowTokens(
				"messages",
				{ CLAUDE_CONFIG_DIR: home },
				since,
				until,
			),
	);
	expect(estimate).toBeCloseTo(1);
});
