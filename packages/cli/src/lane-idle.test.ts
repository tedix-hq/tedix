import { expect, it, spyOn } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	rmSync,
	readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LaneDispatcher,
	parseServeOptions,
	type DispatchItem,
} from "./lane-serve";
import {
	runnerDutyFromServeOptions,
	runnerServeArgs,
} from "./supervise-runners";
import { testRoutingPolicy } from "./lane-routing.fixture";
import { idleReason, observeUnavailableRunners } from "./lane-idle";
import {
	writeDispatcherHealthSource,
	type LocalDispatcherHealth,
} from "./dispatcher-health";
const scope = { workspace: "acme", organization: "org-acme" };
it("retains a configured takeover interval across service installation", () => {
	const args = [
		"--executor",
		"codex",
		"--idle-takeover-minutes",
		"20",
		"--workspace",
		"acme",
		"--organization",
		"org-acme",
		"--repo",
		"/fictional/repo",
	];
	const options = parseServeOptions(args, {});
	const duty = runnerDutyFromServeOptions(options);
	expect(duty.idleTakeoverMinutes).toBe(20);
	expect(runnerServeArgs(duty)).toContain("--idle-takeover-minutes");
	expect(runnerServeArgs(duty)).toContain("20");
	expect(() =>
		parseServeOptions([...args, "--idle-takeover-minutes", "0"], {}),
	).toThrow();
});
const report: LocalDispatcherHealth = {
	...scope,
	reporterId: "host",
	executor: "codex",
	lane: "lane",
	running: true,
	observedAt: "2026-11-07T22:00:00Z",
	lastAdmissionAt: null,
	topReason: null,
};
it("requires a continuously unreachable donor and resets when any of its runners runs", () => {
	const stopped = { ...report, running: false };
	const start = observeUnavailableRunners([stopped], new Map(), scope, 1000);
	expect(
		observeUnavailableRunners([stopped], start, scope, 901000).get("codex"),
	).toEqual({ since: 1000, reason: "unreachable" });
	expect(observeUnavailableRunners([report], start, scope, 2000).size).toBe(0);
	expect(
		observeUnavailableRunners(
			[stopped, { ...report, lane: "other" }],
			start,
			scope,
			2000,
		).size,
	).toBe(0);
	expect(observeUnavailableRunners([], start, scope, 2000).size).toBe(0);
	expect(
		observeUnavailableRunners(
			[{ ...report, organization: "other" }],
			start,
			scope,
			2000,
		).size,
	).toBe(0);
	expect(
		observeUnavailableRunners([stopped], new Map(), scope, 2000).get("codex"),
	).toEqual({ since: 2000, reason: "unreachable" });
});
it("distinguishes held, person and coordinator skips", () => {
	expect(idleReason("Automatic execution held after 3 failed Attempts")).toBe(
		"held",
	);
	expect(
		idleReason("Existing Interaction has no verified resolving human response"),
	).toBe("waitingOnPerson");
	expect(idleReason("Work has no ready coordinator selection")).toBe(
		"noCoordinator",
	);
});

