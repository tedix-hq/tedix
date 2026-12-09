import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
	readFileSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDutyStatus } from "./supervise-duty-status";
import {
	collectDispatcherHealth,
	recordThreadHostName,
	observeDispatcherSkip,
	recordDispatcherSkips,
	recordDispatcherAdmission,
	recordDispatcherAdmissionPass,
	dispatcherAdmissionProblem,
	recordDispatcherCompletion,
	recordDispatcherNextCheck,
	recordDispatcherReliability,
	dispatcherReliability,
	writeDispatcherHealthSource,
} from "./dispatcher-health";

const roots: string[] = [];
test("task log errors stay isolated and shared faults clear after a successful admission", () => {
	const { root, directory } = lane();
	writeDispatcherHealthSource(directory, {
		scope: ["--workspace", "fixture", "--organization", "org_fixture"],
		executor: "codex",
	});
	const now = Date.parse("2026-11-28T12:00:00.000Z");
	const rows = (reason: string) =>
		[1, 2]
			.map((n) =>
				JSON.stringify({
					at: new Date(now - n * 1000).toISOString(),
					event: "skipped-or-failed",
					itemId: "11111111-1111-4111-8111-111111111111",
					reason,
				}),
			)
			.join("\n");
	writeFileSync(
		join(directory, "dispatcher.log"),
		rows("Approval was already used"),
	);
	expect(
		collectDispatcherHealth({ TEDIX_CONFIG_DIR: root }, now)[0]?.topReason,
	).toBeNull();
	writeFileSync(
		join(directory, "dispatcher.log"),
		rows("External-agent session exchange failed (502)"),
	);
	expect(
		collectDispatcherHealth({ TEDIX_CONFIG_DIR: root }, now)[0]?.topReason
			?.reason,
	).toContain("Server fault");
	recordDispatcherAdmission(directory, new Date(now).toISOString());
	expect(
		collectDispatcherHealth({ TEDIX_CONFIG_DIR: root }, now)[0]?.topReason,
	).toBeNull();
});
test("counts error-bearing empty passes, ignores incomplete samples and clears on admission", () => {
	const { root, directory } = lane();
	const options = {
		scope: ["--workspace", "fixture", "--organization", "org_fixture"],
		executor: "codex",
	};
	writeDispatcherHealthSource(directory, options);
	const pass = { admitted: 0, errors: ["rules unavailable"], complete: true };
	recordDispatcherAdmissionPass(directory, pass, process.pid + 1);
	expect(dispatcherAdmissionProblem(directory, process.pid)).toBeUndefined();
	recordDispatcherAdmissionPass(directory, pass);
	const firstSince = JSON.parse(
		readFileSync(join(directory, "health-source.json"), "utf8"),
	).admissionPass.since;
	recordDispatcherAdmissionPass(directory, {
		...pass,
		errors: [],
		complete: false,
	});
	recordDispatcherAdmissionPass(directory, pass);
	expect(dispatcherAdmissionProblem(directory, process.pid)).toBeNull();
	recordDispatcherAdmissionPass(directory, {
		...pass,
		errors: ["rules unavailable", "other error"],
	});
	const problem = dispatcherAdmissionProblem(directory, process.pid);
	expect(
		JSON.parse(readFileSync(join(directory, "health-source.json"), "utf8"))
			.admissionPass.since,
	).toBe(firstSince);
	expect(problem).toContain("rules unavailable");
	expect(
		dispatcherAdmissionProblem(directory, process.pid + 1),
	).toBeUndefined();
	const env = { TEDIX_CONFIG_DIR: root };
	for (let n = 0; n < 3; n++) {
		const reports = collectDispatcherHealth(env);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.topReason).toEqual({ reason: problem!, count: 1 });
	}
	recordDispatcherAdmission(directory, new Date().toISOString());
	expect(dispatcherAdmissionProblem(directory, process.pid)).toBeNull();
	recordDispatcherAdmissionPass(directory, pass);
	recordDispatcherAdmissionPass(directory, { ...pass, errors: [] });
	recordDispatcherAdmissionPass(directory, pass);
	expect(dispatcherAdmissionProblem(directory, process.pid)).toBeNull();
	writeDispatcherHealthSource(directory, options, process.pid + 1);
	expect(
		dispatcherAdmissionProblem(directory, process.pid + 1),
	).toBeUndefined();
});

