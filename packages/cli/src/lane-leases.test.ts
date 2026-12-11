import { expect, it } from "vite-plus/test";
import { createLeaseWatch } from "./lane-leases";
import type { createLaneHeartbeat } from "./lane-heartbeat";

it("includes the latest runner sample on the next fenced renewal", async () => {
	const now = Date.parse("2026-10-01T00:02:00.000Z");
	const expiresAt = new Date(now + 300_000).toISOString();
	const identity = {
		itemId: "work",
		attemptId: "attempt",
		session: "codex:session",
		executorKey: "runner",
	};
	const sample = {
		modelId: "test-model",
		usage: { input: 120, output: 45, cached: 30, reasoning: 15 },
		wallTimeMs: 120_000,
	};
	const renewed =
		Promise.withResolvers<
			Parameters<ReturnType<typeof createLaneHeartbeat>>[0]
		>();
	const due = Promise.withResolvers<void>();
	const watch = createLeaseWatch(
		async (receipt) => {
			renewed.resolve(receipt);
			return { expiresAt };
		},
		async () => undefined,
		() => false,
		{ now: () => now, wait: () => due.promise },
	)({ receipt: { ...identity }, expiry: Date.parse(expiresAt) }, () => {});
	try {
		watch.update({ spawned: true });
		watch.update({ runnerSample: sample });
		due.resolve();
		expect(await renewed.promise).toEqual({
			...identity,
			runnerSample: sample,
		});
	} finally {
		watch.stop();
	}
});
