import { expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { recordDutyStatus } from "./supervise-duty-status";
import { RunnerPlacement } from "./lane-dispatch-policy";
import { policyForWork, setUpgrades } from "./runner-model-upgrades";
import {
	localExecutors,
	parseRoutingPolicy,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";

test("a trial changes matching rules and menu together, never pins or the offline baseline", () => {
	const from = "claudeAgent/claude-opus-5-6",
		to = "claudeAgent/claude-opus-5-7";
	const policy = parseRoutingPolicy(
		JSON.stringify({
			version: 1,
			nearLimitPercent: 10,
			signalMaxAgeMs: 60000,
			budgetFiles: {},
			tools: {
				t3: {
					strengths: "Coding",
					menu: [
						{ model: from, difficulty: "hard", options: { effort: "high" } },
					],
				},
			},
			rules: [
				{
					name: "default",
					tags: [],
					sizes: [],
					risks: [],
					routes: [
						{
							executor: "t3",
							model: from,
							tier: "hard",
							options: { effort: "high" },
						},
					],
				},
			],
		}),
	);
	const item = {
		id: "00000001-1111-4111-8111-111111111111",
		riskLevel: "low",
		metadata: {},
	} as const;
	const until = Date.now() + 60000;
	setUpgrades(policy, [{ from, to, stage: "trial" }], [from, to], until);
	const trial = policyForWork(policy, item);
	expect(trial.rules[0]?.routes[0]).toMatchObject({
		model: to,
		tier: "hard",
		options: { effort: "high" },
	});
	expect(trial.tools?.t3?.menu?.[0]).toMatchObject({
		model: to,
		difficulty: "hard",
		options: { effort: "high" },
	});
	expect(policyForWork(policy, { ...item, riskLevel: "high" })).toBe(policy);
	expect(
		policyForWork(policy, {
			...item,
			metadata: { laneDispatch: { executor: "t3", model: from } },
		}),
	).toBe(policy);
	expect(policy.rules[0]?.routes[0]?.model).toBe(from);
	setUpgrades(policy, [{ from, to, stage: "promoted" }], [to], until);
	expect(policyForWork(policy, item)).toBe(policy);
	setUpgrades(policy, [{ from, to, stage: "held" }], [from, to], until);
	expect(policyForWork(policy, item)).toBe(policy);
});

test.each(["organization revision", "routing file"] as const)(
	"keeps discovered routes after a new %s without probing again",
	async (source) => {
		const directory = mkdtempSync(join(tmpdir(), "tedix-placement-"));
		try {
			const path = join(directory, "lane-routing.json");
			const routing: Omit<RoutingPolicy, "budgetFiles"> = {
				version: 1,
				nearLimitPercent: 10,
				signalMaxAgeMs: 60_000,
				rules: [
					{
						name: "default",
						tags: [],
						sizes: [],
						risks: [],
						routes: [
							{ executor: "t3", model: "opencode/primary/example-model" },
							{ executor: "opencode", model: "primary/example-model" },
						],
					},
				],
			};
			writeFileSync(path, JSON.stringify({ ...routing, budgetFiles: {} }));
			let revision = 1;
			const modelCatalog = mock(async () => [
				{ provider: "alternate", models: ["example-model"] },
			]);
			const placement = new RunnerPlacement(
				directory,
				{
					executor: "any-local",
					coordinated: false,
					acceptProposed: false,
					repo: directory,
					scope: [],
					install: false,
					once: false,
					...(source === "routing file" ? { routingConfig: path } : {}),
				},
				() => {},
				async () => ({
					current:
						source === "organization revision"
							? {
									revision,
									updatedAt: "2026-01-01T00:00:00Z",
									updatedBy: "owner",
									policy: { routing, runners: ["t3", "opencode"] },
								}
							: null,
				}),
				{ modelCatalog },
				Object.fromEntries(
					localExecutors.map((executor) => [executor, { available: true }]),
				) as Record<LocalExecutor, ExecutorAvailability>,
				() => ({ available: false }),
			);
			await placement.refresh();
			placement.updateProviders([
				{
					id: "opencode",
					available: true,
					models: [{ id: "alternate/example-model" }],
					headroom: () => undefined,
				},
			]);
			await placement.readModelCatalog("opencode");
			routing.nearLimitPercent = 20;
			if (source === "organization revision") {
				revision++;
				await placement.refresh();
				const cached = parseRoutingPolicy(readFileSync(path, "utf8"));
				expect(cached.nearLimitPercent).toBe(20);
				expect(cached.rules[0]!.routes).toEqual(routing.rules[0]!.routes);
			} else {
				writeFileSync(path, JSON.stringify({ ...routing, budgetFiles: {} }));
				placement.reload();
			}

			expect(placement.policy.nearLimitPercent).toBe(20);
			expect(placement.policy.rules[0]!.routes).toEqual([
				{ executor: "t3", model: "opencode/primary/example-model" },
				{ executor: "t3", model: "opencode/alternate/example-model" },
				{ executor: "opencode", model: "primary/example-model" },
				{ executor: "opencode", model: "alternate/example-model" },
			]);
			expect(modelCatalog).toHaveBeenCalledTimes(1);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("only a fresh supervisor check for this runner replaces a poll, and a new revision wakes it between passes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-policy-"));
	const env = { TEDIX_CONFIG_DIR: dir };
	try {
		let revision = 1;
		const read = mock(async () => ({
			current: {
				revision,
				updatedAt: "2026-01-01T00:00:00Z",
				updatedBy: "owner",
				policy: {
					runners: ["opencode"],
					routing: {
						version: 1,
						nearLimitPercent: 10,
						signalMaxAgeMs: 60000,
						rules: [
							{
								name: "default",
								tags: [],
								sizes: [],
								risks: [],
								routes: [{ executor: "opencode" }],
							},
						],
					},
				},
			},
		}));
		const placement = new RunnerPlacement(
			dir,
			{
				executor: "any-local",
				coordinated: false,
				acceptProposed: false,
				repo: dir,
				scope: ["--workspace", "example", "--organization", "org_example"],
				install: false,
				once: false,
			},
			() => {},
			read,
			{ modelCatalog: async () => [] },
			Object.fromEntries(
				localExecutors.map((e) => [e, { available: true }]),
			) as Record<LocalExecutor, ExecutorAvailability>,
			() => ({ available: false }),
		);
		const report = (organization = "org_example", age = 0) =>
			recordDutyStatus(
				env,
				{
					id: basename(dir),
					kind: "service",
					workspace: "example",
					organization,
					executor: "any-local",
				},
				{
					state: "running",
					policyCheck: {
						revision,
						checkedAt: new Date(Date.now() - age).toISOString(),
					},
				},
				Date.now(),
			);
		report();
		await placement.checkPolicy(env);
		await placement.checkPolicy(env);
		expect(read).toHaveBeenCalledTimes(1);
		report("org_other");
		await placement.checkPolicy(env);
		report("org_example", 41000);
		await placement.checkPolicy(env);
		expect(read).toHaveBeenCalledTimes(3);
		revision++;
		report();
		await placement.checkPolicy(env, true);
		expect(placement.organizationPolicy?.revision).toBe(2);
		await placement.refresh();
		expect(read).toHaveBeenCalledTimes(5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