it("reports coordinator holds without widening admission reads, and samples once a minute", async () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-idle-report-"));
	try {
		const options = {
			executor: "codex" as const,
			coordinated: true,
			acceptProposed: false,
			rules: "rules",
			repo: directory,
			scope: ["--workspace", "acme", "--organization", "org-acme"],
			once: true,
			install: false,
		};
		writeDispatcherHealthSource(directory, options);
		let samples = 0;
		const dispatcher = new LaneDispatcher(options, directory, {
			darkWake: () => false,
			health: () => [],
			modelCatalog: async () => undefined,
			devinAvailability: () => ({ available: true }),
			available: () => ({ available: true }),
			preflight: async () => undefined,
			budgets: () => ({}),
			freeDiskBytes: () => 200 * 1024 ** 3,
			cli: async <T>(args: string[]): Promise<T> => {
				const verb = args[5];
				const input = JSON.parse(args[args.indexOf("--input") + 1] || "{}");
				if (verb === "list" && input.dispatchReadyOnly !== true) {
					if (!input.idPrefix) samples++;
					return {
						data: [
							{
								id: "11111111-1111-4111-8111-111111111111",
								version: 1,
								disposition: "accepted",
								projectId: "project",
								metadata: {
									executor: "codex",
									laneDispatch: {
										state: "held",
										reason: "Waiting for verified parity",
									},
								},
							},
						],
						pagination: { hasMore: false },
					} as T;
				}
				return { data: [], pagination: { hasMore: false } } as T;
			},
		});
		await dispatcher.tick();
		await dispatcher.tick();
		expect(samples).toBe(1);
		await dispatcher.startRequested("11111111-1111-4111-8111-111111111111");
		expect(readFileSync(join(directory, "dispatcher.log"), "utf8")).toContain(
			"Coordinator hold: Waiting for verified parity",
		);
		const source = () =>
			JSON.parse(readFileSync(join(directory, "health-source.json"), "utf8"));
		expect(source().idle).toMatchObject({
			noCoordinator: 0,
			held: 1,
			waitingOnPerson: 0,
			complete: true,
		});
		expect(source().skips.entries).toEqual([]);
		const nextSample = Date.now() + 60_000;
		const clock = spyOn(Date, "now").mockImplementation(() => nextSample);
		try {
			await dispatcher.tick();
			expect(samples).toBe(2);
			expect(source().skips.entries).toMatchObject([
				{
					workItemId: "11111111-1111-4111-8111-111111111111",
					reason: "Coordinator hold: Waiting for verified parity",
				},
			]);
		} finally {
			clock.mockRestore();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each(["unreachable", "held", "retained worktree", "quota", "free donor"])(
	"takes eligible donor Work only after 15 minutes: %s",
	async (state) => {
		const directory = mkdtempSync(join(tmpdir(), "lane-idle-"));
		let now = Date.parse("2026-11-07T22:00:00.000Z");
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			const own = join(directory, "recipient");
			mkdirSync(own);
			const donor = {
				...report,
				running: state === "free donor",
			};
			const item: DispatchItem = {
				id: "11111111-1111-4111-8111-111111111111",
				version: 3,
				title: "Fix widget",
				description: "Correct sizing",
				workKind: "coding",
				disposition: "accepted",
				projectId: "22222222-2222-4222-8222-222222222222",
				startAt: null,
				acceptanceContract: { version: 1, doneLooksLike: "Sizing corrected" },
				metadata: { executor: "codex", laneDispatch: { state: "ready" } },
				accountableOwnerType: null,
				accountableOwnerId: null,
			};
			if (state === "held" || state === "retained worktree") {
				mkdirSync(join(directory, "lane"));
				writeFileSync(
					join(directory, "lane", `${item.id}-3.json`),
					JSON.stringify({
						held: state === "held",
						repo: state === "retained worktree" ? directory : undefined,
					}),
				);
			}
			const assignments: unknown[] = [];
			// Clef chooses among the routes the policy lists.
			const routingConfig = join(directory, "routing.json");
			writeFileSync(
				routingConfig,
				JSON.stringify({
					...testRoutingPolicy,
					rules: testRoutingPolicy.rules.map((rule) => ({
						...rule,
						routes: [{ executor: "codex" }, { executor: "opencode" }],
					})),
				}),
			);
			const dispatcher = new LaneDispatcher(
				{
					executor: "opencode",
					routingConfig,
					coordinated: true,
					acceptProposed: false,
					rules: "rules",
					repo: own,
					scope: ["--workspace", "acme", "--organization", "org-acme"],
					once: true,
					install: false,
				},
				own,
				{
					darkWake: () => false,
					health: () => [donor],
					modelCatalog: async () => undefined,
					devinAvailability: () => ({ available: true }),
					available: () => ({ available: true }),
					preflight: async () => undefined,
					freeDiskBytes: () => 200 * 1024 ** 3,
					budgets: () =>
						state === "quota"
							? {
									opencode: {
										source: "native",
										observedAt: now,
										remainingPercent: 1,
									},
								}
							: {},
					cli: async <T>(args: string[]): Promise<T> => {
						const verb = args[5];
						const inputAt = args.indexOf("--input");
						const input = inputAt < 0 ? {} : JSON.parse(args[inputAt + 1]!);
						if (verb === "list")
							return {
								data: input.executor === "codex" ? [item] : [],
								pagination: { hasMore: false },
							} as T;
						if (verb === "choose-tool")
							return {
								status: "ok",
								executor: "opencode",
								confidence: 1,
								probabilities: null,
								model: "clef",
								latencyMs: 0,
								reason: null,
							} as T;
						if (verb === "edit") {
							assignments.push(input);
							return item as T;
						}
						return {} as T;
					},
				},
			);
			await dispatcher.tick();
			expect(assignments).toHaveLength(0);
			now += 14 * 60_000;
			await dispatcher.tick();
			expect(assignments).toHaveLength(0);
			now += 60_000;
			await dispatcher.tick();
			if (state === "unreachable")
				expect(assignments).toEqual([
					expect.objectContaining({
						executorReference: { type: "external_agent", id: "opencode" },
						expectedWorkItemVersion: 3,
						idleReassignment: expect.objectContaining({
							fromExecutor: "codex",
							reason: "chosen",
							routingPick: expect.objectContaining({
								decider: "Clef",
								executor: "opencode",
							}),
						}),
					}),
				]);
			else expect(assignments).toHaveLength(0);
		} finally {
			clock.mockRestore();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
