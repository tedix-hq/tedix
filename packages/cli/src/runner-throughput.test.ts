import { expect, test } from "bun:test";
import {
	RUNNER_HOUR_MS,
	RunnerThroughputSnapshotSchema,
} from "@tedix/api-contract/schemas/runner-throughput";
import { RunnerThroughput } from "./runner-throughput";

test("rolls logged events and awake observations into UTC hours without bridging sleep or losing pending updates", () => {
	const data = new RunnerThroughput();
	const hour = RUNNER_HOUR_MS;
	data.observePower(hour - 10_000, "awake-before-boundary");
	data.observePower(hour + 10_000, "awake-before-boundary");
	// Even a short sleep between two awake samples changes the wake period.
	data.observePower(hour + 20_000, "woke-from-sleep");
	data.observePower(hour + 30_000, null);
	data.record(hour + 30_000, "deferred", "Stopping or macOS dark wake");
	data.observePower(hour + 120_000, "fully-awake");
	data.observePower(hour + 130_000, "fully-awake");
	data.record(hour + 130_000, "admitted", "local attempt", {
		title: "Verify Example",
		reviewStep: "check",
		tier: "hard",
		provider: "provider-instance",
	});
	data.record(hour + 130_000, "admitted", undefined, {
		title: "Follow-up — Example",
		reviewStep: undefined,
		tier: null,
		provider: "provider-instance",
	});
	data.record(hour + 130_000, "settled", "succeeded");
	data.record(
		hour + 130_000,
		"skipped",
		"Work requires the example.org repository",
	);
	data.record(hour + 130_000, "deferred", "Gateway rate limit until 4pm");
	const report = data.pending(hour + 130_000);
	expect(
		report.map((bucket) => RunnerThroughputSnapshotSchema.parse(bucket).hour),
	).toEqual([0, hour]);
	expect(BigInt(`0x${report[0]!.awakeMask}`)).toBe(1n << 359n);
	expect(BigInt(`0x${report[1]!.awakeMask}`)).toBe(1n | (1n << 12n));
	expect(report[1]).toMatchObject({
		events: { admitted: 2, settled: 1, skipped: 1, deferred: 1 },
		outcomes: { succeeded: 1 },
		workTypes: { check: 1, follow_up: 1 },
		skipReasons: { repository: 1 },
		deferralReasons: { gateway_limit: 1 },
		routes: { "hard/provider-instance": 1, "unknown/provider-instance": 1 },
	});
	data.record(hour + 130_000, "completed");
	data.acknowledge(report);
	expect(data.pending(hour + 130_000)).toHaveLength(1);
	expect(data.pending(hour + 130_000)[0]?.events.completed).toBe(1);
});
