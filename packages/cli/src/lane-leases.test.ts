import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vite-plus/test";
import { CliReadError } from "./hooks/cli-json-read";
import { childLaneWorker } from "./lane-child-worker";
import { createLeaseWatch } from "./lane-leases";
import { serveRunCalls } from "./lane-run-calls";
import type { createLaneHeartbeat } from "./lane-heartbeat";
import { RunStepsUnavailableError } from "./lane-steps";

const identity = {
	itemId: "work",
	attemptId: "attempt",
	session: "codex:session",
	executorKey: "runner",
};

it("keeps leases after a runner group is killed until the stalled replacement renews each Attempt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-handoff-"));
	const fixture = join(dir, "runner.ts");
	writeFileSync(
		fixture,
		`import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const [dir, runner, mode] = process.argv.slice(2);
const log = (event) => appendFileSync(join(dir, runner + ".log"), event + "\\n");
const heartbeatPath = join(dir, "run-heartbeat.state");
if (mode === "worker") {
	writeFileSync(join(dir, runner + ".pid"), String(process.pid));
	const { serveLeaseWatches } = await import(${JSON.stringify(join(import.meta.dirname, "lane-lease-server.ts"))});
	const { createLeaseWatch } = await import(${JSON.stringify(join(import.meta.dirname, "lane-leases.ts"))});
	const watch = createLeaseWatch(async ({ attemptId }) => {
		log("renewed " + attemptId);
		return { expiresAt: new Date(Date.now() + 300_000).toISOString() };
	}, async () => undefined, () => false, { wait: () => sleep(20) });
	serveLeaseWatches((state, notify) => {
		const active = watch(state, notify);
		return { ...active, stop() {
			active.stop();
			log("stopped " + state.receipt.attemptId);
		} };
	}, undefined, 20);
} else {
	const { childLaneWorker } = await import(${JSON.stringify(join(import.meta.dirname, "lane-child-worker.ts"))});
	const worker = childLaneWorker([], process.env, () =>
		[process.execPath, [process.argv[1], dir, runner, "worker"]]);
	const take = (attemptId) => worker.watch({
		receipt: { ...${JSON.stringify(identity)}, attemptId },
		expiry: Date.now() + 300_000,
		heartbeatPath,
	}, () => {});
	for (const attempt of ["one", "two"]) {
		if (runner === "replacement")
			while (!existsSync(join(dir, attempt))) await sleep(20);
		take(attempt);
	}
	await new Promise(() => {});
}
`,
	);
	const start = (runner: string) => {
		const child = spawn(
			process.versions.bun ? process.execPath : "bun",
			[fixture, dir, runner],
			{ detached: true, stdio: ["ignore", "ignore", "inherit"] },
		);
		return { child, exited: once(child, "exit") };
	};
	const events = (runner: string) => {
		const path = join(dir, runner + ".log");
		return existsSync(path)
			? readFileSync(path, "utf8").trim().split("\n")
			: [];
	};
	const renewals = (runner: string, attempt: string) =>
		events(runner).filter((line) => line === `renewed ${attempt}`).length;
	// Bun 1.4 has no expect.poll. Share the test budget across all events,
	// leaving time for finally to stop the detached workers.
	const deadline = performance.now() + 4_000;
	const waitForOldEvent = async (event: string, previous = 0) => {
		const count = () => events("old").filter((line) => line === event).length;
		while (count() <= previous && performance.now() < deadline) await sleep(20);
		expect(count(), event).toBeGreaterThan(previous);
	};
	const old = start("old");
	const replacement = start("replacement");
	try {
		await waitForOldEvent("renewed two");
		process.kill(-old.child.pid!, "SIGKILL");
		await old.exited;
		// Startup has not reached either watch. Both leases must outlive the
		// old runner and its process group, even after it can no longer read IPC.
		const before = ["one", "two"].map((id) => renewals("old", id));
		await waitForOldEvent("renewed one", before[0]!);
		await waitForOldEvent("renewed two", before[1]!);
		expect(events("replacement")).toEqual([]);

		writeFileSync(join(dir, "one"), "");
		await waitForOldEvent("stopped one");
		expect(renewals("replacement", "one")).toBeGreaterThan(0);
		const remaining = renewals("old", "two");
		await waitForOldEvent("renewed two", remaining);

		writeFileSync(join(dir, "two"), "");
		await waitForOldEvent("stopped two");
		expect(renewals("replacement", "two")).toBeGreaterThan(0);
	} finally {
		for (const { child, exited } of [old, replacement]) {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exited;
		}
		for (const runner of ["old", "replacement"]) {
			const path = join(dir, runner + ".pid");
			try {
				if (existsSync(path))
					process.kill(Number(readFileSync(path, "utf8")), "SIGKILL");
			} catch {
				// The worker already exited after handing off its last lease.
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reuses the run receipt and delivers worker replies across a dispatcher stall", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-worker-"));
	const fixture = join(dir, "worker.ts");
	writeFileSync(
		fixture,
		`import { CliReadError } from ${JSON.stringify(join(import.meta.dirname, "hooks/cli-json-read.ts"))};
import { serveLeaseWatches } from ${JSON.stringify(join(import.meta.dirname, "lane-lease-server.ts"))};
import { RunStepsUnavailableError } from ${JSON.stringify(join(import.meta.dirname, "lane-steps.ts"))};
let firstReceipt;
serveLeaseWatches((_state, notify) => {
	notify({ kind: "confirmed", expiry: Date.now() + 300_000 });
	return { update() {}, stop() {} };
}, {
	sendSteps: async (receipt, steps, applied) => {
		if (receipt.attemptId === "stale")
			throw new CliReadError("CONFLICT: STALE_ATTEMPT", "CONFLICT", 409);
		if (receipt.attemptId === "missing")
			throw new RunStepsUnavailableError("Native Work callable work.append_work_attempt_steps is not authorized for this login");
		const reused = receipt === firstReceipt;
		firstReceipt ??= receipt;
		await new Promise((done) => setTimeout(done, steps.length * 100));
		return { receipt, steps, applied, reused };
	},
	reportInspection: async () => {},
	writeLaneCredential: async ({ sessionKey, principalKey, storeDir }) => {
		if (sessionKey !== "codex:session" || storeDir !== "isolated") throw new Error("wrong lane");
		require("node:fs").writeFileSync(${JSON.stringify(join(dir, "renewed"))}, "ok");
		return { principalKey, expiresAt: 100, usableUntil: 120 };
	},
});
`,
	);
	const worker = childLaneWorker(
		[],
		{},
		() => [process.versions.bun ? process.execPath : "bun", [fixture]],
		{ callTimeoutMs: 400, tickMs: 50 },
	);
	const ready = Promise.withResolvers<void>();
	const watch = worker.watch({ receipt: identity }, () => ready.resolve());
	const step = { seq: 0, at: 1, kind: "message", text: "hi" };
	try {
		await ready.promise;
		await worker.sendSteps({ ...identity, costMicros: 5 }, [], []);
		const answer = worker.sendSteps(identity, [step], ["m1"]);
		const renewal = worker.writeLaneCredential({
			itemId: identity.itemId,
			attemptId: identity.attemptId,
			sessionKey: identity.session,
			principalKey: identity.executorKey,
			storeDir: "isolated",
			workspace: "test",
		});
		// The worker answers after 100 ms; this process cannot read it for 1 s.
		const blockedUntil = Date.now() + 1_000;
		while (Date.now() < blockedUntil);
		expect(existsSync(join(dir, "renewed"))).toBe(true);
		expect(await renewal).toEqual({
			principalKey: "runner",
			expiresAt: 100,
			usableUntil: 120,
		});
		expect(await answer).toEqual({
			receipt: identity,
			steps: [step],
			applied: ["m1"],
			reused: true,
		});
		const stale = await worker
			.sendSteps({ ...identity, attemptId: "stale" }, [step], [])
			.catch((error) => error);
		expect(stale).toBeInstanceOf(CliReadError);
		expect(stale).toMatchObject({ code: "CONFLICT", status: 409 });
		expect(String(stale)).toContain("STALE_ATTEMPT");
		await expect(
			worker.sendSteps({ ...identity, attemptId: "missing" }, [step], []),
		).rejects.toBeInstanceOf(RunStepsUnavailableError);
		await expect(
			worker.sendSteps(identity, Array(20).fill(step), []),
		).rejects.toThrow(/in time/);
	} finally {
		watch.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("includes the latest runner sample on the next fenced renewal", async () => {
	const now = Date.parse("2026-10-01T00:02:00.000Z");
	const expiresAt = new Date(now + 300_000).toISOString();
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
			writeLaneCredential: async () => {
				throw new Error("unexpected renewal");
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
