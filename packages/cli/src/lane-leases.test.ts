import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { CliReadError } from "./hooks/cli-json-read";
import { childLaneWorker } from "./lane-child-worker";
import { createLeaseWatch } from "./lane-leases";
import { serveRunCalls } from "./lane-run-calls";
import type { createLaneHeartbeat } from "./lane-heartbeat";
import { RunStepsUnavailableError } from "./lane-steps";

it("sends run steps through the lease worker and keeps one receipt per run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-worker-"));
	const fixture = join(dir, "worker.ts");
	writeFileSync(
		fixture,
		`import { CliReadError } from ${JSON.stringify(join(import.meta.dirname, "hooks/cli-json-read.ts"))};
import { serveLeaseWatches } from ${JSON.stringify(join(import.meta.dirname, "lane-lease-server.ts"))};
import { RunStepsUnavailableError } from ${JSON.stringify(join(import.meta.dirname, "lane-steps.ts"))};
const seen = new Set();
serveLeaseWatches(() => ({ update() {}, stop() {} }), {
	sendSteps: async (receipt, steps, applied) => {
		seen.add(receipt);
		if (receipt.attemptId === "stale")
			throw new CliReadError("CONFLICT: STALE_ATTEMPT", "CONFLICT", 409);
		if (receipt.attemptId === "missing")
			throw new RunStepsUnavailableError("Unknown typed Work endpoint");
		return { receipt, steps: steps.length, applied, receipts: seen.size };
	},
	reportInspection: async () => {},
});
`,
	);
	const worker = childLaneWorker([], {}, () => [
		process.versions.bun ? process.execPath : "bun",
		[fixture],
	]);
	const run = {
		itemId: "work",
		attemptId: "attempt",
		session: "codex:session",
		executorKey: "runner",
	};
	const step = { seq: 0, at: 1, kind: "message", text: "hi" };
	try {
		await worker.sendSteps({ ...run, costMicros: 5 }, [step], []);
		expect(await worker.sendSteps({ ...run }, [step, step], ["m1"])).toEqual({
			receipt: run,
			steps: 2,
			applied: ["m1"],
			receipts: 1,
		});
		const stale = await worker
			.sendSteps({ ...run, attemptId: "stale" }, [step], [])
			.catch((error) => error);
		expect(stale).toBeInstanceOf(CliReadError);
		expect(stale).toMatchObject({ code: "CONFLICT", status: 409 });
		expect(String(stale)).toContain("STALE_ATTEMPT");
		await expect(
			worker.sendSteps({ ...run, attemptId: "missing" }, [step], []),
		).rejects.toBeInstanceOf(RunStepsUnavailableError);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reads a run call's answer that arrived while the dispatcher was blocked", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-worker-"));
	const fixture = join(dir, "worker.ts");
	writeFileSync(
		fixture,
		`import { serveLeaseWatches } from ${JSON.stringify(join(import.meta.dirname, "lane-lease-server.ts"))};
serveLeaseWatches(() => ({ update() {}, stop() {} }), {
	sendSteps: async (_receipt, steps) => {
		await new Promise((done) => setTimeout(done, steps.length * 100));
		return { steps: steps.length };
	},
	reportInspection: async () => {},
});
`,
	);
	const worker = childLaneWorker(
		[],
		{},
		() => [process.versions.bun ? process.execPath : "bun", [fixture]],
		{ callTimeoutMs: 400, tickMs: 50 },
	);
	const run = {
		itemId: "work",
		attemptId: "attempt",
		session: "codex:session",
		executorKey: "runner",
	};
	const step = { seq: 0, at: 1, kind: "message", text: "hi" };
	try {
		await worker.sendSteps(run, [], []);
		const answer = worker.sendSteps(run, [step], []);
		// The worker answers after 100 ms; this process cannot read it for 1 s.
		const blockedUntil = Date.now() + 1_000;
		while (Date.now() < blockedUntil);
		expect(await answer).toEqual({ steps: 1 });
		const stuck = worker
			.sendSteps(run, Array(20).fill(step), [])
			.catch((error) => error);
		expect(String(await stuck)).toContain(
			"did not answer the run call in time",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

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

it("fails inspection reports and step sends locally once a run is rejected, even after the idle window, until the lease horizon", async () => {
	const identity = {
		itemId: "work",
		attemptId: "attempt",
		session: "codex:session",
		executorKey: "runner",
	};
	let reports = 0;
	let sends = 0;
	let clock = 0;
	const runs = serveRunCalls(
		{
			sendSteps: async () => {
				sends++;
				return {};
			},
			reportInspection: async () => {
				reports++;
			},
		},
		() => clock,
	);
	const inspection = {
		kind: "inspection" as const,
		receipt: identity,
		input: { inspectionId: "i", result: {} },
	};
	const steps = {
		kind: "steps" as const,
		receipt: identity,
		steps: [],
		appliedMessageIds: [],
	};
	await runs.runCall(inspection);
	expect(reports).toBe(1);

	runs.reject(identity);
	for (const elapsedMs of [0, 11 * 60_000]) {
		clock += elapsedMs;
		await expect(runs.runCall(inspection)).rejects.toMatchObject({
			code: "INVALID_LEASE",
		});
		await expect(runs.runCall(steps)).rejects.toMatchObject({
			code: "INVALID_LEASE",
		});
	}
	expect(reports).toBe(1);
	expect(sends).toBe(0);

	await runs.runCall({
		...inspection,
		receipt: { ...identity, attemptId: "other" },
	});
	expect(reports).toBe(2);

	// The refusal is forgotten once no Attempt lease could still be live.
	clock += 24 * 60 * 60_000;
	await runs.runCall(inspection);
	expect(reports).toBe(3);
});
