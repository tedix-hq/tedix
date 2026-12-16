import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workAttemptOutcomes } from "../../schema/work-items";
import { listWorkItemAttempts } from "./attempt-reads";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { recordExpiredAttemptCost } from "./expired-attempt-cost";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";
import { readRunnerUsage, sumWorkItemRunCosts } from "./work-cost-queries";
import { summarizeRoutingOutcomes } from "./routing-outcome-summaries";

const NOW = "2026-10-01T12:00:00.000Z";
const CONTRACT = JSON.stringify({
	version: 1,
	doneLooksLike: "Done when the named outcome is delivered",
});

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture'),('other','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org','Worker','worker'),('other-worker','other','Other worker','other-worker'); INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role) VALUES ('approver','org','approver','approver','approver@example.test','admin'); INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('alpha','org','ALPHA','Alpha','2026-10-01T00:00:00.000Z')",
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
	runId?: string,
) {
	return startWorkItemAttempt(db, {
		priceRunnerSample: async () => null,
		orgId: "org",
		workItemId,
		admissionId: `admission-${workItemId}-${admission}`,
		executor: { type: "tedi", id: "worker" },
		runId,
		startedAt,
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
}

describe("attempt outcome records", () => {
	it("counts each completed item once and includes its earlier retries in the project cost", async () => {
		const { sqlite, db } = fixture();
		const since = "2026-10-02T00:00:00.000Z";
		const until = "2026-10-03T00:00:00.000Z";
		const completedAt = "2026-10-02T12:00:00.000Z";
		const complete = sqlite.prepare(
			"UPDATE work_items SET disposition = 'completed', completed_at = ? WHERE id = ?",
		);
		const addAttempt = sqlite.prepare(
			`INSERT INTO work_attempt_outcomes
			 (id, org_id, work_item_id, attempt_id, attempt_number, work_kind, risk_level, executor_type, executor_id, started_at, finished_at, outcome, cost_micros)
			 VALUES (?, 'org', ?, ?, ?, 'coding', 'medium', 'tedi', 'worker', ?, ?, ?, ?)`,
		);
		for (const [id, projectId, completion] of [
			["retried", "alpha", completedAt],
			["first-try", "alpha", completedAt],
			["still-open", "alpha", null],
			["previous-period", "alpha", NOW],
			["unpriced", null, completedAt],
		] as const) {
			seed(sqlite, id, { projectId: projectId ?? undefined });
			if (completion) complete.run(completion, id);
		}
		for (const [item, number, finishedAt, outcome, cost] of [
			["retried", 1, NOW, "failed", 1_000_000],
			["retried", 2, since, "succeeded", 2_000_000],
			["first-try", 1, since, "succeeded", 4_000_000],
			["still-open", 1, since, "succeeded", 8_000_000],
			["previous-period", 1, NOW, "succeeded", 16_000_000],
			["unpriced", 1, since, "succeeded", null],
		] as const) {
			const id = `${item}-${number}`;
			addAttempt.run(id, item, id, number, NOW, finishedAt, outcome, cost);
		}

		const summary = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			since,
			until,
			includeProjectCosts: true,
		});

		expect(summary.projectCosts).toEqual(
			expect.arrayContaining([
				{ projectId: "alpha", costPerCompletedItemUsd: 3.5 },
				{ projectId: null, costPerCompletedItemUsd: null },
			]),
		);
	});

	it("groups settled Attempt metrics without turning unpriced runs into free runs or reading another tenant", async () => {
		const { sqlite, db } = fixture();
		for (const [id, orgId, costBasis, estimatedCostUsd] of [
			["priced", "org", "metered_rate", 0],
			["unpriced", "org", "unknown", 40],
			["foreign", "other", "metered_rate", 12],
		] as const) {
			const executorId = orgId === "org" ? "worker" : "other-worker";
			seed(sqlite, id, {
				orgId,
				executorId,
				...(id === "unpriced" ? {} : { projectId: "alpha" }),
			});
			const started = await startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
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
		expect(read.unpriced).toMatchObject([
			{ workItemId: "unpriced", reason: "missing_model_or_provider" },
		]);
		expect(read.projects).toEqual([
			{
				projectId: "alpha",
				name: "Alpha",
				runs: 1,
				unpricedRuns: 0,
				costUsd: 0,
			},
			{
				projectId: null,
				name: null,
				runs: 1,
				unpricedRuns: 1,
				costUsd: null,
			},
		]);
	});

	it("uses only exact native run receipts and leaves a partially priced run unpriced", async () => {
		const { sqlite, db } = fixture();
		for (const id of ["complete", "partial", "never-started"]) {
			seed(sqlite, id);
			const { attempt } = await start(db, id, "a1", NOW, `run-${id}`);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "failed",
				settledAt: "2026-10-01T12:15:00.000Z",
				metadata: id === "never-started" ? { agentTurnStarted: false } : {},
			});
		}
		const insert = sqlite.prepare(
			`INSERT INTO tedi_call_costs
			 (id, gateway_log_id, gateway_id, org_id, tedi_id, run_id, work_item_id, snapshot_at, model, input_tokens, output_tokens, estimated_cost_usd, cost_basis, billing_reservation_id)
			 VALUES (?, ?, 'test', ?, ?, ?, ?, ?, 'test-model', 8, 2, ?, ?, ?)`,
		);
		for (const [i, org, tedi, run, item, cost] of [
			[1, "org", "worker", "run-complete", "complete", 0.25],
			[2, "org", "worker", "run-partial", "partial", 0.5],
			[3, "org", "worker", "run-partial", "partial", null],
			[4, "other", "other-worker", "run-complete", "complete", 42],
			[5, "org", "worker", "different-attempt", "complete", 42],
		] as const) {
			insert.run(
				`call-${i}`,
				`log-${i}`,
				org,
				tedi,
				run,
				item,
				NOW,
				cost,
				cost === null ? "unknown" : "governed_estimate",
				i === 1 ? "test-reservation" : null,
			);
		}
		const plans: string[][] = [];
		const reportDb = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					if (!query.includes("native_runner_receipts")) return;
					const rows = sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...Array(query.match(/\?/g)?.length ?? 0).fill(null));
					plans.push(rows.map((row) => String(row.detail)));
				},
			}),
		);
		const input = {
			orgId: "org",
			from: NOW,
			to: "2026-10-01T13:00:00.000Z",
			hourly: true,
		};
		const report = await readRunnerUsage(reportDb, input);
		expect(plans).toHaveLength(3);
		for (const plan of plans) {
			expect(plan).toEqual(
				expect.arrayContaining([
					expect.stringMatching(
						/SEARCH tedi_call_costs USING INDEX idx_call_costs_(run|work_item)/,
					),
				]),
			);
		}
		expect(report.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					basis: "provider_receipt",
					costUsd: 0.25,
					creditBackedCostUsd: 0.25,
					runs: 1,
					input: 8,
					output: 2,
					model: "test-model",
				}),
				expect.objectContaining({
					basis: "no_agent_turn",
					costUsd: 0,
					runs: 1,
				}),
				expect.objectContaining({
					costUsd: null,
					unpricedReason: "provider_receipt_unpriced",
					runs: 1,
				}),
			]),
		);
		expect(report.unpriced).toMatchObject([
			{ workItemId: "partial", reason: "provider_receipt_unpriced" },
		]);
		expect(report.projects).toMatchObject([
			{ runs: 3, unpricedRuns: 1, costUsd: 0.25 },
		]);
		const page = await readRunnerUsage(db, {
			...input,
			unpricedBefore: report.unpriced[0],
		});
		expect(page.unpriced).toEqual([]);
		expect(page.groups).toEqual(report.groups);
	});

	it("attributes expired external_agent runs to their routed harness instead of external_agent", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "expired-codex", { admissions: [] });
		sqlite.exec(
			`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,status) VALUES('any-local','org','any-local','Any Local','api_key','binding','system','tedix','active');
			 INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES('ext-session','org','any-local','codex:ext-session','codex','1','openai','gpt-6.2-sol','1','verified','active','${NOW}','${NOW}');
			 INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES('admission-expired-codex','org','expired-codex',1,'test-revision','external_agent','any-local','ext-session','codex:ext-session','admitted','${NOW}','2099-01-01T00:00:00.000Z','${NOW}');`,
		);
		const started = await startWorkItemAttempt(db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: "expired-codex",
			admissionId: "admission-expired-codex",
			executor: { type: "external_agent", id: "any-local" },
			sessionId: "ext-session",
			externalSessionKey: "codex:ext-session",
			startedAt: NOW,
			expiresAt: "2099-01-01T00:00:00.000Z",
			metadata: {
				routing: { executor: "codex", model: "gpt-6.2-sol" },
			},
		});
		const settled = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "expired-codex",
			attemptId: started.attempt.id,
			executor: { type: "external_agent", id: "any-local" },
			sessionId: "ext-session",
			externalSessionKey: "codex:ext-session",
			outcome: "expired",
			settledAt: "2026-10-01T12:06:00.000Z",
			metadata: {
				runnerMetrics: {
					modelId: "gpt-6.2-sol",
					usage: { input: 500, cached: 400, output: 10, reasoning: 0 },
				},
			},
		});
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			harness: "codex",
			tool: "codex",
			modelId: "gpt-6.2-sol",
		});
		const read = await readRunnerUsage(db, {
			orgId: "org",
			from: NOW,
			to: "2026-10-01T13:00:00.000Z",
			hourly: true,
		});
		expect(read.groups).toEqual([
			expect.objectContaining({
				harness: "codex",
				model: "gpt-6.2-sol",
				runs: 1,
				input: 500,
				cached: 400,
				output: 10,
			}),
		]);
	});

	it("prices expired runs from their outcome row and plan runs from the provider's weekly movement", async () => {
		const { sqlite, db } = fixture();
		const midnight = Date.parse("2026-10-02T00:00:00.000Z");
		const iso = (minute: number) =>
			new Date(midnight + minute * 60_000).toISOString();
		// Expired runs keep the last runner sample the lease sweep finds.
		for (const [id, metadata] of [
			[
				"expired-bedrock",
				{
					routing: { executor: "t3", modelProvider: "opencode" },
					runnerMetrics: {
						modelId: "amazon-bedrock/us.anthropic.claude-haiku-5-5",
						usage: { input: 50, cached: 0, output: 5, reasoning: 0 },
					},
				},
			],
			[
				"expired-codex",
				{
					routing: { executor: "codex", modelProvider: "openai" },
					runnerMetrics: {
						modelId: "gpt-6.2-sol",
						usage: { input: 300, cached: 0, output: 0, reasoning: 0 },
					},
				},
			],
		] as const) {
			seed(sqlite, id, {
				projectId: "alpha",
				admissionWindow: { decidedAt: iso(-10), expiresAt: iso(3) },
			});
			sqlite
				.prepare(
					"INSERT INTO work_attempts (id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES (?,?,?,'org','tedi','worker','running',1,?,?,?,?)",
				)
				.run(
					`attempt-${id}`,
					`admission-${id}-a1`,
					id,
					iso(0),
					iso(1),
					iso(3),
					JSON.stringify(metadata),
				);
		}
		expect((await sweepElapsedWorkAttempts(db, { now: iso(5) })).expired).toBe(
			2,
		);
		await recordExpiredAttemptCost(db, {
			attemptId: "attempt-expired-bedrock",
			orgId: "org",
			costBasis: "metered_rate",
			estimatedCostUsd: 0.25,
			rateVersionIds: [],
			costTypeSegments: null,
		});
		seed(sqlite, "settled-codex", { projectId: "alpha" });
		const { attempt } = await start(db, "settled-codex", "a1", iso(0));
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "settled-codex",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: iso(9),
			metadata: {
				routing: { executor: "codex", modelProvider: "openai" },
				runnerMetrics: {
					harness: "codex",
					costBasis: "subscription_share",
					usage: { input: 100, output: 0 },
					subscription: {
						window: "Weekly",
						windowMinutes: 10_080,
						monthlyPriceUsd: 200,
						resetAt: midnight + 24 * 60 * 60_000,
						before: 11,
						beforeAt: midnight,
						after: 12,
						afterAt: midnight + 10 * 60_000,
					},
				},
			},
		});
		const { groups, unpriced, projects } = await readRunnerUsage(db, {
			orgId: "org",
			from: iso(-1),
			to: iso(60),
			hourly: true,
		});
		const cost = (harness: string) =>
			groups
				.filter((row) => row.harness === harness)
				.reduce((sum, row) => sum + (row.costUsd ?? Number.NaN), 0);
		expect(unpriced).toEqual([]);
		expect(cost("t3")).toBe(0.25);
		// One percent of a $200 plan's week, shared 300:100 by tokens.
		const movement = (200 * 10_080) / (30 * 24 * 60) / 100;
		expect(cost("codex")).toBeCloseTo(movement);
		expect(groups.find((row) => row.input === 300)?.costUsd).toBeCloseTo(
			movement * 0.75,
		);
		expect(projects).toEqual([
			expect.objectContaining({ projectId: "alpha", runs: 3, unpricedRuns: 0 }),
		]);
	});

	it("sums each Work Item's run estimates without counting unpriced runs as $0 or reading another tenant", async () => {
		const { sqlite, db } = fixture();
		const insert = sqlite.prepare(
			`INSERT INTO work_attempt_outcomes
			 (id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,executor_type,executor_id,estimated_cost_usd,started_at,finished_at,outcome,metadata)
			 VALUES (?, ?, ?, ?, 1, 'coding', 'medium', 'tedi', 'worker', ?, ?, ?, 'succeeded', ?)`,
		);
		for (const [id, orgId, item, cost, basis] of [
			["a1", "org", "priced", 0.5, "metered_rate"],
			["a2", "org", "priced", 0.25, "metered_rate"],
			["b1", "org", "partial", 0.1, "metered_rate"],
			["b2", "org", "partial", null, null],
			["c1", "org", "unpriced", 0, "unknown"],
			["d1", "other", "priced", 9, "metered_rate"],
		] as const)
			insert.run(
				id,
				orgId,
				item,
				`attempt-${id}`,
				cost,
				NOW,
				NOW,
				JSON.stringify(basis ? { costBasis: basis } : {}),
			);
		const totals = await sumWorkItemRunCosts(db, {
			orgId: "org",
			workItemIds: ["priced", "partial", "unpriced", "none"],
		});
		expect(Object.fromEntries(totals)).toEqual({
			priced: { usd: 0.75, runs: 2, unreported: 0 },
			partial: { usd: 0.1, runs: 2, unreported: 1 },
			unpriced: { usd: null, runs: 1, unreported: 1 },
		});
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
			["hosted-first", "t3", "codex", 3, 200, observation(4, 12)],
			["hosted-overlap", "t3", "codex", 4, 300, observation(5, 12)],
			["hosted-next-step", "t3", "codex", 66, 400, observation(67, 26)],
			["hosted-flat-tail", "t3", "codex", 68, 900, observation(69, 26)],
			["claude", "claude-code", "anthropic", 2, 500, observation(3, 18)],
		] as const) {
			seed(sqlite, id, id === "claude" ? {} : { projectId: "alpha" });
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
			const { groups, unpriced, planMovement, projects } =
				await readRunnerUsage(db, {
					orgId: "org",
					from: iso(-3),
					to: iso(120),
					hourly,
				});
			const priced = groups.filter(
				(group) => group.basis === "subscription_share",
			);
			const native = priced.find((group) => group.harness === "codex")!;
			const hosted = priced.filter((group) => group.harness === "t3");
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
			expect(
				groups.find((group) => group.basis === "subscription_estimate"),
			).toMatchObject({
				input: 900,
				costUsd: 1,
			});
			expect(unpriced).toEqual([]);
			expect(groups.reduce((sum, group) => sum + group.runs, 0)).toBe(6);
			// Allocated subscription cost lands in the same project rollup.
			expect(
				projects.map(({ projectId, runs, unpricedRuns }) => [
					projectId,
					runs,
					unpricedRuns,
				]),
			).toEqual([
				["alpha", 5, 0],
				[null, 1, 0],
			]);
			expect(projects[0]!.costUsd).toBeCloseTo(8);
			expect(projects[1]!.costUsd).toBeCloseTo(3.266667);
		}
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
				"t3",
				"claudeAgent",
				"2026-12-04T16:00:00.000Z",
				"2026-12-04T21:59:00.000Z",
				300,
				58,
				57,
			],
			[
				"observer",
				"t3",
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
				"t3/claudeAgent": weekly,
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
				["t3", 0, 2, afterMidnight],
			] as const) {
				if (harness === "t3" && !includeHosted) continue;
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
							modelProvider: harness === "t3" ? "codex" : "openai",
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
			const harnesses = includeHosted ? ["codex", "t3"] : ["codex"];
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

	it("lists the settlement outcome as the reason for a newly rejected Attempt", async () => {
		const { sqlite, db } = fixture();
		const workItemId = "incomplete";
		seed(sqlite, workItemId);
		const { attempt } = await start(db, workItemId, "a1", NOW);
		const reason =
			"Accepted outcome incomplete: production verification is pending.";
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId,
			attemptId: attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "rejected",
			summary: `Result:\n${reason}\nSee the run log.`,
			settledAt: "2026-10-01T13:00:00.000Z",
		});

		const { data } = await listWorkItemAttempts(db, {
			orgId: "org",
			workItemId,
		});
		expect(data).toMatchObject([
			{
				id: attempt.id,
				outcome: "rejected",
				summary: expect.stringMatching(
					/^Failed: Accepted outcome incomplete: production verification is pending\.\n/,
				),
				metadata: { failureReason: reason },
			},
		]);
	});

	it("learns from model failures but excludes interrupted and refused Attempts", async () => {
		const { sqlite, db } = fixture();
		const until = "2026-10-01T13:00:00.000Z";
		for (const [id, outcome, metadata] of [
			["success", "succeeded", {}],
			["model", "failed", {}],
			["runner", "failed", { failureSource: "runner" }],
			["platform", "rejected", { failureSource: "tedix" }],
			["environment", "failed", { failureClass: "environment" }],
			["capacity", "rejected", { routing: { capacityRefused: true } }],
			["cancelled", "cancelled", {}],
		] as const) {
			seed(sqlite, id);
			const { attempt } = await start(db, id, "a1", NOW);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome,
				metadata,
				settledAt: until,
			});
		}
		expect(
			await summarizeRoutingOutcomes(db, { orgId: "org", since: NOW, until }),
		).toMatchObject([{ attempts: 2, successes: 1 }]);
	});

	it("credits a landing below a verified success until a Check confirms or fails it", async () => {
		const { sqlite, db } = fixture();
		const until = "2026-10-01T13:00:00.000Z";
		for (const id of ["confirmed", "refuted", "pending"]) {
			seed(sqlite, id);
			const { attempt } = await start(db, id, "a1", NOW);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				settledAt: until,
			});
		}
		sqlite.exec(
			"UPDATE work_attempt_outcomes SET outcome = 'landed_unverified'",
		);
		const summary = async () =>
			(
				await summarizeRoutingOutcomes(db, {
					orgId: "org",
					since: NOW,
					until: "2026-10-02T00:00:00.000Z",
				})
			)[0];
		const before = await summary();
		expect(before).toMatchObject({
			attempts: 3,
			successes: 3,
			verifiedSuccesses: 0,
			selfReportedSuccesses: 3,
		});
		expect(before!.weightedSuccesses).toBeCloseTo(before!.weightedAttempts / 2);
		const event = sqlite.prepare(
			"INSERT INTO work_events (id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES (?,'org',?,?,'system','check',?,'2026-10-01T14:00:00.000Z')",
		);
		event.run(
			"passed",
			"confirmed",
			"work.completed",
			JSON.stringify({ verification: { method: "check" } }),
		);
		event.run("failed", "refuted", "work.review_failed", "{}");
		const after = await summary();
		expect(after).toMatchObject({
			attempts: 3,
			successes: 2,
			verifiedSuccesses: 1,
			selfReportedSuccesses: 1,
		});
		// One full and one half success out of three equally weighted results.
		expect(after!.weightedSuccesses).toBeCloseTo(after!.weightedAttempts / 2);
	});

	it("matches routing results on the task features Clef recorded, and only those", async () => {
		const { sqlite, db } = fixture();
		const until = "2026-10-01T13:00:00.000Z";
		const hard = { difficulty: "hard", area: "api", size: "large" } as const;
		for (const [id, features] of [
			["hard", hard],
			["small", { difficulty: "mechanical", area: "other", size: "small" }],
			["unrecorded", undefined],
		] as const) {
			seed(sqlite, id);
			const { attempt } = await start(db, id, "a1", NOW);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: id,
				attemptId: attempt.id,
				executor: { type: "tedi", id: "worker" },
				outcome: "succeeded",
				metadata: features ? { routing: { clef: { features } } } : {},
				settledAt: until,
			});
		}
		expect(
			await summarizeRoutingOutcomes(db, {
				orgId: "org",
				since: NOW,
				until,
				features: hard,
			}),
		).toMatchObject([{ attempts: 1, successes: 1 }]);
		expect(
			await summarizeRoutingOutcomes(db, {
				orgId: "org",
				since: NOW,
				until,
				features: { difficulty: "hard", area: null, size: null },
			}),
		).toMatchObject([{ attempts: 1, successes: 1 }]);
		expect(
			await summarizeRoutingOutcomes(db, {
				orgId: "org",
				since: NOW,
				until,
				features: { difficulty: "mechanical", area: "api", size: "small" },
			}),
		).toEqual([]);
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
		expect(
			await summarizeRoutingOutcomes(db, {
				orgId: "org",
				since: "2026-10-01T10:00:00.000Z",
				until: NOW,
			}),
		).toEqual([]);
	});
});