test("retains rolling reliability observations across restart without reading logs", () => {
	const { directory } = lane();
	const now = Date.parse("2026-11-07T12:00:00.000Z");
	const start = new Date(now - 86_400_000).toISOString();
	const options = {
		scope: ["--workspace", "fixture", "--organization", "org_fixture"],
		executor: "any-local",
	};
	writeDispatcherHealthSource(directory, options, process.pid, start);
	const event = {
		id: "attempt-one",
		runner: "codex",
		kind: "supervisor_kill" as const,
		at: new Date(now - 1000).toISOString(),
	};
	recordDispatcherReliability(directory, event);
	recordDispatcherReliability(directory, event);
	recordDispatcherReliability(directory, {
		...event,
		id: "held-one",
		runner: "claude-code",
		kind: "held",
		at: start,
	});
	recordDispatcherReliability(
		directory,
		{ ...event, id: "wrong-owner" },
		process.pid + 1,
	);
	writeFileSync(join(directory, "dispatcher.log"), "rotated");
	writeDispatcherHealthSource(
		directory,
		options,
		process.pid,
		new Date(now).toISOString(),
	);
	const source = JSON.parse(
		readFileSync(join(directory, "health-source.json"), "utf8"),
	);
	const result = dispatcherReliability(source, now)!;
	expect(result.coverageStartedAt).toBe(start);
	expect(result.runners).toEqual([
		{ runner: "claude-code", held: 1, supervisorKills: 0 },
		{ runner: "codex", held: 0, supervisorKills: 1 },
	]);
	expect(dispatcherReliability(source, now + 86_400_000)!.runners).toEqual([]);
	expect(
		dispatcherReliability({ ...source, reliability: undefined }, now),
	).toBeUndefined();
});
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function lane() {
	const root = mkdtempSync(join(tmpdir(), "tedix-dispatcher-health-"));
	roots.push(root);
	const directory = join(root, "dispatchers", "lane-key");
	mkdirSync(directory, { recursive: true });
	return { root, directory };
}

