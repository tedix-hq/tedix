import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workAttemptOutcomes } from "../../schema/work-items";
import {
	settleWorkItemAttempt,
	startWorkItemAttempt,
	sweepElapsedWorkAttempts,
} from "./attempts";
import {
	listWorkAttemptSettings,
	readRunnerUsage,
	summarizeRoutingOutcomes,
	summarizeWorkAttemptOutcomes,
} from "./attempt-outcomes";
import { allocateSubscriptionCosts } from "./subscription-costs";

const NOW = "2026-10-01T12:00:00.000Z";
const CONTRACT = JSON.stringify({
	version: 1,
	doneLooksLike: "Done when the named outcome is delivered",
});

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture'),('other','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org','Worker','worker'),('other-worker','other','Other worker','other-worker'); INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role) VALUES ('approver','org','approver','approver','approver@example.test','admin')",
	);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

function seed(
	sqlite: DatabaseSync,
	id: string,
	options: {
		orgId?: string;
		executorId?: string;
		workKind?: string;
		riskLevel?: string;
		projectId?: string;
		metadata?: string;
		admissions?: string[];
		admissionWindow?: { decidedAt: string; expiresAt: string };
	} = {},
) {
	const orgId = options.orgId ?? "org";
	sqlite
		.prepare(
			`INSERT INTO work_items
			 (id,org_id,title,disposition,work_kind,risk_level,project_id,acceptance_contract,accountable_owner_type,accountable_owner_id,metadata,created_at,accepted_at,work_class,objective_id,admission_spec_revision)
			 VALUES (?, ?, ?, 'accepted', ?, ?, ?, ?, 'system', 'test', ?, ?, ?, 'objective', 'objective', 'test-revision')`,
		)
		.run(
			id,
			orgId,
			id,
			options.workKind ?? "coding",
			options.riskLevel ?? "medium",
			options.projectId ?? null,
			CONTRACT,
			options.metadata ?? "{}",
			NOW,
			NOW,
		);
	if (options.riskLevel === "high") {
		sqlite
			.prepare(
				"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at) VALUES(?,?,?,1,'risk:high','admission','{}','system','tedix','user','approver','pending','Reviewed','2099-01-01T00:00:00.000Z',?)",
			)
			.run(`approval-${id}`, orgId, id, NOW);
		sqlite
			.prepare(
				"INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES(?,?,2,'approved','user','approver','Reviewed',?)",
			)
			.run(`decision-${id}`, `approval-${id}`, NOW);
	}
	for (const admission of options.admissions ?? ["a1"]) {
		sqlite
			.prepare(
				`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES (?, ?, ?, 1, 'test-revision', 'tedi', ?, 'admitted', ?, ?, ?)`,
			)
			.run(
				`admission-${id}-${admission}`,
				orgId,
				id,
				options.executorId ?? "worker",
				options.admissionWindow?.decidedAt ?? NOW,
				options.admissionWindow?.expiresAt ?? "2099-01-01T00:00:00.000Z",
				NOW,
			);
	}
}

