import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayTiming } from "../scripts/replay-timing";

const scripts = join(import.meta.dir, "../scripts");

test("replay reports overlapping phases, a slow frame, a stale plan, and unknown historical timings", async () => {
	let now = 0;
	const turn = replayTiming(() => now);
	const body = { done: true, eval_duration: 35_000_000, message: "synthetic" };
	const response = await turn.request(async () => {
		now = 30;
		return Response.json(body);
	});
	expect(turn.result(null).modelRequestMs).toBeNull();
	now = 200;
	expect(await response.json()).toEqual(body);
	turn.controller({
		result: "reportedDone",
		totalMs: 950,
		samples: [
			["plan", 0, 150],
			["discardedPlan", 0, 150],
			["plan", 100, 100],
			["freshness", 150, 20],
			["frameWait", 180, 720],
			["completionCheck", 850, 90],
		],
	});
	now = 820;
	await turn.verify(async () => {
		now = 840;
	});
	now = 930;
	await turn.verify(async () => {
		now = 945;
	});
	const timing = turn.result(840);
	const rows = [
		{
			words: "synthetic",
			turn: 1,
			latency: 840,
			prompts: 0,
			plans: 1,
			pass: true,
			timing,
		},
		{ words: "legacy", turn: 2, latency: 20, prompts: 0, plans: 1, pass: true },
		{ scenario: "calculator", total: 2, failures: 0 },
	];
	const dir = mkdtempSync(join(tmpdir(), "replay-timing-"));
	try {
		const path = join(dir, "synthetic.jsonl");
		await Bun.write(path, rows.map((row) => JSON.stringify(row)).join("\n"));
		const report = () =>
			Bun.spawnSync([
				process.execPath,
				join(scripts, "replay-report.ts"),
				path,
			]);
		const output = report();
		expect(output.exitCode).toBe(0);
		const summary = JSON.parse(output.stdout.toString());
		expect(summary).toMatchObject({
			attempted: 2,
			passed: 2,
			plannerRequests: 2,
			p50ms: 20,
			p95ms: 840,
			turns: [
				{
					turn: 1,
					pass: true,
					timing: {
						controllerPlanningMs: 200,
						uiFrameWaitMs: 720,
						freshnessMs: 20,
						controllerCompletionCheckMs: 90,
						observedControllerMs: 940,
						modelRequestMs: 200,
						decoderMs: 35,
						replayVerificationMs: 35,
						discardedPlans: 1,
						firstCorrectEffectMs: 840,
					},
				},
				{ turn: 2, pass: true, timing: null },
			],
		});
		// A correct effect is not a substitute for the existing pass checks.
		rows[0]!.pass = false;
		await Bun.write(path, rows.map((row) => JSON.stringify(row)).join("\n"));
		expect(report().exitCode).toBe(1);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("missing and concurrent decoder receipts do not turn request time into decoder time", async () => {
	let now = 0;
	const turn = replayTiming(() => now);
	const fetchResponse = async () =>
		Response.json({ done: true, eval_duration: 20_000_000 });
	const first = await turn.request(fetchResponse);
	now = 10;
	const second = await turn.request(fetchResponse);
	now = 80;
	await first.json();
	now = 100;
	await second.json();
	expect(turn.result(null)).toEqual({
		controllerPlanningMs: null,
		uiFrameWaitMs: null,
		freshnessMs: null,
		controllerCompletionCheckMs: null,
		observedControllerMs: null,
		modelRequestMs: 100,
		decoderMs: null,
		replayVerificationMs: null,
		discardedPlans: null,
		firstCorrectEffectMs: null,
	});

	const missing = replayTiming(() => now);
	const response = await missing.request(async () =>
		Response.json({ done: true }),
	);
	now = 120;
	await response.json();
	expect(missing.result(null)).toMatchObject({
		modelRequestMs: 20,
		decoderMs: null,
	});
});