describe("local dispatcher health", () => {
	test("joins same-machine duty history without inventing native slot observations", () => {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const now = Date.now();
		writeDispatcherHealthSource(directory, {
			scope: ["--workspace", "fixture", "--organization", "org_fixture"],
			executor: "fixture-runner",
		});
		const identity = {
			id: "lane-key",
			kind: "service" as const,
			workspace: "fixture",
			organization: "org_fixture",
			executor: "fixture-runner",
		};
		recordDutyStatus(
			env,
			identity,
			{ state: "waiting", lastExitCode: 7, lastProblem: "Runner exited" },
			now,
		);
		recordDutyStatus(
			env,
			{ ...identity, id: "lead", kind: "task" },
			{ state: "running" },
			now,
		);
		const reports = collectDispatcherHealth(env, now);
		expect(reports).toHaveLength(2);
		expect(reports[0]?.reporterId).toBe(reports[1]?.reporterId);
		expect(reports.find((row) => row.lane === "lane-key")?.duty).toMatchObject({
			lastExitCode: 7,
			state: "waiting",
			restartsLastHour: 0,
		});
		expect(reports.find((row) => row.duty?.id === "lead")?.duty?.state).toBe(
			"running",
		);
	});
	test("publishes up to twenty bounded, redacted skips in supervisor health", () => {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const now = Date.now();
		const since = new Date(now - 30_000).toISOString();
		const observedAt = new Date(now).toISOString();
		const identity = {
			id: "lane-key",
			kind: "service" as const,
			workspace: "fixture",
			organization: "org_fixture",
			executor: "codex",
		};
		writeDispatcherHealthSource(directory, {
			scope: [
				"--workspace",
				identity.workspace,
				"--organization",
				identity.organization,
			],
			executor: identity.executor,
		});
		recordDutyStatus(env, identity, { state: "running" }, now);
		const reason = `Paused /home/fixture/repo codex:private-session ${"x".repeat(510)}`;
		const observations = Array.from({ length: 21 }, (_, i) => {
			const item = {
				id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
				version: 1,
			};
			return observeDispatcherSkip(
				item,
				reason,
				observedAt,
				observeDispatcherSkip(item, reason, since),
			);
		});
		recordDispatcherSkips(directory, observedAt, observations);
		const skips = collectDispatcherHealth(env, now)[0]?.duty?.skips;
		expect(skips?.entries).toHaveLength(20);
		expect(skips?.total).toBe(21);
		expect(skips?.entries[0]).toEqual({
			workItemId: observations[0]!.workItemId,
			reason: `Paused <path> <session> ${"x".repeat(500)}`.slice(0, 500),
			since,
		});
	});

	test("reports the host app's name its integration supplies", () => {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const identity = {
			id: "lane-key",
			kind: "service" as const,
			workspace: "fixture",
			organization: "org_fixture",
			executor: "thread-host",
		};
		writeDispatcherHealthSource(directory, {
			scope: [
				"--workspace",
				identity.workspace,
				"--organization",
				identity.organization,
			],
			executor: identity.executor,
		});
		recordDutyStatus(env, identity, { state: "running" }, Date.now());
		expect(collectDispatcherHealth(env)[0]?.duty).not.toHaveProperty(
			"hostAppName",
		);
		recordThreadHostName(directory, "Desk Host");
		expect(collectDispatcherHealth(env)[0]?.duty?.hostAppName).toBe(
			"Desk Host",
		);
	});

	test("keeps parked skip reason masked and stable while carrying typed retryAt", () => {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const now = Date.parse("2026-11-28T17:00:00.000Z");
		const since = "2026-11-28T16:55:00.000Z";
		const observedAt = "2026-11-28T17:00:00.000Z";
		const firstRetryAt = "2026-11-28T18:00:00.000Z";
		const secondRetryAt = "2026-11-28T19:00:00.000Z";
		const identity = {
			id: "lane-key",
			kind: "service" as const,
			workspace: "fixture",
			organization: "org_fixture",
			executor: "opencode",
		};
		writeDispatcherHealthSource(directory, {
			scope: [
				"--workspace",
				identity.workspace,
				"--organization",
				identity.organization,
			],
			executor: identity.executor,
		});
		recordDutyStatus(env, identity, { state: "running" }, now);
		const item = {
			id: "11111111-1111-4111-8111-111111111111",
			version: 2,
		};
		const first = observeDispatcherSkip(
			item,
			`Error: Admission not ready: [{"code":"not_before","detail":"Failed 6 times in a row on this task version. Recheck at ${firstRetryAt}; revising the task wakes it sooner."}]`,
			since,
		);
		const second = observeDispatcherSkip(
			item,
			`Error: Admission not ready: [{"code":"not_before","detail":"Failed 6 times in a row on this task version. Recheck at ${secondRetryAt}; revising the task wakes it sooner."}]`,
			observedAt,
			first,
		);
		const deferred = {
			id: "22222222-2222-4222-8222-222222222222",
			version: 1,
		};
		const explicitFirst = observeDispatcherSkip(
			deferred,
			"Admission retry is deferred",
			since,
			undefined,
			Date.parse(firstRetryAt),
		);
		const explicitSecond = observeDispatcherSkip(
			deferred,
			"Admission retry is deferred",
			observedAt,
			explicitFirst,
			Date.parse(secondRetryAt),
		);
		expect(second.repeated).toBe(true);
		expect(second.since).toBe(since);
		// The memory hold reason carries a fresh sample on every pass.
		const memoryHold = (gib: string) =>
			`Available memory ${gib} GiB is below 931322.6 GiB; new runs are held`;
		const heldAgain = observeDispatcherSkip(
			deferred,
			memoryHold("23.8"),
			observedAt,
			observeDispatcherSkip(deferred, memoryHold("24.1"), since),
		);
		expect(heldAgain).toMatchObject({ repeated: true, since });
		expect(
			observeDispatcherSkip(
				deferred,
				"Machine run cap reached (1/1); new runs are held",
				observedAt,
				heldAgain,
			).repeated,
		).toBe(false);
		recordDispatcherSkips(directory, observedAt, [second, explicitSecond]);
		const skips = collectDispatcherHealth(env, now)[0]?.duty?.skips;
		expect(skips).toEqual({
			observedAt,
			total: 2,
			entries: [
				{
					workItemId: item.id,
					reason:
						'Error: Admission not ready: [{"code":"not_before","detail":"Failed 6 times in a row on this task version. Recheck at <time>; revising the task wakes it sooner."}]',
					since,
					retryAt: secondRetryAt,
				},
				{
					workItemId: deferred.id,
					reason: "Admission retry is deferred",
					since,
					retryAt: secondRetryAt,
				},
			],
		});
	});

	test.each([
		"skipped",
		"completion-retained",
		"telemetry-retained",
		"disk-low",
		"checkout-cap-held",
	])("collects repeated %s reasons", (event) => {
		const { root, directory } = lane();
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--workspace", "connect", "--organization", "org_example"],
				executor: "alternate-runner",
			},
			process.pid,
			"2026-10-30T09:00:00.000Z",
		);
		writeFileSync(
			join(directory, "dispatcher.log"),
			[
				{
					at: "2026-10-30T10:00:00.000Z",
					event: "admitted",
					reason: "Attempt 123",
				},
				{
					at: "2026-10-30T10:01:00.000Z",
					event,
					reason:
						"Session label clash for 11111111-1111-4111-8111-111111111111",
				},
				{
					at: "2026-10-30T10:02:00.000Z",
					event,
					reason:
						"Session label clash for 22222222-2222-4222-8222-222222222222",
				},
			]
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
		writeFileSync(
			join(directory, "33333333-3333-4333-8333-333333333333-2.json"),
			JSON.stringify({ phase: "running", pid: process.pid }),
		);

		expect(
			collectDispatcherHealth(
				{ TEDIX_CONFIG_DIR: root },
				Date.parse("2026-10-30T10:05:00.000Z"),
			),
		).toEqual([
			expect.objectContaining({
				workspace: "connect",
				organization: "org_example",
				executor: "alternate-runner",
				lane: "lane-key",
				running: true,
				lastAdmissionAt: "2026-10-30T10:00:00.000Z",
				topReason: {
					reason: "Session label clash for <uuid>",
					count: 2,
				},
			}),
		]);
	});

	test("reports a stopped dispatcher without stale occupied slots", () => {
		const { root, directory } = lane();
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--workspace", "connect", "--organization", "org_example"],
				executor: "fixture-runner",
			},
			2_147_483_647,
		);
		writeFileSync(
			join(directory, "33333333-3333-4333-8333-333333333333-2.json"),
			JSON.stringify({ phase: "admitted" }),
		);
		const [report] = collectDispatcherHealth({ TEDIX_CONFIG_DIR: root });
		expect(report).toMatchObject({
			running: false,
		});
	});

	test("preserves a real admission through log rotation and dispatcher restart", () => {
		const { root, directory } = lane();
		const options = {
			scope: ["--workspace", "connect", "--organization", "org_example"],
			executor: "fixture-runner",
		};
		writeDispatcherHealthSource(directory, options);
		const at = "2026-10-30T10:00:00.000Z";
		recordDispatcherAdmission(directory, at);
		writeFileSync(join(directory, "dispatcher.log"), "x".repeat(300_000));
		writeDispatcherHealthSource(directory, options, process.pid + 1);
		const [report] = collectDispatcherHealth({ TEDIX_CONFIG_DIR: root });
		expect(report?.lastAdmissionAt).toBe(at);
		recordDispatcherAdmission(directory, "2026-10-30T11:00:00.000Z");
		expect(
			collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0]?.lastAdmissionAt,
		).toBe(at);
		writeDispatcherHealthSource(directory, {
			...options,
			executor: "alternate-runner",
		});
		expect(
			collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0]?.lastAdmissionAt,
		).toBeNull();
	});

	test("uses the newest persisted or log admission without moving backwards", () => {
		const { root, directory } = lane();
		writeDispatcherHealthSource(directory, {
			scope: ["--workspace", "connect", "--organization", "org_example"],
			executor: "fixture-runner",
		});
		recordDispatcherAdmission(directory, "2026-10-30T10:00:00.000Z");
		recordDispatcherAdmission(directory, "2026-10-30T09:00:00.000Z");
		writeFileSync(
			join(directory, "dispatcher.log"),
			JSON.stringify({ at: "2026-10-30T11:00:00.000Z", event: "admitted" }),
		);
		expect(
			collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0]?.lastAdmissionAt,
		).toBe("2026-10-30T11:00:00.000Z");
	});

	test("ignores malformed and pre-descriptor lane directories", () => {
		const { root, directory } = lane();
		writeFileSync(join(directory, "health-source.json"), "not json");
		expect(collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })).toEqual([]);
	});
});

