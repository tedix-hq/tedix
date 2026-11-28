import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readActiveRuns, readRunnerHealth } from "./status";

test("readActiveRuns reads live task phase and start time from receipts and ignores dead or finished runs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-status-test-"));
	try {
		const liveLimitStart = Date.parse("2026-11-28T13:20:00.000Z");
		const liveTelemetryStart = Date.parse("2026-11-28T13:25:00.000Z");
		const liveRoutingStart = Date.parse("2026-11-28T13:27:00.000Z");
		writeFileSync(
			join(dir, "11111111-1111-4111-8111-111111111111-1.json"),
			JSON.stringify({
				itemId: "11111111-1111-4111-8111-111111111111",
				title: "Running with limitState",
				phase: "running",
				pid: 1001,
				limitState: { startedAt: liveLimitStart },
				routing: { at: "2026-11-28T13:19:00.000Z" },
			}),
		);
		writeFileSync(
			join(dir, "22222222-2222-4222-8222-222222222222-2.json"),
			JSON.stringify({
				itemId: "22222222-2222-4222-8222-222222222222",
				title: "Settling with telemetry",
				phase: "settling",
				pid: 1002,
				telemetry: { startedAt: "2026-11-28T13:25:00.000Z" },
			}),
		);
		writeFileSync(
			join(dir, "33333333-3333-4333-8333-333333333333-1.json"),
			JSON.stringify({
				itemId: "33333333-3333-4333-8333-333333333333",
				title: "Preparing with routing time",
				phase: "preparing",
				pid: 1003,
				routing: { at: "2026-11-28T13:27:00.000Z" },
			}),
		);
		writeFileSync(
			join(dir, "44444444-4444-4444-8444-444444444444-1.json"),
			JSON.stringify({
				itemId: "44444444-4444-4444-8444-444444444444",
				title: "Dead process",
				phase: "running",
				pid: 9999,
			}),
		);
		writeFileSync(
			join(dir, "55555555-5555-4555-8555-555555555555-1.json"),
			JSON.stringify({
				itemId: "55555555-5555-4555-8555-555555555555",
				title: "Failed task",
				phase: "failed",
				pid: 1001,
			}),
		);
		writeFileSync(
			join(dir, "health-source.json"),
			JSON.stringify({ version: 1, pid: 1001, phase: "running" }),
		);

		const livePids = new Set([1001, 1002, 1003]);
		const tasks = (
			await readActiveRuns(
				dir,
				(pid) => typeof pid === "number" && livePids.has(pid),
			)
		).sort((a, b) => a.itemId.localeCompare(b.itemId));

		assert.deepEqual(tasks, [
			{
				itemId: "11111111-1111-4111-8111-111111111111",
				title: "Running with limitState",
				phase: "running",
				startedAt: liveLimitStart,
			},
			{
				itemId: "22222222-2222-4222-8222-222222222222",
				title: "Settling with telemetry",
				phase: "settling",
				startedAt: liveTelemetryStart,
			},
			{
				itemId: "33333333-3333-4333-8333-333333333333",
				title: "Preparing with routing time",
				phase: "preparing",
				startedAt: liveRoutingStart,
			},
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readRunnerHealth reads version, activity timestamps, and rules or admission problems", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-health-test-"));
	try {
		writeFileSync(
			join(dir, "health-source.json"),
			JSON.stringify({
				version: 1,
				cliVersion: "0.38.2",
				startedAt: "2026-11-28T10:00:00.000Z",
				lastAdmissionAt: "2026-11-28T11:30:00.000Z",
				admissionPass: {
					emptyPasses: 4,
					problem: "No Work admitted for at least 3 consecutive passes",
				},
			}),
		);
		assert.deepEqual(await readRunnerHealth(dir), {
			version: "0.38.2",
			startedAt: Date.parse("2026-11-28T10:00:00.000Z"),
			lastAdmissionAt: Date.parse("2026-11-28T11:30:00.000Z"),
			problem: "No Work admitted for at least 3 consecutive passes",
		});

		writeFileSync(
			join(dir, "health-source.json"),
			JSON.stringify({
				version: 1,
				rulesProblem: "Standing rules skill is paused",
				admissionPass: { emptyPasses: 3, problem: "Admission failed" },
			}),
		);
		assert.equal(
			(await readRunnerHealth(dir)).problem,
			"Standing rules skill is paused",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