function start(
	db: ReturnType<typeof createDbQueryClient>,
	workItemId: string,
	admission: string,
	startedAt: string,
) {
	return startWorkItemAttempt(db, {
		orgId: "org",
		workItemId,
		admissionId: `admission-${workItemId}-${admission}`,
		executor: { type: "tedi", id: "worker" },
		startedAt,
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
}

describe("attempt outcome records", () => {
	it("groups settled Attempt metrics without turning unpriced runs into free runs or reading another tenant", async () => {
		const { sqlite, db } = fixture();
		for (const [id, orgId, costBasis, estimatedCostUsd] of [
			["priced", "org", "metered_rate", 0],
			["unpriced", "org", "unknown", 40],
			["foreign", "other", "metered_rate", 12],
		] as const) {
			const executorId = orgId === "org" ? "worker" : "other-worker";
			seed(sqlite, id, { orgId, executorId });
			const started = await startWorkItemAttempt(db, {
				orgId,
				workItemId: id,
				admissionId: `admission-${id}-a1`,
				executor: { type: "tedi", id: executorId },
				startedAt: NOW,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId: id,
				attemptId: started.attempt.id,
				executor: { type: "tedi", id: executorId },
				outcome: "succeeded",
				settledAt: "2026-10-01T12:15:00.000Z",
				metadata: {
					runnerMetrics: {
						harness: "codex",
						modelId: "test-model",
						costBasis,
						estimatedCostUsd,
						usage: { input: 8, cached: 3, output: 2, reasoning: 1 },
					},
				},
			});
		}
		const read = await readRunnerUsage(db, {
			orgId: "org",
			from: NOW,
			to: "2026-10-01T13:00:00.000Z",
			hourly: true,
		});
		expect(read.groups).toHaveLength(2);
		expect(read.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					bucket: "2026-10-01T12",
					costUsd: 0,
					input: 8,
					output: 2,
					cached: 3,
					runs: 1,
				}),
				expect.objectContaining({
					bucket: "2026-10-01T12",
					costUsd: null,
					basis: null,
					runs: 1,
				}),
			]),
		);
		expect(read.unpriced.map((row) => row.workItemId)).toEqual(["unpriced"]);
	});

	it("shares each weekly increase once across native and hosted runs by token count", async () => {
		const { sqlite, db } = fixture();
		const midnight = Date.parse("2026-10-02T00:00:00.000Z");
		const at = (minute: number) => midnight + minute * 60_000;
		const iso = (minute: number) => new Date(at(minute)).toISOString();
		const weekly = {
			window: "Weekly",
			windowMinutes: 10_080,
			monthlyPriceUsd: 200,
			resetAt: at(24 * 60),
		};
		const observation = (afterAt: number, after: number) => ({
			...weekly,
			before: 11,
			beforeAt: at(0),
			after,
			afterAt: at(afterAt),
		});
		for (const [id, harness, provider, end, tokens, subscription] of [
			["native", "codex", "openai", 2, 100, null],
			["hosted-first", "thread-host", "codex", 3, 200, observation(4, 12)],
			["hosted-overlap", "thread-host", "codex", 4, 300, observation(5, 12)],
			[
				"hosted-next-step",
				"thread-host",
				"codex",
				66,
				400,
				observation(67, 26),
			],
			[
				"hosted-flat-tail",
				"thread-host",
				"codex",
				68,
				900,
				observation(69, 26),
			],
			["claude", "claude-code", "anthropic", 2, 500, observation(3, 18)],
		] as const) {
			seed(sqlite, id);
			const startMinute = Math.max(-2, end - 5);
			const { attempt } = await start(db, id, "a1", iso(startMinute));
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				settledAt: iso(end + 1),
				metadata: {
					routing: { modelProvider: provider },
					runnerTelemetry: { finishedAt: iso(end) },
					runnerMetrics: {
						harness,
						costBasis: "subscription_share",
						estimatedCostUsd: 1,
						subscription,
						usage: { input: tokens, output: 0 },
						planUsageAtStart: {
							source: "app-server",
							observedAt: at(-3),
							windows: [
								{
									name: "Secondary",
									durationMinutes: 10_080,
									resetAt: weekly.resetAt,
									usedPercent: 11,
								},
							],
						},
					},
				},
			});
		}
		for (const hourly of [true, false]) {
			const { groups, unpriced, planMovement } = await readRunnerUsage(db, {
				orgId: "org",
				from: iso(-3),
				to: iso(120),
				hourly,
			});
			const priced = groups.filter(
				(group) => group.basis === "subscription_share",
			);
			const native = priced.find((group) => group.harness === "codex")!;
			const hosted = priced.filter((group) => group.harness === "thread-host");
			const hostedCost = hosted.reduce((sum, group) => sum + group.costUsd!, 0);
			const hostedTokens = hosted.reduce((sum, group) => sum + group.input!, 0);
			expect(native.costUsd! + hostedCost).toBeCloseTo(7);
			const openai = planMovement.find((row) => row.provider === "openai");
			expect(openai).toMatchObject({
				observedPercent: 15,
				recordedAttemptCostUsd: 4,
				unpricedAttempts: 0,
			});
			expect(openai?.unexplainedUsd).toBeCloseTo(3);
			expect(
				priced.every(({ bucket }) => bucket.startsWith("2026-10-02")),
			).toBe(true);
			expect(hostedTokens).toBe(900);
			expect(hostedCost / hostedTokens).toBeCloseTo(
				native.costUsd! / native.input!,
				12,
			);
			expect(
				priced.find((group) => group.harness === "claude-code")?.costUsd,
			).toBeCloseTo(3.266667);
			expect(unpriced.map((row) => row.workItemId)).toEqual([
				"hosted-flat-tail",
			]);
			expect(groups.reduce((sum, group) => sum + group.runs, 0)).toBe(6);
		}
	});

	it("reports plan movement that follows an unchanged reading inside the period", () => {
		const at = (hour: number) =>
			Date.parse("2026-12-04T00:00:00.000Z") + hour * 3_600_000;
		const run = (
			id: string,
			beforeAt: number,
			afterAt: number,
			after: number,
		) => ({
			attemptId: id,
			harness: "codex",
			model: null,
			provider: "openai",
			finishedAt: new Date(afterAt).toISOString(),
			turnFinishedAt: null,
			input: 100,
			output: 0,
			settledCostUsd: 1,
			launch: null,
			reading: {
				window: "Weekly",
				windowMinutes: 10_080,
				monthlyPriceUsd: 200,
				resetAt: at(72),
				before: 10,
				beforeAt,
				after,
				afterAt,
			},
		});
		const { planMovement } = allocateSubscriptionCosts(
			[run("flat", at(9), at(12), 10), run("step", at(12), at(13), 11)],
			new Date(at(11)).toISOString(),
			new Date(at(14)).toISOString(),
			undefined,
		);
		expect(planMovement).toEqual([
			expect.objectContaining({
				from: at(12),
				to: at(13),
				observedPercent: 1,
				recordedAttemptCostUsd: 1,
			}),
		]);
	});

	it("prices Claude's shared weekly movement from launch readings with drifting resets", async () => {
		const { sqlite, db } = fixture();
		const from = "2026-12-04T09:13:00.000Z";
		const to = "2026-12-04T23:49:00.000Z";
		const reset = Date.parse("2026-12-07T04:00:00.000Z");
		const weekly = {
			basis: "subscription_share",
			windowMinutes: 10_080,
			monthlyPriceUsd: 200,
		} as const;
		for (const [
			id,
			harness,
			provider,
			startAt,
			finishedAt,
			input,
			usedPercent,
			drift,
		] of [
			[
				"native",
				"claude-code",
				"anthropic",
				from,
				"2026-12-04T11:00:00.000Z",
				100,
				58,
				-401,
			],
			[
				"hosted",
				"thread-host",
				"claudeAgent",
				"2026-12-04T16:00:00.000Z",
				"2026-12-04T21:59:00.000Z",
				300,
				58,
				57,
			],
			[
				"observer",
				"thread-host",
				"claudeAgent",
				"2026-12-04T22:10:00.000Z",
				"2026-12-04T22:11:00.000Z",
				0,
				65,
				495,
			],
		] as const) {
			seed(sqlite, id);
			const { attempt } = await start(db, id, "a1", startAt);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				settledAt: finishedAt,
				metadata: {
					routing: { modelProvider: provider },
					runnerTelemetry: { finishedAt },
					runnerMetrics: {
						harness,
						costBasis: "subscription_share",
						subscription: null,
						usage: { input, output: 0 },
						planUsageAtStart: {
							source: "fixture",
							plan: "Example subscription",
							observedAt: Date.parse(startAt),
							windows: [
								{
									name: "Weekly",
									durationMinutes: 10_080,
									resetAt: reset + drift,
									usedPercent,
								},
								{
									name: "Weekly · Fable",
									durationMinutes: 10_080,
									resetAt: reset + drift,
									usedPercent: 8,
								},
							],
						},
					},
				},
			});
		}

		const { groups, unpriced } = await readRunnerUsage(db, {
			orgId: "org",
			from,
			to,
			hourly: false,
			attemptPricing: {
				"claude-code": weekly,
				"thread-host/claudeAgent": weekly,
			},
		});
		const priced = groups.filter(
			(group) => group.basis === "subscription_share",
		);
		expect(priced).toHaveLength(2);
		for (const group of priced) {
			expect(group).toMatchObject({
				bucket: "2026-12-04",
				runs: 1,
			});
			expect(group.costUsd).toBeCloseTo(
				group.harness === "claude-code" ? 0.816667 : 2.45,
				6,
			);
		}
		expect(unpriced.map((row) => row.workItemId)).toEqual(["observer"]);
	});

	it.each([
		["Codex only", false],
		["native and hosted runs", true],
	] as const)(
		"keeps the previous quota reading and charges only the in-report movement for %s",
		async (_label, includeHosted) => {
			const { sqlite, db } = fixture();
			const midnight = Date.parse("2026-10-02T00:00:00.000Z");
			const at = (minute: number) => midnight + minute * 60_000;
			const iso = (minute: number) => new Date(at(minute)).toISOString();
			const beforeMidnight = {
				before: 7,
				after: 12,
				beforeAt: -15,
				afterAt: -5,
			};
			const afterMidnight = { before: 27, after: 27, beforeAt: 3, afterAt: 4 };
			for (const [harness, begin, end, reading] of [
				["previous", -15, -6, beforeMidnight],
				["codex", -2, 1, afterMidnight],
				["thread-host", 0, 2, afterMidnight],
			] as const) {
				if (harness === "thread-host" && !includeHosted) continue;
				seed(sqlite, harness);
				const { attempt } = await start(db, harness, "a1", iso(begin));
				await settleWorkItemAttempt(db, {
					orgId: "org",
					workItemId: harness,
					attemptId: attempt.id,
					executor: { type: "tedi", id: "worker" },
					outcome: "succeeded",
					settledAt: iso(reading.afterAt + 1),
					metadata: {
						routing: {
							modelProvider: harness === "thread-host" ? "codex" : "openai",
						},
						runnerTelemetry: { finishedAt: iso(end) },
						runnerMetrics: {
							harness,
							costBasis: "subscription_share",
							usage: { input: 100, output: 0 },
							subscription: {
								window: "Weekly",
								windowMinutes: 10_080,
								monthlyPriceUsd: 200,
								resetAt: at(24 * 60),
								...reading,
								beforeAt: at(reading.beforeAt),
								afterAt: at(reading.afterAt),
							},
						},
					},
				});
			}

			const { groups, unpriced } = await readRunnerUsage(db, {
				orgId: "org",
				from: iso(0),
				to: iso(60),
				hourly: false,
			});
			const harnesses = includeHosted ? ["codex", "thread-host"] : ["codex"];
			expect(groups.map(({ harness }) => harness).sort()).toEqual(harnesses);
			for (const group of groups) {
				expect(group).toMatchObject({
					bucket: "2026-10-02",
					basis: "subscription_share",
					input: 100,
				});
				expect(group.costUsd).toBeCloseTo(7 / harnesses.length);
			}
			expect(unpriced).toEqual([]);
		},
	);

	it("settle writes one row with task features, settings, usage and result", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", {
			workKind: "coding",
			riskLevel: "high",
			projectId: "project",
			metadata: JSON.stringify({
				size: "m",
				tags: ["ui", "api"],
				complexity: "hard",
				routingRisk: "high",
				labelReason: "Requires changes to payment permissions.",
			}),
		});
		const started = await start(db, "work", "a1", NOW);
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: started.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			costMicros: 400_000,
			settledAt: "2026-10-01T13:00:00.000Z",
			metadata: {
				dispatchVersion: 3,
				routing: {
					executor: "devin",
					configuredModel: "model-pinned",
					effort: "high",
					clef: { model: "model-pinned" },
				},
				runnerMetrics: {
					harness: "devin",
					modelId: "model-served",
					tokensIn: 1200,
					tokensOut: 340,
					usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
					costBasis: "metered_rate",
					estimatedCostUsd: 0.5,
					rateVersionIds: ["rate-1"],
				},
				runnerTelemetry: {
					executor: "devin",
					model: "model-telemetry",
					reasoningEffort: "low",
					tools: { read_file: 6, run_command: 2 },
					usageSamples: [
						{
							model: "model-served",
							input: 1200,
							cached: 250,
							output: 340,
							reasoning: 50,
							cacheWrite: 120,
						},
					],
				},
			},
		});
		expect(settled.attempt.outcome).toBe("succeeded");
		const rows = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.attemptId, started.attempt.id));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: "org",
			workItemId: "work",
			attemptId: started.attempt.id,
			admissionId: "admission-work-a1",
			attemptNumber: 1,
			workKind: "coding",
			riskLevel: "high",
			projectId: "project",
			size: "m",
			tags: ["ui", "api"],
			workItemVersion: 3,
			executorType: "tedi",
			executorId: "worker",
			tool: "devin",
			model: "model-served",
			effort: "high",
			decider: "clef",
			tokensIn: 1200,
			tokensOut: 340,
			costMicros: 400_000,
			estimatedCostUsd: 0.5,
			startedAt: NOW,
			finishedAt: "2026-10-01T13:00:00.000Z",
			wallTimeMs: 3_600_000,
			outcome: "succeeded",
			reworkedAt: null,
		});
		expect(rows[0]?.metadata).toMatchObject({
			routing: { executor: "devin" },
			costBasis: "metered_rate",
			usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
			cachedTokens: 250,
			reasoningTokens: 50,
			cacheWriteTokens: 120,
			tools: { read_file: 6, run_command: 2 },
			workLabels: {
				complexity: "hard",
				risk: "high",
				reason: "Requires changes to payment permissions.",
				priority: "normal",
			},
		});
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			reportedCostUsd: 0.4,
			usage: { input: 1200, cached: 250, output: 340, reasoning: 50 },
			cachedTokens: 250,
			reasoningTokens: 50,
			cacheWriteTokens: 120,
			tools: { read_file: 6, run_command: 2 },
		});
	});

	it("a later admitted Attempt stamps reworked on the item's earlier rows", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", { admissions: ["a1", "a2"] });
		seed(sqlite, "other-work");
		const first = await start(db, "work", "a1", NOW);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: first.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "failed",
			settledAt: "2026-10-01T13:00:00.000Z",
		});
		const second = await start(db, "work", "a2", "2026-10-01T14:00:00.000Z");
		const rows = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.orgId, "org"));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.reworkedAt).toBe("2026-10-01T14:00:00.000Z");
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: second.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: "2026-10-01T15:00:00.000Z",
		});
		const settled = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.orgId, "org"));
		expect(settled).toHaveLength(2);
		expect(
			settled.find((row) => row.attemptId === second.attempt.id)?.reworkedAt,
		).toBeNull();
	});

	it("the expiry sweep writes an expired row carrying committed spend", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", {
			admissions: ["a1"],
			admissionWindow: {
				decidedAt: "2026-10-01T10:00:00.000Z",
				expiresAt: "2026-10-01T11:00:00.000Z",
			},
		});
		sqlite.exec(`INSERT INTO work_budget_envelopes
			(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at)
			VALUES ('envelope','org','organization','org',10000000,2000000,'2026-10-01T09:00:00.000Z');
		INSERT INTO work_budget_reservations
			(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at)
			VALUES ('budget-1','org','admission-work-a1','work','envelope',1,2000000,'active','2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z');
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES ('attempt-old','admission-work-a1','work','org','tedi','worker','running',1,'2026-10-01T10:00:00.000Z','2026-10-01T10:30:00.000Z','2026-10-01T11:00:00.000Z','{}');
		UPDATE work_budget_reservations SET consumed_micros=1200, version=2 WHERE id='budget-1';`);
		const swept = await sweepElapsedWorkAttempts(db, {
			now: "2026-10-01T12:00:00.000Z",
		});
		expect(swept.expired).toBe(1);
		const rows = await db.select().from(workAttemptOutcomes);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			attemptId: "attempt-old",
			outcome: "expired",
			finishedAt: "2026-10-01T12:00:00.000Z",
			costMicros: 1200,
			wallTimeMs: 7_200_000,
			tool: "tedi",
		});
	});

	it("summarizes win rate, cost and time per kind x (tool, model, effort)", async () => {
		const { sqlite, db } = fixture();
		// Seed settled history directly instead of replaying each lifecycle.
		sqlite.exec(
			"DROP TRIGGER work_attempt_admission_insert_guard; DROP TRIGGER work_interaction_insert_guard",
		);
		sqlite.exec(`INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES
			('w1','org','w1','${NOW}','test'),('w2','org','w2','${NOW}','test'),('w3','org','w3','${NOW}','test'),('w4','other','w4','${NOW}','test');
		INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,outcome,finished_at,metadata) VALUES
			('a1','w1','org','tedi','w','finished',1,'${NOW}','${NOW}','succeeded','${NOW}','{}'),
			('a2','w1','org','tedi','w','finished',2,'${NOW}','${NOW}','succeeded','${NOW}','{}'),
			('a3','w2','org','tedi','w','failed',1,'${NOW}','${NOW}','failed','${NOW}','{"agentTurnStarted":false}'),
			('a4','w3','org','tedi','w','finished',1,'${NOW}','${NOW}','succeeded','${NOW}','{}'),
			('a5','w4','other','tedi','w','finished',1,'${NOW}','${NOW}','succeeded','${NOW}','{}');
		INSERT INTO work_attempt_outcomes
			(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,executor_type,executor_id,tool,model,effort,decider,cost_micros,tokens_in,tokens_out,started_at,finished_at,wall_time_ms,outcome,reworked_at)
			VALUES
			('r1','org','w1','a1',1,'coding','low','tedi','w','devin','m1','high','clef',1000000,10,5,'2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z',3600000,'succeeded','2026-10-01T12:00:00.000Z'),
			('r2','org','w1','a2',2,'coding','low','tedi','w','devin','m1','high','clef',2000000,20,8,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',1800000,'succeeded',NULL),
			('r3','org','w2','a3',1,'coding','low','tedi','w','devin','m1','high','rules',3000000,30,9,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',600000,'failed',NULL),
			('r4','org','w3','a4',1,'research','low','tedi','w','codex','m2',NULL,NULL,NULL,NULL,NULL,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',300000,'landed_unverified',NULL),
			('r5','other','w4','a5',1,'coding','low','tedi','w','devin','m1','high','rules',9000000,90,9,'2026-10-01T12:00:00.000Z','2026-10-01T13:00:00.000Z',600000,'succeeded',NULL);
		INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,created_at,resolved_at)
			VALUES
			('q1','org','w1','question','resolved','Test','Test','tedi','w','user','2026-10-01T10:55:00.000Z','2026-10-01T11:05:00.000Z'),
			('q2','org','w1','input','resolved','Test','Test','tedi','w','user','2026-10-01T12:05:00.000Z','2026-10-01T12:10:00.000Z'),
			('q3','org','w1','question','resolved','Test','Test','tedi','w','user','2026-10-01T11:00:00.000Z','2026-10-01T11:05:00.000Z'),
			('q4','org','w1','question','open','Test','Test','tedi','w','user','2026-10-01T12:02:00.000Z',NULL);`);
		const summary = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			includeReportMetrics: true,
		});
		expect(summary.rows).toHaveLength(2);
		const coding = summary.rows.find((row) => row.workKind === "coding")!;
		expect(coding).toMatchObject({
			tool: "devin",
			model: "m1",
			effort: "high",
			attempts: 3,
			succeeded: 2,
			failed: 1,
			reworked: 1,
			decidedByClef: 2,
			decidedByRules: 1,
			decidedByExplore: 0,
			tokensIn: 60,
			tokensOut: 22,
			costMicros: 6_000_000,
			successRate: 2 / 3,
			landedRate: 2 / 3,
			reworkRate: 1 / 3,
			costPerSuccessMicros: 1_500_000,
			timePerSuccessMs: 2_700_000,
			roundsPerSuccess: 1.5,
			pricedAttempts: 3,
			personWaitSamples: 2,
			averagePersonWaitSeconds: 450,
		});
		const research = summary.rows.find((row) => row.workKind === "research")!;
		expect(research).toMatchObject({
			attempts: 1,
			succeeded: 0,
			landedUnverified: 1,
			successRate: 0,
			landedRate: 1,
			costPerSuccessMicros: null,
			timePerSuccessMs: null,
			roundsPerSuccess: null,
			pricedAttempts: 0,
			personWaitSamples: 0,
			averagePersonWaitSeconds: null,
		});
		const filtered = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			workKind: "research",
		});
		expect(filtered.rows.map((row) => row.workKind)).toEqual(["research"]);
		const withoutInfrastructure = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			workKind: "coding",
			excludeInfrastructure: true,
		});
		expect(withoutInfrastructure.rows).toMatchObject([
			{ attempts: 2, succeeded: 2, failed: 0, successRate: 1 },
		]);
	});

	it("filters by tool, task shape, start window, policy revision and headroom", async () => {
		const { sqlite, db } = fixture();
		// Seed settled history directly instead of replaying each lifecycle.
		sqlite.exec(
			"DROP TRIGGER work_attempt_admission_insert_guard; DROP TRIGGER work_interaction_insert_guard",
		);
		sqlite.exec(`INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES
			('w1','org','w1','${NOW}','test'),('w2','org','w2','${NOW}','test');
		INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,outcome,finished_at) VALUES
			('a1','w1','org','tedi','w','finished',1,'2026-10-01T10:00:00.000Z','${NOW}','succeeded','${NOW}'),
			('a2','w1','org','tedi','w','finished',2,'2026-10-02T10:00:00.000Z','${NOW}','succeeded','${NOW}'),
			('a3','w2','org','tedi','w','finished',1,'2026-10-02T10:00:00.000Z','${NOW}','succeeded','${NOW}'),
			('a4','w2','org','tedi','w','finished',2,'2026-10-02T10:00:00.000Z','${NOW}','succeeded','${NOW}');
		INSERT INTO work_attempt_outcomes
			(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,size,executor_type,executor_id,tool,model,effort,started_at,finished_at,wall_time_ms,outcome,metadata)
			VALUES
			('r1','org','w1','a1',1,'coding','low','m','tedi','w','devin','m1','high','2026-10-01T10:00:00.000Z','2026-10-01T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":7,"headroom":15}}'),
			('r2','org','w1','a2',2,'coding','low','m','tedi','w','devin','m1','high','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":8,"headroom":30}}'),
			('r3','org','w2','a3',1,'coding','low','m','tedi','w','codex','m2','low','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'failed','{"routing":{"policyRevision":7,"headroom":5}}'),
			('r4','org','w2','a4',2,'research','high','l','tedi','w','devin','m1','high','2026-10-02T10:00:00.000Z','2026-10-02T11:00:00.000Z',3600000,'succeeded','{"routing":{"policyRevision":7}}');`);
		const tools = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			tools: ["devin"],
		});
		expect(tools.rows).toHaveLength(2);
		expect(tools.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 2],
			["devin", 1],
		]);
		const shaped = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			riskLevel: "low",
			size: "m",
		});
		expect(shaped.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 2],
			["codex", 1],
		]);
		const window = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			startedSince: "2026-10-02T00:00:00.000Z",
		});
		expect(window.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(3);
		const revision = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			policyRevision: 7,
		});
		expect(revision.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(3);
		const lowHeadroom = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			headroomAtMost: 20,
		});
		expect(lowHeadroom.rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(
			2,
		);
		const highHeadroom = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			headroomAbove: 20,
		});
		expect(highHeadroom.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["devin", 1],
		]);
		const combined = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			policyRevision: 7,
			headroomAtMost: 20,
		});
		expect(combined.rows.map((row) => [row.tool, row.attempts])).toEqual([
			["codex", 1],
			["devin", 1],
		]);
		sqlite.exec(`UPDATE work_attempt_outcomes SET reworked_at='2026-10-02T10:00:00.000Z',
			metadata=json_set(metadata,'$.routing.providerKey','opencode/azure') WHERE id='r1';
			UPDATE work_attempt_outcomes SET metadata=json_set(metadata,'$.routing.providerKey','opencode-team/azure',
				'$.costBasis','metered_rate','$.actualCostMicros',2000000) WHERE id='r2'`);
		const providers = await summarizeRoutingOutcomes(db, {
			orgId: "org",
			workKind: "coding",
			riskLevel: "low",
			size: "m",
			since: "2026-10-01T10:00:00.000Z",
			until: "2026-10-02T11:00:00.000Z",
			recentSince: NOW,
			olderWeight: 0.5,
		});
		expect(providers).toHaveLength(3);
		expect(providers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					provider: null,
					attempts: 1,
					weightedVerified: 0,
				}),
				expect.objectContaining({
					provider: "opencode-team/azure",
					attempts: 1,
					weightedAttempts: 1,
					weightedVerified: 1,
					pricedAttempts: 1,
					costMicros: 2_000_000,
				}),
				expect.objectContaining({
					provider: "opencode/azure",
					attempts: 1,
					weightedAttempts: 0.5,
					weightedVerified: 0,
					pricedAttempts: 0,
				}),
			]),
		);
		expect(
			(
				await listWorkAttemptSettings(db, {
					orgId: "org",
					workItemId: "w1",
					latestOnly: true,
				})
			)[0],
		).toMatchObject({ provider: "opencode-team/azure" });
		// An Attempt saved without its ladder rung takes it from the Clef
		// decision it recorded, so the ladder does not repeat that rung. A Jev
		// decision's scoring rung is not what the Attempt ran on.
		sqlite.exec(`INSERT INTO routing_decisions
			(id,organization_id,mode,mode_source,status,offered,model,latency_ms,decider,detail,created_at) VALUES
			('clef-pick','org','adaptive','default','ok','[]','clef/score-v1',1,'Clef','{"scoring":{"rung":"reviewer"}}','${NOW}'),
			('jev-pick','org','adaptive','default','ok','[]','jev',1,'Jev','{"scoring":{"rung":"split"}}','${NOW}');
			UPDATE work_attempt_outcomes SET metadata=json_set(metadata,'$.routing.decisionId','clef-pick') WHERE id='r2';
			UPDATE work_attempt_outcomes SET metadata=json_set(metadata,'$.routing.decisionId','jev-pick') WHERE id='r1'`);
		expect(
			(
				await listWorkAttemptSettings(db, {
					orgId: "org",
					workItemId: "w1",
					latestOnly: false,
				})
			).map((row) => row.rung),
		).toEqual(["reviewer", null]);
	});
});