describe("generic task activity", () => {
	const one = "11111111-1111-4111-8111-111111111111";
	const two = "22222222-2222-4222-8222-222222222222";
	const three = "33333333-3333-4333-8333-333333333333";
	function fixture() {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const options = {
			scope: ["--workspace", "example", "--organization", "org_example"],
			executor: "custom.build-agent",
		};
		writeDispatcherHealthSource(directory, options);
		recordDutyStatus(
			env,
			{
				id: "lane-key",
				kind: "service",
				workspace: "example",
				organization: "org_example",
				executor: options.executor,
			},
			{ state: "running" },
			Date.now(),
		);
		const activity = () => collectDispatcherHealth(env)[0]!.duty!.activity!;
		const receipt = (id: string, version: number, row: object) =>
			writeFileSync(
				join(directory, `${id}-${version}.json`),
				JSON.stringify(row),
			);
		return { root, directory, env, options, activity, receipt };
	}
	test("reports concurrent work, exact waits and the latest receipt version without provider switches", () => {
		const f = fixture();
		f.receipt(one, 1, { phase: "running", pid: process.pid });
		f.receipt(one, 2, {
			phase: "settled",
			outcome: "succeeded",
			completionPending: false,
		});
		f.receipt(two, 1, {
			phase: "running",
			pid: process.pid,
			nativeActivity: {
				state: "provider_waiting",
				observedAt: new Date().toISOString(),
			},
		});
		f.receipt(three, 1, {
			phase: "deferred",
			admissionState: "unknown",
			retryAt: Date.now() + 60_000,
		});
		expect(f.activity().current).toMatchObject([
			{
				id: two,
				phase: "working",
				nativeActivity: { state: "provider_waiting" },
			},
		]);
		expect(f.activity().waiting).toMatchObject([
			{ id: three, reason: "confirmation" },
		]);
		expect(f.activity().lastCompleted).toBeNull();
		f.receipt(one, 3, { phase: "settling", pid: 2_000_000_000 });
		expect(f.activity().currentCount).toBe(2);
		expect(f.activity().current).toContainEqual({
			id: one,
			phase: "finishing",
		});
	});
	test("keeps working tasks and admission waits visible ahead of retained completion and held rows", () => {
		const f = fixture();
		for (let n = 1; n <= 4; n++) {
			f.receipt(`00000000-0000-4000-8000-00000000000${n}`, 1, {
				phase: "settled",
				outcome: "succeeded",
				completionPending: true,
			});
			f.receipt(`10000000-0000-4000-8000-00000000000${n}`, 1, {
				phase: "deferred",
				held: true,
			});
		}
		f.receipt(two, 1, { phase: "running", pid: process.pid });
		f.receipt(three, 1, { phase: "preparing", admissionState: "unknown" });
		// Left from before this runner started: nothing prepares it now.
		const stale = "20000000-0000-4000-8000-000000000001";
		f.receipt(stale, 1, { phase: "preparing", admissionState: "not_sent" });
		const before = new Date(Date.now() - 3_600_000);
		utimesSync(join(f.directory, `${stale}-1.json`), before, before);
		const activity = f.activity();
		expect(activity.current[0]).toEqual({ id: two, phase: "working" });
		expect(activity.current[1]).toEqual({ id: three, phase: "starting" });
		expect(activity.currentCount).toBe(6);
		expect(activity.waiting[0]).toMatchObject({
			id: three,
			reason: "confirmation",
		});
		expect(activity.waiting).toHaveLength(3);
	});
	test("reports the selected provider for each live or finishing hosted turn beyond the task sample", () => {
		const f = fixture();
		const expected = [];
		for (const [index, provider] of [
			"codex",
			"claudeAgent",
			"codex",
			"claudeAgent",
			"opencode",
		].entries()) {
			const id = `10000000-0000-4000-8000-00000000000${index}`;
			expected.push({ id, provider });
			f.receipt(id, 1, {
				phase: index === 3 ? "settling" : index === 4 ? "settled" : "running",
				...(index === 4
					? { outcome: "succeeded", completionPending: true }
					: {}),
				session: "thread-host:session",
				threadHostTurn: { marker: "active" },
				routing: { modelProvider: provider },
			});
		}
		const activity = f.activity();
		expect(activity.current).toHaveLength(3);
		expect(
			activity.hostedSessions?.sort((a, b) => a.id.localeCompare(b.id)),
		).toEqual(expected);
	});
	test("keeps a confirmed completion across restart and never replaces it with older observations", () => {
		const f = fixture();
		const latest = "2026-11-01T10:00:00.000Z";
		recordDispatcherCompletion(f.directory, one, latest);
		recordDispatcherCompletion(f.directory, two, "2026-10-30T10:00:00.000Z");
		recordDispatcherNextCheck(f.directory, "2026-11-01T11:00:00.000Z");
		expect(f.activity().lastCompleted).toEqual({
			id: one,
			completedAt: latest,
		});
		expect(f.activity().nextCheckAt).toBe("2026-11-01T11:00:00.000Z");
		writeDispatcherHealthSource(f.directory, f.options);
		expect(f.activity().lastCompleted?.id).toBe(one);
		expect(f.activity().nextCheckAt).toBeNull();
		writeDispatcherHealthSource(f.directory, {
			...f.options,
			scope: ["--workspace", "example", "--organization", "org_other"],
		});
		expect(collectDispatcherHealth(f.env)[0]?.duty).toBeUndefined();
	});
	test("keeps configured scheduled duties distinct", () => {
		const f = fixture();
		for (const id of ["daily-review", "custom-maintenance"])
			recordDutyStatus(
				f.env,
				{
					id,
					kind: "task",
					workspace: "example",
					organization: "org_example",
					executor: "tenant.runner",
				},
				{ state: "waiting" },
				Date.now(),
			);
		const tasks = collectDispatcherHealth(f.env).filter(
			(r) => r.duty?.kind === "task",
		);
		expect(new Set(tasks.map((r) => r.lane)).size).toBe(2);
	});
});
