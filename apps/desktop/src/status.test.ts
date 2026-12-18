/// <reference types="bun-types" />
import { spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readRunnerFile, setRunnerField } from "./runners-file";
import * as shell from "./shell";
import {
	currentRunnerHealth,
	type DispatcherHealthReport,
	loadStatus,
	localReporterId,
	readActiveRuns,
	readRunnerHealth,
	resolveRunnerOnlineStatus,
	runnerProblems,
} from "./status";

test("loadStatus returns when the version and runner-list children hang", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-status-timeout-"));
	const tedix = join(dir, "tedix");
	const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
	const findTedix = spyOn(shell, "findTedix").mockReturnValue(tedix);
	const run = shell.run;
	const runCommand = spyOn(shell, "run").mockImplementation(
		(command, args, options) =>
			command === tedix
				? run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
						// Exercise the real child timeout without waiting 20 seconds.
						timeoutMs: options?.timeoutMs && 50,
					})
				: run(command, args, options),
	);
	try {
		const status = await loadStatus(true);
		assert.equal(status.cliVersion, "");
		assert.deepEqual(status.notes, [
			"Could not read the runner list from the CLI",
		]);
	} finally {
		runCommand.mockRestore();
		findTedix.mockRestore();
		configDir.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readActiveRuns observes a retained turn receipt using the dispatcher's PID", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-status-test-"));
	try {
		writeFileSync(
			join(dir, "health-source.json"),
			JSON.stringify({ pid: 1001 }),
		);
		writeFileSync(
			join(dir, "existing-1.json"),
			JSON.stringify({
				phase: "running",
				session: "t3:existing",
				t3Turn: { runId: "turn" },
			}),
		);
		const tasks = await readActiveRuns(dir, (pid) => pid === 1001);
		assert.deepEqual(
			tasks.map(({ itemId, executor }) => [itemId, executor]),
			[["existing", "t3"]],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the runner file reports read problems while allowing first-run and empty lists", () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-runner-file-test-"));
	const path = join(dir, "supervisor-runners.json");
	try {
		assert.deepEqual(readRunnerFile(path), { entries: [] });

		writeFileSync(path, '{"runners":');
		assert.deepEqual(readRunnerFile(path), {
			entries: [],
			problem: `Could not read ${path}: The file is not in the expected format.`,
		});

		writeFileSync(path, '{"runners":[null]}');
		assert.deepEqual(readRunnerFile(path), {
			entries: [],
			problem: `Could not read ${path}: The file does not contain a valid runner list.`,
		});

		writeFileSync(path, '{"runners":[]}');
		assert.deepEqual(readRunnerFile(path), { entries: [] });

		rmSync(path);
		mkdirSync(path);
		assert.deepEqual(readRunnerFile(path), {
			entries: [],
			problem: `Could not read ${path}: The path is a folder.`,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("editing a missing runner file reports that it could not be read", () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-runner-file-test-"));
	const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
	try {
		assert.throws(() => setRunnerField(0, "enabled", false), {
			message: `Could not read ${join(dir, "supervisor-runners.json")}: The file does not exist.`,
		});
	} finally {
		configDir.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const operation of ["chmodSync", "renameSync"] as const) {
	test(`editing a runner cleans up the temporary file if ${operation} fails`, () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-runner-file-test-"));
		const path = join(dir, "supervisor-runners.json");
		const original = '{"runners":[{"enabled":true}]}\n';
		const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
		const failure = new Error(`Forced ${operation} failure`);
		const fail = spyOn(fs, operation).mockImplementation(() => {
			throw failure;
		});
		try {
			writeFileSync(path, original);
			assert.throws(() => setRunnerField(0, "enabled", false), failure);
			assert.equal(fs.readFileSync(path, "utf8"), original);
			assert.deepEqual(fs.readdirSync(dir), ["supervisor-runners.json"]);
		} finally {
			fail.mockRestore();
			configDir.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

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
				receipt: "11111111-1111-4111-8111-111111111111-1.json",
				startedAt: liveLimitStart,
			},
			{
				itemId: "22222222-2222-4222-8222-222222222222",
				title: "Settling with telemetry",
				phase: "settling",
				receipt: "22222222-2222-4222-8222-222222222222-2.json",
				startedAt: liveTelemetryStart,
			},
			{
				itemId: "33333333-3333-4333-8333-333333333333",
				title: "Preparing with routing time",
				phase: "preparing",
				receipt: "33333333-3333-4333-8333-333333333333-1.json",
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
				lastSuccessfulAdmissionPassAt: "2026-11-28T11:31:00.000Z",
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
			lastSuccessfulAdmissionPassAt: Date.parse("2026-11-28T11:31:00.000Z"),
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

test("a replacement runner ignores the replaced process's start time and problem", () => {
	const old = {
		pid: 1,
		startedAt: Date.parse("2026-11-28T10:00:00.000Z"),
		problem: "Codex is not signed in.",
		version: "0.38.2",
	};
	const spawned = Date.parse("2026-11-28T10:05:00.000Z");
	assert.deepEqual(
		currentRunnerHealth(old, 2, { pid: 2, startedAt: spawned }),
		{ ...old, startedAt: spawned, problem: undefined },
	);
	assert.deepEqual(
		currentRunnerHealth(old, 2, { pid: 1, startedAt: spawned }),
		{ ...old, startedAt: undefined, problem: undefined },
	);
	assert.deepEqual(
		currentRunnerHealth(old, 1, { pid: 1, startedAt: spawned }),
		old,
	);
});

test("a replacement runner keeps the supervisor's earlier exit only as the previous cause", () => {
	const spawned = Date.parse("2026-11-28T10:05:00.000Z");
	const exited = {
		lastProblem: "Runner exited with code 1",
		problemSince: "2026-11-28T10:04:58.000Z",
	};
	const row = { running: true, startedAt: spawned };
	assert.deepEqual(runnerProblems(exited, {}, row), {
		previousProblem: "Runner exited with code 1",
	});
	assert.deepEqual(
		runnerProblems(exited, { problem: "Codex is not signed in." }, row),
		{ problem: "Codex is not signed in." },
	);
	assert.deepEqual(
		runnerProblems(
			{ lastProblem: "overdue", problemSince: "2026-11-28T10:09:00.000Z" },
			{},
			row,
		),
		{ problem: "overdue" },
	);
	assert.deepEqual(runnerProblems(exited, {}, { ...row, running: false }), {
		problem: "Runner exited with code 1",
	});
});

test("localReporterId matches CLI dispatcherReporterId and separates hosts and config roots", () => {
	const hostA = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix/dispatchers",
	);
	const hostB = localReporterId(
		"Adiis-MacBook.local",
		"/Users/aaron/.tedix/dispatchers",
	);
	const otherEnrollment = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix-alt/dispatchers",
	);
	assert.equal(hostA, "3bf518a7ddaae74ef7a522330dc18a96");
	assert.notEqual(hostA, hostB);
	assert.notEqual(hostA, otherEnrollment);
});

test("resolveRunnerOnlineStatus selects freshest eligible identity-matched heartbeat when stale row appears first", () => {
	const now = Date.parse("2026-11-28T23:16:45.000Z");
	const startedAt = Date.parse("2026-11-28T22:00:00.000Z");
	const localId = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix/dispatchers",
	);
	const staleObserved = "2026-11-12T15:25:50.315Z";
	const staleReported = "2026-11-12T15:25:55.214Z";
	const freshObserved = "2026-11-28T23:16:37.769Z";
	const freshReported = "2026-11-28T23:16:40.895Z";

	const sameIdentityStaleFirst: DispatcherHealthReport[] = [
		{
			reporterId: localId,
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: true,
			staleAfterSeconds: 300,
			observedAt: staleObserved,
			reportedAt: staleReported,
		},
		{
			reporterId: localId,
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
	];

	assert.deepEqual(
		resolveRunnerOnlineStatus(
			sameIdentityStaleFirst,
			{ key: "be769013d00e34cd", executor: "codex", startedAt },
			{ reporterId: localId, now },
		),
		{
			online: true,
			healthObservedAt: Date.parse(freshObserved),
			reportedAt: Date.parse(freshReported),
		},
	);

	// Matches live runner-health-list ordering (reporterId ASC) where an older
	// stale host sorts ahead of this Mac's fresh report for the same lane+executor.
	const crossHostStaleFirst: DispatcherHealthReport[] = [
		{
			reporterId: "173695b2f8f11f01b4d98e0175b4f417",
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: true,
			staleAfterSeconds: 300,
			observedAt: staleObserved,
			reportedAt: staleReported,
		},
		sameIdentityStaleFirst[1]!,
	];

	assert.deepEqual(
		resolveRunnerOnlineStatus(
			crossHostStaleFirst,
			{ key: "be769013d00e34cd", executor: "codex", startedAt },
			{ reporterId: localId, now },
		),
		{
			online: true,
			healthObservedAt: Date.parse(freshObserved),
			reportedAt: Date.parse(freshReported),
		},
	);
});

test("resolveRunnerOnlineStatus carries plan usage only from the selected online heartbeat", () => {
	const now = Date.parse("2026-11-28T23:16:45.000Z");
	const reading = {
		source: "sdk",
		observedAt: now - 60_000,
		plan: "max",
		windows: [{ name: "Weekly", usedPercent: 48.75, durationMinutes: 10080 }],
	};
	const local: DispatcherHealthReport = {
		reporterId: "this-mac",
		lane: "runner",
		executor: "claude-code",
		running: true,
		observedAt: new Date(now - 10_000).toISOString(),
		reportedAt: new Date(now - 8_000).toISOString(),
		duty: { planUsage: { "claude-code": reading } },
	};
	const otherMac = {
		...local,
		reporterId: "other-mac",
		observedAt: new Date(now).toISOString(),
		reportedAt: new Date(now).toISOString(),
		duty: { planUsage: { "claude-code": { ...reading, plan: "pro" } } },
	};
	const resolve = (reports: DispatcherHealthReport[]) =>
		resolveRunnerOnlineStatus(
			reports,
			{ key: "runner", executor: "claude-code" },
			{ reporterId: "this-mac", now },
		);
	assert.deepEqual(resolve([otherMac, local]).planUsage, reading);
	assert.equal(
		resolve([otherMac, { ...local, stale: true }]).planUsage,
		undefined,
	);
	assert.equal(
		resolve([local, { ...otherMac, reporterId: "this-mac", duty: undefined }])
			.planUsage,
		undefined,
	);
});

test("resolveRunnerOnlineStatus rejects cross-host, different-enrollment, and mismatched-identity fresh reports", () => {
	const now = Date.parse("2026-11-28T23:16:45.000Z");
	const localId = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix/dispatchers",
	);
	const otherHostId = localReporterId(
		"Adiis-MacBook.local",
		"/Users/adii/.tedix/dispatchers",
	);
	const otherConfigId = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix-other/dispatchers",
	);
	const freshObserved = "2026-11-28T23:16:37.769Z";
	const freshReported = "2026-11-28T23:16:40.895Z";
	const staleObserved = "2026-11-28T22:00:00.000Z";
	const staleReported = "2026-11-28T22:00:05.000Z";

	const reports: DispatcherHealthReport[] = [
		{
			reporterId: otherHostId,
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
		{
			reporterId: otherConfigId,
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
		{
			lane: "be769013d00e34cd",
			executor: "codex",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
		{
			reporterId: localId,
			lane: "be769013d00e34cd",
			executor: "opencode",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
		{
			reporterId: localId,
			lane: "other-lane",
			executor: "codex",
			running: true,
			stale: false,
			staleAfterSeconds: 300,
			observedAt: freshObserved,
			reportedAt: freshReported,
		},
	];

	// No report for this host+lane+executor: must stay offline even with fresh cross-host rows.
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			reports,
			{ key: "be769013d00e34cd", executor: "codex" },
			{ reporterId: localId, now },
		),
		{ online: false },
	);

	// Even when this host has a stale row, a fresh cross-host row must not promote it to Ready.
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[
				...reports,
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: true,
					stale: true,
					staleAfterSeconds: 300,
					observedAt: staleObserved,
					reportedAt: staleReported,
				},
			],
			{ key: "be769013d00e34cd", executor: "codex" },
			{ reporterId: localId, now },
		),
		{
			online: false,
			healthObservedAt: Date.parse(staleObserved),
			reportedAt: Date.parse(staleReported),
		},
	);
});

test("resolveRunnerOnlineStatus preserves rejection for stale-only, pre-restart, stopped, and missing reports", () => {
	const now = Date.parse("2026-11-28T23:16:45.000Z");
	const localId = localReporterId(
		"Mac.speedport.ip",
		"/Users/aaron/.tedix/dispatchers",
	);

	// Missing reports / missing runner key
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[],
			{ key: "be769013d00e34cd", executor: "codex" },
			{ reporterId: localId, now },
		),
		{ online: false },
	);
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[
				{
					reporterId: localId,
					lane: undefined,
					executor: "codex",
					running: true,
					stale: false,
					observedAt: "2026-11-28T23:16:37.769Z",
					reportedAt: "2026-11-28T23:16:40.895Z",
				},
			],
			{ key: undefined, executor: "codex" },
			{ reporterId: localId, now },
		),
		{ online: false },
	);

	// Stale-only rows: picks freshest stale timestamps, stays offline.
	const olderStale = "2026-11-28T22:00:00.000Z";
	const newerStale = "2026-11-28T23:05:00.000Z";
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: true,
					stale: false,
					staleAfterSeconds: 300,
					observedAt: olderStale,
					reportedAt: olderStale,
				},
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: true,
					stale: false,
					staleAfterSeconds: 300,
					observedAt: newerStale,
					reportedAt: newerStale,
				},
			],
			{ key: "be769013d00e34cd", executor: "codex" },
			{ reporterId: localId, now },
		),
		{
			online: false,
			healthObservedAt: Date.parse(newerStale),
			reportedAt: Date.parse(newerStale),
		},
	);

	// Fresh report predating runner restart stays offline.
	assert.equal(
		resolveRunnerOnlineStatus(
			[
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: true,
					stale: false,
					staleAfterSeconds: 300,
					observedAt: "2026-11-28T23:15:00.000Z",
					reportedAt: "2026-11-28T23:15:05.000Z",
				},
			],
			{
				key: "be769013d00e34cd",
				executor: "codex",
				startedAt: Date.parse("2026-11-28T23:16:00.000Z"),
			},
			{ reporterId: localId, now },
		).online,
		false,
	);

	// Newer stopped report overrides an older running report for the same identity.
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: true,
					stale: false,
					staleAfterSeconds: 300,
					observedAt: "2026-11-28T23:15:30.000Z",
					reportedAt: "2026-11-28T23:15:35.000Z",
				},
				{
					reporterId: localId,
					lane: "be769013d00e34cd",
					executor: "codex",
					running: false,
					stale: false,
					staleAfterSeconds: 300,
					observedAt: "2026-11-28T23:16:30.000Z",
					reportedAt: "2026-11-28T23:16:35.000Z",
				},
			],
			{ key: "be769013d00e34cd", executor: "codex" },
			{ reporterId: localId, now },
		),
		{
			online: false,
			healthObservedAt: Date.parse("2026-11-28T23:16:30.000Z"),
			reportedAt: Date.parse("2026-11-28T23:16:35.000Z"),
		},
	);
});
