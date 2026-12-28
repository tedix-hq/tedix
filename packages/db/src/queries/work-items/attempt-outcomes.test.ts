import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { workAttemptOutcomes } from "../../schema-pg/tables/work";

import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import type { DbQueryClient } from "../../query-client";
import { type NewWorkAttemptOutcomeRow } from "../../schema/work-attempts";
import {
	applyMigrations,
	corePostgresMigrations,
	createIsolatedDatabase,
	createMigratedPostgres,
	createPostgresSessionStore,
	testPostgresUrl,
} from "../../test/test-postgres";
import { listRoutingCalibrationAttempts } from "../routing-calibration";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";
import { listWorkItemAttempts } from "./attempt-reads";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { findRecordedSettlement } from "./attempt-settlement-replay";
import { startWorkItemAttempt } from "./attempts";
import {
	recordExpiredAttemptCost,
	recordRecoveredRunnerUsage,
} from "./expired-attempt-cost";
import {
	summarizeRoutingOutcomes,
	sumRoutingSpendSince,
} from "./routing-outcome-summaries";
import { summarizeRoutingWindowOutcomes } from "./routing-outcome-windows";
import { buildRunnerUsageQueries, readRunnerUsage } from "./runner-usage";
import { summarizeTaskLabels } from "./task-label-report";
import { summarizeWorkCostVariance } from "./work-cost-variance";
import { sumWorkItemRunCosts } from "./work-run-costs";

type Db = DbQueryClient;
type StartParams = Parameters<typeof startWorkItemAttempt>[1];
type SettleParams = Parameters<typeof settleWorkItemAttempt>[1];

const NOW = "2026-10-01T12:00:00.000Z";
const LATER = "2026-10-01T13:00:00.000Z";
const FOREVER = "2099-01-01T00:00:00.000Z";

type WorkSeed = {
	orgId?: string;
	executorId?: string;
	projectId?: string;
	riskLevel?: string;
	workClass?: string;
	metadata?: Record<string, unknown>;
	admissions?: string[];
	admissionWindow?: { decidedAt: string; expiresAt: string };
};

async function postgresFixture(
	observe?: Parameters<typeof createMigratedPostgres>[0],
) {
	const { db, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	// Detached rows skip foreign keys, not the triggers that save their costs and
	// routing facts.
	await engine.exec(`
		ALTER TABLE work_attempt_outcomes ENABLE ALWAYS TRIGGER work_attempt_outcomes_costs;
		ALTER TABLE work_attempt_outcomes ENABLE ALWAYS TRIGGER work_attempt_outcomes_routing_facts;
		ALTER TABLE work_events ENABLE ALWAYS TRIGGER work_events_routing_verdict;
		INSERT INTO organizations (id,name,slug) VALUES ('org','Fixture','fixture'), ('other','Other','other');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('worker','org','Worker','worker'), ('other-worker','other','Other worker','other-worker');
		INSERT INTO projects (id,org_id,key,name,created_at)
		VALUES ('alpha','org','ALPHA','Alpha','${NOW}'), ('foreign-alpha','other','ALPHA','Alpha','${NOW}');
		INSERT INTO tedi_objectives (id,org_id,tedi_id,title,accountable_owner_type,accountable_owner_id,created_at)
		VALUES ('objective','org','worker','Objective','tedi','worker','${NOW}'),
			('foreign-objective','other','other-worker','Other objective','tedi','other-worker','${NOW}');
	`);
	const seedWork = async (
		id: string,
		{
			orgId = "org",
			executorId = "worker",
			projectId,
			riskLevel = "medium",
			workClass = "objective",
			metadata = {},
			admissions = ["a1"],
			admissionWindow: { decidedAt, expiresAt } = {
				decidedAt: NOW,
				expiresAt: FOREVER,
			},
		}: WorkSeed = {},
	) => {
		await engine.query(
			`INSERT INTO work_items
				(id,org_id,title,disposition,work_kind,risk_level,project_id,acceptance_contract,accountable_owner_type,accountable_owner_id,metadata,created_at,accepted_at,work_class,objective_id,admission_spec_revision)
			VALUES ($1,$2,$1,'accepted','coding',$3,$4,$5,'system','test',$6,$7,$7,$8,$9,'test-revision')`,
			[
				id,
				orgId,
				riskLevel,
				projectId ?? null,
				{ version: 1, doneLooksLike: "Done when it is delivered" },
				metadata,
				NOW,
				workClass,
				orgId === "org" ? "objective" : "foreign-objective",
			],
		);
		for (const admission of admissions) {
			await engine.query(
				`INSERT INTO work_admissions
					(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
				VALUES ($1,$2,$3,1,'test-revision','tedi',$4,'admitted',$5,$6,$7)`,
				[
					`admission-${id}-${admission}`,
					orgId,
					id,
					executorId,
					decidedAt,
					expiresAt,
					NOW,
				],
			);
		}
	};
	const seedExternalRunner = async (
		workItemId: string,
		expiresAt = FOREVER,
		work: WorkSeed = {},
	) => {
		await seedWork(workItemId, { ...work, admissions: [] });
		// The session's host harness and the route's model executor can differ.
		await engine.query(
			`INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,status)
			VALUES ('runner','org','runner','Runner','api_key','binding','system','tedix','active')`,
		);
		await engine.query(
			`INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
			VALUES ('session','org','runner','t3:thread','t3','1','opencode','test-model','1','verified',$1,$1)`,
			[NOW],
		);
		await engine.query(
			`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			VALUES ($1,'org',$2,1,'test-revision','external_agent','runner','session','t3:thread','admitted',$3,$4,$3)`,
			[`admission-${workItemId}-a1`, workItemId, NOW, expiresAt],
		);
		return {
			executor: { type: "external_agent", id: "runner" },
			sessionId: "session",
			externalSessionKey: "t3:thread",
		} as const;
	};
	/** Seeds report rows without the Attempts or Work Items they would reference. */
	const detached = async (seed: () => Promise<unknown>) => {
		await engine.exec("SET session_replication_role = replica");
		try {
			await seed();
		} finally {
			await engine.exec("SET session_replication_role = origin");
		}
	};
	const insertOutcomes = (
		rows: (Partial<NewWorkAttemptOutcomeRow> & { id: string })[],
	) =>
		detached(() =>
			db.insert(workAttemptOutcomes).values(
				rows.map((row): NewWorkAttemptOutcomeRow => ({
					orgId: "org",
					workItemId: row.id,
					attemptId: row.id,
					attemptNumber: 1,
					workKind: "coding",
					riskLevel: "medium",
					executorType: "tedi",
					executorId: "worker",
					startedAt: NOW,
					finishedAt: LATER,
					outcome: "succeeded",
					...row,
				})),
			),
		);
	/** Plans each statement on current statistics with sequential scans off, so a missing index still shows as a Seq Scan. */
	const explain = async (
		statements: { query: string; params: unknown[] }[],
	) => {
		await engine.exec("ANALYZE; SET enable_seqscan = off");
		try {
			const plans: string[] = [];
			for (const { query, params } of statements) {
				const { rows } = await engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN (COSTS OFF) ${query}`,
					params,
				);
				plans.push(rows.map((row) => row["QUERY PLAN"]).join("\n"));
			}
			return plans;
		} finally {
			await engine.exec("RESET enable_seqscan");
		}
	};
	return {
		db,
		engine,
		seedWork,
		seedExternalRunner,
		detached,
		insertOutcomes,
		explain,
	};
}

function start(
	db: Db,
	workItemId: string,
	options: Partial<StartParams> & { admissionKey?: string } = {},
) {
	const { admissionKey = "a1", ...input } = options;
	return startWorkItemAttempt(db, {
		priceRunnerSample: async () => null,
		orgId: "org",
		admissionId: `admission-${workItemId}-${admissionKey}`,
		executor: { type: "tedi", id: "worker" },
		expiresAt: FOREVER,
		...input,
		workItemId,
		startedAt: input.startedAt ?? NOW,
	});
}

/** Starts and settles one tedi Attempt; settlement defaults to success at LATER. */
async function run(
	db: Db,
	workItemId: string,
	options: Partial<SettleParams> & { startedAt?: string; runId?: string } = {},
) {
	const { startedAt, runId, ...settle } = options;
	const { orgId = "org", executor = { type: "tedi", id: "worker" } } = settle;
	const scope = { orgId, executor, workItemId };
	const { attempt } = await start(db, workItemId, {
		...scope,
		startedAt,
		runId,
	});
	return settleWorkItemAttempt(db, {
		outcome: "succeeded",
		settledAt: LATER,
		...settle,
		...scope,
		attemptId: attempt.id,
	});
}

function usage(
	db: Db,
	input: Partial<Parameters<typeof readRunnerUsage>[1]> = {},
) {
	return readRunnerUsage(db, {
		orgId: "org",
		from: NOW,
		to: LATER,
		hourly: true,
		...input,
	});
}

function routing(
	db: Db,
	options: Partial<Parameters<typeof summarizeRoutingOutcomes>[1]> = {},
) {
	return summarizeRoutingOutcomes(db, {
		orgId: "org",
		since: NOW,
		until: LATER,
		...options,
	});
}

/** Minute offsets from a fixed midnight, as epoch milliseconds and ISO text. */
function clock() {
	const midnight = Date.parse("2026-10-02T00:00:00.000Z");
	const at = (minute: number) => midnight + minute * 60_000;
	return { at, iso: (minute: number) => new Date(at(minute)).toISOString() };
}

/** A $200 weekly plan reading that moved from `before` to `after`. */
function weeklyReading(
	at: (minute: number) => number,
	reading: { before: number; beforeAt: number; after: number; afterAt: number },
) {
	return {
		window: "Weekly",
		windowMinutes: 10_080,
		monthlyPriceUsd: 200,
		resetAt: at(24 * 60),
		...reading,
		beforeAt: at(reading.beforeAt),
		afterAt: at(reading.afterAt),
	};
}

describe("attempt outcome records", () => {
	it("clamps the cost variance group limit and reports omitted groups", async () => {
		const { db, seedWork, insertOutcomes } = await postgresFixture();
		await seedWork("cost-work");
		await insertOutcomes(
			Array.from({ length: 501 }, (_, index) => ({
				id: `attempt-${index + 1}`,
				workItemId: "cost-work",
				attemptNumber: index + 1,
				tool: "tedi",
				model: `model-${index + 1}`,
			})),
		);

		for (const [limit, expected] of [
			[1000, 500],
			[0, 1],
		] as const) {
			const report = await summarizeWorkCostVariance(db, {
				orgId: "org",
				since: NOW,
				until: LATER,
				limit,
			});
			expect(report.byAgentAndModel).toHaveLength(expected);
			expect(report.byAgentAndModelTruncated).toBe(true);
		}
	});

	it("counts completed items once and includes retries in project costs and Work estimates", async () => {
		const { db, engine, seedWork, insertOutcomes } = await postgresFixture();
		const since = "2026-10-02T00:00:00.000Z";
		const completedAt = "2026-10-02T12:00:00.000Z";
		for (const [id, projectId, completion] of [
			["retried", "alpha", completedAt],
			["first-try", "alpha", completedAt],
			["still-open", "alpha", null],
			["previous-period", "alpha", NOW],
			["unpriced", null, completedAt],
		] as const) {
			await seedWork(id, { projectId: projectId ?? undefined });
			if (completion)
				await engine.query(
					"UPDATE work_items SET disposition = 'completed', completed_at = $1 WHERE id = $2",
					[completion, id],
				);
		}
		const amounts = [
			["retried", 1, NOW, "failed", 1_000_000, 0.5],
			["retried", 2, since, "succeeded", 2_000_000, 0.25],
			["first-try", 1, since, "succeeded", 4_000_000, 1],
			["still-open", 1, since, "failed", 8_000_000, 0.1],
			["still-open", 2, since, "failed", null, null],
			["previous-period", 1, NOW, "succeeded", 16_000_000, 3],
			["unpriced", 1, since, "succeeded", null, null],
		] as const;
		const attempts = amounts.map(
			([
				workItemId,
				attemptNumber,
				finishedAt,
				outcome,
				costMicros,
				estimatedCostUsd,
			]) => ({
				id: `${workItemId}-${attemptNumber}`,
				workItemId,
				attemptNumber,
				finishedAt,
				outcome,
				costMicros,
				estimatedCostUsd,
			}),
		);
		await insertOutcomes([
			...attempts,
			{
				id: "foreign",
				orgId: "other",
				workItemId: "retried",
				estimatedCostUsd: 9,
			},
			{
				id: "unknown-zero",
				estimatedCostUsd: 0,
				metadata: { costBasis: "unknown" },
			},
		]);

		const summary = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			since,
			until: "2026-10-03T00:00:00.000Z",
			includeProjectCosts: true,
		});

		expect(summary.projectCosts).toEqual(
			expect.arrayContaining([
				{ projectId: "alpha", costPerCompletedItemUsd: 3.5 },
				{ projectId: null, costPerCompletedItemUsd: null },
			]),
		);
		const totals = await sumWorkItemRunCosts(db, {
			orgId: "org",
			workItemIds: ["retried", "still-open", "unknown-zero", "none"],
		});
		expect(Object.fromEntries(totals)).toEqual({
			retried: { usd: 0.75, runs: 2, unreported: 0 },
			"still-open": { usd: 0.1, runs: 2, unreported: 1 },
			"unknown-zero": { usd: null, runs: 1, unreported: 1 },
		});
	});

	it("groups settled Attempt metrics without turning unpriced runs into free runs or reading another tenant", async () => {
		const { db, seedWork } = await postgresFixture();
		expect((await usage(db)).groups).toEqual([]);
		for (const [id, orgId, costBasis, estimatedCostUsd] of [
			["priced", "org", "metered_rate", 0],
			["unpriced", "org", "unknown", 40],
			["foreign", "other", "metered_rate", 12],
		] as const) {
			const executorId = orgId === "org" ? "worker" : "other-worker";
			await seedWork(id, {
				orgId,
				executorId,
				...(id === "unpriced"
					? {}
					: { projectId: orgId === "org" ? "alpha" : "foreign-alpha" }),
			});
			const work = {
				orgId,
				workItemId: id,
				executor: { type: "tedi", id: executorId },
			} as const;
			const { attempt } = await start(db, id, work);
			if (id === "priced") expect((await usage(db)).groups).toEqual([]);
			const settlement = {
				...work,
				attemptId: attempt.id,
				outcome: "succeeded",
				settledAt: "2026-10-01T12:15:00.000Z",
				metadata: {
					runnerMetrics: {
						harness: "codex",
						modelId: "test-model",
						costBasis,
						estimatedCostUsd,
						costTypeSegments: { cacheRead: 0, cacheWrite: estimatedCostUsd },
						usage: { input: 8, cached: 3, output: 2, reasoning: 1 },
					},
				},
			} as const;
			await settleWorkItemAttempt(db, settlement);
			if (id === "priced") {
				const report = await usage(db);
				expect(report.groups).toMatchObject([{ runs: 1, costUsd: 0 }]);
				expect(await findRecordedSettlement(db, settlement)).toMatchObject({
					id: attempt.id,
				});
				expect(await usage(db)).toEqual(report);
			}
		}
		const { groups, unpriced, projects, cacheBreakdown, coverage } =
			await usage(db);
		expect(cacheBreakdown).toEqual([
			{ model: "test-model", runs: 1, cacheReadUsd: 0, cacheWriteUsd: 0 },
		]);
		expect(coverage).toEqual([
			{ reason: "missing_model_or_provider", runs: 1 },
		]);
		expect(groups).toHaveLength(2);
		expect(groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ costUsd: null, runs: 1 }),
				expect.objectContaining({
					costUsd: 0,
					runs: 1,
					bucket: "2026-10-01T12",
					input: 8,
					cached: 3,
				}),
			]),
		);
		expect(unpriced).toMatchObject([
			{ workItemId: "unpriced", reason: "missing_model_or_provider" },
		]);
		expect(projects).toMatchObject([
			{ projectId: "alpha", runs: 1, unpricedRuns: 0, costUsd: 0 },
			{ projectId: null, runs: 1, unpricedRuns: 1, costUsd: null },
		]);
	});

	it("uses only exact native run receipts and leaves a partially priced run unpriced", async () => {
		const receiptReads: { query: string; params: unknown[] }[] = [];
		const { db, engine, seedWork, explain } = await postgresFixture(
			(query, params) => {
				if (query.includes("tedi_call_costs"))
					receiptReads.push({ query, params });
			},
		);
		for (const id of ["complete", "partial", "never-started"]) {
			await seedWork(id);
			await run(db, id, {
				runId: `run-${id}`,
				outcome: "failed",
				settledAt: "2026-10-01T12:15:00.000Z",
				metadata: id === "never-started" ? { agentTurnStarted: false } : {},
			});
		}
		for (const [call, orgId, tediId, runId, workItemId, costUsd] of [
			[1, "org", "worker", "run-complete", "complete", 0.25],
			[2, "org", "worker", "run-partial", "partial", 0.5],
			[3, "org", "worker", "run-partial", "partial", null],
			[4, "other", "other-worker", "run-complete", "complete", 42],
			[5, "org", "worker", "different-attempt", "complete", 42],
		] as const)
			await engine.query(
				`INSERT INTO tedi_call_costs
				 (id, gateway_log_id, gateway_id, org_id, tedi_id, run_id, work_item_id, snapshot_at, model, input_tokens, output_tokens, estimated_cost_usd, cost_basis, billing_reservation_id)
				 VALUES ($1, $2, 'test', $3, $4, $5, $6, $7, 'opencode/amazon-bedrock/test-model', 8, 2, $8, $9, $10)`,
				[
					`call-${call}`,
					`log-${call}`,
					orgId,
					tediId,
					runId,
					workItemId,
					NOW,
					costUsd,
					costUsd === null ? "unknown" : "governed_estimate",
					call === 1 ? "test-reservation" : null,
				],
			);
		const report = await usage(db);
		expect(receiptReads.length).toBeGreaterThan(0);
		const indexed = /idx_call_costs_(run|gateway_log_id)/;
		const fullScan = /Seq Scan on tedi_call_costs/;
		for (const plan of await explain(receiptReads)) {
			expect(plan).toMatch(indexed);
			expect(plan).not.toMatch(fullScan);
		}
		expect(
			report.groups.find((group) => group.basis === "provider_receipt"),
		).toMatchObject({
			costUsd: 0.25,
			creditBackedCostUsd: 0.25,
			runs: 1,
			input: 8,
			output: 2,
			model: "opencode/amazon-bedrock/test-model",
		});
		expect(
			report.groups.find((group) => group.basis === "no_agent_turn")?.costUsd,
		).toBe(0);
		expect(
			report.groups.find(
				(group) => group.unpricedReason === "provider_receipt_unpriced",
			),
		).toMatchObject({ costUsd: null, runs: 1 });
		expect(report.unpriced).toMatchObject([
			{ workItemId: "partial", reason: "provider_receipt_unpriced" },
		]);
		expect(report.projects).toMatchObject([
			{ runs: 3, unpricedRuns: 1, costUsd: 0.25 },
		]);
		const page = await usage(db, { unpricedBefore: report.unpriced[0] });
		expect(page.unpriced).toEqual([]);
		const split = "2026-10-01T12:10:00.000Z";
		receiptReads.length = 0;
		const bedrockPage = await usage(db, {
			groupsDeadline: Date.now() + 9_000,
			bedrockWindow: { from: NOW, to: split },
		});
		const [bedrockPlan] = await explain(receiptReads.slice(-1));
		expect(bedrockPlan).toMatch(indexed);
		expect(bedrockPlan).not.toMatch(fullScan);
		expect(bedrockPage.groups).toEqual(
			report.groups.filter(
				(group) => group.model === "opencode/amazon-bedrock/test-model",
			),
		);
		expect(
			(
				await usage(db, {
					groupsDeadline: Date.now() + 9_000,
					bedrockWindow: { from: split, to: LATER },
				})
			).groups,
		).toEqual([]);
	});

	it("reconciles an expired runner once and uses an exact late gateway receipt", async () => {
		const { db, engine, seedExternalRunner } = await postgresFixture();
		const expiresAt = "2026-10-01T12:05:00.000Z";
		const session = await seedExternalRunner("recovered", expiresAt);
		const { attempt } = await start(db, "recovered", {
			...session,
			expiresAt,
			metadata: {
				routing: {
					executor: "t3",
					modelProvider: "opencode",
					model: "test-model",
				},
			},
		});
		await sweepElapsedWorkAttempts(db, { now: "2026-10-01T12:06:00.000Z" });
		expect((await usage(db)).groups[0]?.unpricedReason).toBe(
			"expired_without_usage",
		);
		const recovered = {
			orgId: "org",
			workItemId: "recovered",
			attemptId: attempt.id,
			metrics: {
				tokensIn: 100,
				tokensOut: 20,
				usage: { input: 100, output: 20, cached: 10 },
				costBasis: "metered_rate",
				estimatedCostUsd: 0.5,
				pricingVersion: 2,
				costTypeSegments: { cacheRead: 0.05, cacheWrite: 0.3 },
			},
		};
		expect(
			await recordRecoveredRunnerUsage(db, { ...recovered, orgId: "other" }),
		).toBe(false);
		expect(await recordRecoveredRunnerUsage(db, recovered)).toBe(true);
		expect(await recordRecoveredRunnerUsage(db, recovered)).toBe(false);
		const recoveredReport = await usage(db);
		expect(recoveredReport.cacheBreakdown).toEqual([
			{ model: "test-model", runs: 1, cacheReadUsd: 0.05, cacheWriteUsd: 0.3 },
		]);
		expect(recoveredReport.groups).toMatchObject([
			{
				runs: 1,
				costUsd: 0.5,
				input: 100,
				output: 20,
				cached: 10,
				basis: "metered_rate",
			},
		]);
		for (const [id, gatewayAttempt, orgId, costUsd] of [
			["other-work-attempt", `${attempt.id}-later`, "org", 5],
			["foreign-org", attempt.id, "other", 5],
			["exact-attempt", attempt.id, "org", 0.25],
		] as const)
			await engine.query(
				`INSERT INTO tedi_call_costs
				(id, gateway_log_id, gateway_id, org_id, work_item_id, snapshot_at, model, input_tokens, output_tokens, cache_read_tokens, estimated_cost_usd, cost_basis)
				VALUES ($1, $2, 'provider-key-attempt', $3, 'recovered', $4, 'test-model', 8, 2, 1, $5, 'governed_estimate')`,
				[
					id,
					`provider-key-attempt:${gatewayAttempt}:${id}`,
					orgId,
					NOW,
					costUsd,
				],
			);
		const receiptReport = await usage(db);
		expect(receiptReport.cacheBreakdown).toEqual([]);
		expect(receiptReport.groups).toMatchObject([
			{
				runs: 1,
				costUsd: 0.25,
				input: 8,
				output: 2,
				cached: 1,
				basis: "provider_receipt",
			},
		]);
	});

	it("records and prices expired outcomes without treating them as routing failures", async () => {
		const { db, engine, seedWork } = await postgresFixture();
		const { at, iso } = clock();
		// Expired runs keep the last runner sample the lease sweep finds.
		for (const [id, executor, modelProvider, modelId, input] of [
			["expired-bedrock", "t3", "opencode", "bedrock-haiku", 50],
			["expired-codex", "codex", "openai", "gpt-6.2-sol", 300],
		] as const) {
			await seedWork(id, {
				projectId: "alpha",
				admissionWindow: { decidedAt: iso(-10), expiresAt: iso(3) },
			});
			await engine.query(
				`INSERT INTO work_attempts
				(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
				VALUES ($1,$2,$3,'org','tedi','worker','running',1,$4,$5,$6,$7)`,
				[
					`attempt-${id}`,
					`admission-${id}-a1`,
					id,
					iso(0),
					iso(1),
					iso(3),
					{
						routing: { executor, modelProvider },
						runnerMetrics: { modelId, usage: { input, output: 0 } },
					},
				],
			);
		}
		await engine.query(
			`INSERT INTO work_budget_envelopes
			(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at)
			VALUES ('envelope','org','work_item','expired-bedrock',10000000,2000000,$1)`,
			[iso(-10)],
		);
		await engine.query(
			`INSERT INTO work_budget_reservations
			(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at)
			VALUES ('budget','org','admission-expired-bedrock-a1','expired-bedrock','envelope',1,2000000,'active',$1,$2)`,
			[iso(-10), iso(3)],
		);
		await engine.query(
			"UPDATE work_budget_reservations SET consumed_micros=1200, version=2 WHERE id='budget'",
		);
		await sweepElapsedWorkAttempts(db, { now: iso(5) });
		const expiredRows = await db.select().from(workAttemptOutcomes);
		expect(expiredRows).toHaveLength(2);
		expect(
			expiredRows.find((row) => row.attemptId === "attempt-expired-bedrock"),
		).toMatchObject({
			outcome: "expired",
			finishedAt: iso(5),
			costMicros: 1200,
			wallTimeMs: 300_000,
		});
		const expiredRoutes = await routing(db, { since: iso(-1), until: iso(6) });
		expect(expiredRoutes).toHaveLength(2);
		for (const route of expiredRoutes)
			expect(route).toMatchObject({
				attempts: 0,
				rawAttempts: 1,
				excludedFailures: { infrastructure: 1 },
			});
		expect(expiredRoutes.every((row) => row.pricedAttempts === 0)).toBe(true);
		await recordExpiredAttemptCost(db, {
			attemptId: "attempt-expired-bedrock",
			orgId: "org",
			costBasis: "metered_rate",
			estimatedCostUsd: 0.25,
			pricingVersion: 2,
			rateVersionIds: [],
			costTypeSegments: null,
		});
		const priced = await routing(db, { since: iso(-1), until: iso(6) });
		expect(priced.find((row) => row.pricedAttempts === 1)?.costMicros).toBe(
			1200,
		);
		await seedWork("settled-codex", { projectId: "alpha" });
		const reading = { before: 11, beforeAt: 0, after: 12, afterAt: 10 };
		await run(db, "settled-codex", {
			startedAt: iso(0),
			settledAt: iso(9),
			metadata: {
				routing: { executor: "codex", modelProvider: "openai" },
				runnerMetrics: {
					harness: "codex",
					costBasis: "subscription_share",
					usage: { input: 100, output: 0 },
					subscription: weeklyReading(at, reading),
				},
			},
		});
		const { groups } = await usage(db, { from: iso(-1), to: iso(60) });
		// One percent of a $200 plan's week, shared 300:100 by tokens.
		expect(groups.find((row) => row.harness === "t3")?.costUsd).toBe(0.25);
		expect(groups.find((row) => row.input === 300)?.costUsd).toBeCloseTo(
			0.35,
			6,
		);
		expect(groups.find((row) => row.input === 100)?.costUsd).toBeCloseTo(
			0.116667,
			6,
		);
	});

	it("uses outcome-only usage and plan readings while leaving missing receipts unresolved", async () => {
		const { db, engine, seedWork } = await postgresFixture();
		const { at, iso } = clock();
		for (const id of ["plan", "missing", "metered", "historical"]) {
			await seedWork(id);
			await run(db, id, {
				startedAt: iso(0),
				settledAt: iso(2),
				metadata: {
					routing: { modelProvider: "openai", model: "test" },
					runnerCostBasis:
						id === "plan" ? "subscription_share" : "metered_rate",
				},
			});
		}
		await engine.query(
			`UPDATE work_attempt_outcomes SET tokens_in = 80, tokens_out = 20,
				metadata = metadata || $1::jsonb WHERE work_item_id = 'plan'`,
			[
				{
					subscription: weeklyReading(at, {
						before: 10,
						after: 13,
						beforeAt: 0,
						afterAt: 3,
					}),
				},
			],
		);
		await engine.query(
			`UPDATE work_attempt_outcomes SET metadata = metadata || $1::jsonb
				WHERE work_item_id = 'metered'`,
			[
				{
					usage: { input: 7, output: 2, cached: 3 },
					costReason: "rate_unavailable",
				},
			],
		);
		await engine.query(
			`UPDATE work_attempt_outcomes SET tool = 't3', estimated_cost_usd = 22,
				tokens_in = 500000, metadata = metadata || $1::jsonb WHERE work_item_id = 'historical'`,
			[{ costBasis: "metered_rate", rateVersionIds: ["absent"] }],
		);
		const report = await usage(db, { from: iso(0), to: iso(10) });
		expect(report.groups).toContainEqual(
			expect.objectContaining({
				input: 500000,
				costUsd: null,
				unpricedReason: "missing_request_usage",
			}),
		);
		expect(report.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					input: 80,
					output: 20,
					basis: "subscription_share",
					costUsd: expect.closeTo(1.4),
				}),
				expect.objectContaining({
					input: 7,
					output: 2,
					cached: 3,
					costUsd: null,
					unpricedReason: "rate_unavailable",
				}),
				expect.objectContaining({
					input: null,
					output: null,
					costUsd: null,
					unpricedReason: "missing_usage",
				}),
			]),
		);
		expect(report.projects).toMatchObject([
			{ runs: 4, unpricedRuns: 3, costUsd: expect.closeTo(1.4) },
		]);
	});

	it("shares each weekly increase once across native and hosted runs by token count", async () => {
		const { db, seedWork } = await postgresFixture();
		const { at, iso } = clock();
		const observation = (afterAt: number, after: number) =>
			weeklyReading(at, { before: 11, beforeAt: 0, after, afterAt });
		const window = { durationMinutes: 10_080, resetAt: at(24 * 60) };
		const planUsageAtStart = {
			source: "app-server",
			observedAt: at(-3),
			windows: [{ ...window, name: "Secondary", usedPercent: 11 }],
		};
		for (const [id, harness, provider, end, tokens, subscription] of [
			["native", "codex", "openai", 2, 100, null],
			["hosted-first", "t3", "codex", 3, 200, observation(4, 12)],
			["hosted-overlap", "t3", "codex", 4, 300, observation(5, 12)],
			["hosted-next-step", "t3", "codex", 66, 400, observation(67, 26)],
			["hosted-flat-tail", "t3", "codex", 68, 900, observation(69, 26)],
			["claude", "claude-code", "anthropic", 2, 500, observation(3, 18)],
		] as const) {
			await seedWork(id, id === "claude" ? {} : { projectId: "alpha" });
			await run(db, id, {
				startedAt: iso(Math.max(-2, end - 5)),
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
						planUsageAtStart,
					},
				},
			});
		}
		const windowRange = { from: iso(-3), to: iso(120) };
		const { groups, planMovement, projects } = await usage(db, {
			...windowRange,
			hourly: false,
		});
		const priced = groups.filter(
			(group) => group.basis === "subscription_share",
		);
		expect(priced.find((group) => group.harness === "codex")).toMatchObject({
			costUsd: expect.closeTo(0.7),
		});
		expect(priced.find((group) => group.harness === "t3")).toMatchObject({
			input: 900,
			runs: 3,
			costUsd: expect.closeTo(6.3),
		});
		expect(
			priced.find((group) => group.harness === "claude-code")?.costUsd,
		).toBeCloseTo(3.266667);
		expect(
			groups.find((group) => group.basis === "subscription_estimate"),
		).toMatchObject({ input: 900, costUsd: 1 });
		expect(planMovement.find((row) => row.provider === "openai")).toMatchObject(
			{
				observedPercent: 15,
				recordedAttemptCostUsd: 4,
				unexplainedUsd: expect.closeTo(3),
			},
		);
		expect(projects).toMatchObject([
			{
				projectId: "alpha",
				runs: 5,
				unpricedRuns: 0,
				costUsd: expect.closeTo(8),
			},
			{ projectId: null, costUsd: expect.closeTo(3.266667) },
		]);
		const hourly = await usage(db, {
			...windowRange,
			groupsDeadline: Date.now() + 9_000,
		});
		expect(
			hourly.groups.filter(
				(group) =>
					group.harness === "t3" && group.basis === "subscription_share",
			),
		).toMatchObject([{ runs: 2 }, { runs: 1 }]);
	});

	it("prices Claude's shared weekly movement from launch readings with drifting resets", async () => {
		const { db, seedWork } = await postgresFixture();
		const time = (clockTime: string) => `2026-12-04T${clockTime}:00.000Z`;
		const reset = Date.parse("2026-12-07T04:00:00.000Z");
		const weekly = {
			basis: "subscription_share",
			windowMinutes: 10_080,
			monthlyPriceUsd: 200,
		} as const;
		for (const [id, harness, provider, begin, end, input, used, drift] of [
			["native", "claude-code", "anthropic", "09:13", "11:00", 100, 58, -401],
			["hosted", "t3", "claudeAgent", "16:00", "21:59", 300, 58, 57],
			["observer", "t3", "claudeAgent", "22:10", "22:11", 0, 65, 495],
		] as const) {
			await seedWork(id);
			const window = { durationMinutes: 10_080, resetAt: reset + drift };
			await run(db, id, {
				startedAt: time(begin),
				settledAt: time(end),
				metadata: {
					routing: { modelProvider: provider },
					runnerTelemetry: { finishedAt: time(end) },
					runnerMetrics: {
						harness,
						costBasis: "subscription_share",
						subscription: null,
						usage: { input, output: 0 },
						planUsageAtStart: {
							source: "fixture",
							plan: "Example subscription",
							observedAt: Date.parse(time(begin)),
							windows: [
								{ ...window, name: "Weekly", usedPercent: used },
								{ ...window, name: "Weekly · Fable", usedPercent: 8 },
							],
						},
					},
				},
			});
		}

		const { groups, unpriced, planMovement } = await usage(db, {
			from: time("09:13"),
			to: time("23:49"),
			hourly: false,
			attemptPricing: { "claude-code": weekly, "t3/claudeAgent": weekly },
		});
		const priced = groups.filter(
			(group) => group.basis === "subscription_share",
		);
		expect(priced).toHaveLength(2);
		for (const group of priced) {
			expect(group).toMatchObject({ bucket: "2026-12-04", runs: 1 });
			expect(group.costUsd).toBeCloseTo(
				group.harness === "claude-code" ? 0.816667 : 2.45,
				6,
			);
		}
		expect(planMovement).toMatchObject([
			{ from: Date.parse(time("09:13")), unpricedAttempts: 2 },
		]);
		expect(unpriced.map((row) => row.workItemId)).toEqual(["observer"]);
	});

	it("keeps the previous quota reading and charges only the in-report movement across native and hosted runs", async () => {
		const { db, seedWork } = await postgresFixture();
		const { at, iso } = clock();
		const beforeMidnight = { before: 7, after: 12, beforeAt: -15, afterAt: -5 };
		const afterMidnight = { before: 27, after: 27, beforeAt: 3, afterAt: 4 };
		for (const [harness, begin, end, reading] of [
			["previous", -15, -6, beforeMidnight],
			["codex", -2, 1, afterMidnight],
			["t3", 0, 2, afterMidnight],
		] as const) {
			await seedWork(harness);
			await run(db, harness, {
				startedAt: iso(begin),
				settledAt: iso(reading.afterAt + 1),
				metadata: {
					routing: { modelProvider: harness === "t3" ? "codex" : "openai" },
					runnerTelemetry: { finishedAt: iso(end) },
					runnerMetrics: {
						harness,
						costBasis: "subscription_share",
						usage: { input: 100, output: 0 },
						subscription: weeklyReading(at, reading),
					},
				},
			});
		}

		const { groups, unpriced } = await usage(db, {
			from: iso(0),
			to: iso(60),
			hourly: false,
		});
		expect(
			groups.map(({ harness, costUsd }) => [harness, costUsd]).sort(),
		).toEqual([
			["codex", expect.closeTo(3.5, 6)],
			["t3", expect.closeTo(3.5, 6)],
		]);
		expect(unpriced).toEqual([]);
	});

	it("records routed identity and settled usage on an expired external Attempt", async () => {
		const { db, seedExternalRunner } = await postgresFixture();
		const session = await seedExternalRunner("work", FOREVER, {
			projectId: "alpha",
			metadata: { routingRisk: "high" },
		});
		const usageSample = {
			input: 1200,
			cached: 250,
			output: 340,
			reasoning: 50,
		};
		const { attempt } = await start(db, "work", {
			...session,
			metadata: {
				routing: {
					executor: "codex",
					configuredModel: "model-pinned",
					effort: "high",
					clef: { model: "model-pinned" },
				},
			},
		});
		await settleWorkItemAttempt(db, {
			...session,
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			outcome: "expired",
			settledAt: LATER,
			costMicros: 400_000,
			metadata: {
				dispatchVersion: 3,
				runnerMetrics: {
					modelId: "model-served",
					usage: usageSample,
					costBasis: "metered_rate",
					estimatedCostUsd: 0.5,
				},
				runnerTelemetry: {
					model: "model-telemetry",
					reasoningEffort: "low",
					usageSamples: [
						{ ...usageSample, model: "model-served", cacheWrite: 120 },
					],
				},
			},
		});
		expect(await db.select().from(workAttemptOutcomes)).toMatchObject([
			{
				attemptId: attempt.id,
				projectId: "alpha",
				workItemVersion: 3,
				tool: "codex",
				model: "model-served",
				effort: "high",
				decider: "clef",
				tokensIn: 1200,
				tokensOut: 340,
				costMicros: 400_000,
				estimatedCostUsd: 0.5,
				outcome: "expired",
				metadata: {
					cachedTokens: 250,
					reasoningTokens: 50,
					cacheWriteTokens: 120,
					workLabels: { risk: "high" },
				},
			},
		]);
	});

	it("learns from model failures but excludes failures the model does not own", async () => {
		const { db, seedWork } = await postgresFixture();
		const agent = { failureSource: "agent", usage: { input: 10, output: 5 } };
		const cases = [
			["success", "succeeded", null, {}],
			["model", "failed", "model", agent],
			["verdict", "rejected", "model", {}],
			["runner", "failed", "infrastructure", { failureSource: "runner" }],
			[
				"environment",
				"failed",
				"infrastructure",
				{ failureClass: "environment" },
			],
			[
				"capacity",
				"rejected",
				"dispatch",
				{ routing: { capacityRefused: true } },
			],
			[
				"credential",
				"failed",
				"dispatch",
				{ failureCategory: "credential_exchange" },
			],
			[
				"store",
				"failed",
				"infrastructure",
				{ ...agent, failureReason: "Failed to execute statement" },
			],
			[
				"provider",
				"failed",
				"infrastructure",
				agent,
				"Result:\nThe provider could not start this turn. Retry the turn.",
			],
			["no-usage", "failed", "unknown", { failureSource: "agent" }],
			["unreadable", "failed", "unknown", agent, "Result:\nNo final message"],
			["no-provenance", "failed", "unknown", {}],
			["cancelled", "cancelled", null, {}],
		] as const;
		for (const [id, outcome, , metadata, summary] of cases) {
			await seedWork(id);
			await run(db, id, {
				outcome,
				metadata: {
					...metadata,
					routing: {
						...("routing" in metadata ? metadata.routing : {}),
						decisionId: id,
					},
				},
				summary,
			});
		}
		expect(await routing(db)).toMatchObject([
			{
				attempts: 3,
				successes: 1,
				rawAttempts: 12,
				excludedFailures: { dispatch: 2, infrastructure: 4, unknown: 3 },
			},
		]);
		const calibration = await listRoutingCalibrationAttempts(db, {
			organizationId: "org",
			since: NOW,
			until: LATER,
		});
		expect(
			Object.fromEntries(
				calibration.map((row) => [row.decisionId, row.failureAttribution]),
			),
		).toEqual(
			Object.fromEntries(
				cases
					.filter(([id]) => id !== "cancelled")
					.map(([id, , attribution]) => [id, attribution]),
			),
		);
	});

	it("credits a landing below a verified success until a Check confirms or fails it", async () => {
		const reads: { query: string; params: unknown[] }[] = [];
		const { db, engine, insertOutcomes, detached, explain } =
			await postgresFixture((query, params) => {
				if (query.includes('"g_evidence"')) reads.push({ query, params });
			});
		await insertOutcomes(
			["confirmed", "refuted", "sent-back", "pending"].map((id) => ({
				id,
				outcome: "landed_unverified",
			})),
		);
		const summary = async () =>
			(await routing(db, { until: "2026-10-02T00:00:00.000Z" }))[0]!;
		const before = await summary();
		expect(before).toMatchObject({
			verifiedSuccesses: 0,
			selfReportedSuccesses: 4,
		});
		expect(before.weightedSuccesses).toBeCloseTo(before.weightedAttempts / 2);
		await detached(async () => {
			const event = `INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at)
				VALUES ($1,'org',$2,$3,$4,$5,$6,$7,'2026-10-01T14:00:00.000Z')`;
			const check = { verification: { method: "check" } };
			await engine.query(event, [
				"passed",
				"confirmed",
				null,
				"work.completed",
				"system",
				"check",
				check,
			]);
			await engine.query(event, [
				"failed",
				"refuted",
				null,
				"work.review_failed",
				"system",
				"check",
				{},
			]);
			// A send-back refutes only its own Attempt's landing.
			await engine.query(event, [
				"returned",
				"sent-back",
				"sent-back",
				"work.hand_in_sent_back",
				"user",
				"approver",
				{},
			]);
			// A different Attempt, a different org, and a send-back after the
			// report cutoff must all leave the pending landing untouched.
			await engine.exec(`
				INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,occurred_at)
				VALUES
					('different-attempt','org','pending','earlier','work.hand_in_sent_back','user','approver','2026-10-01T14:00:00.000Z'),
					('different-org','other','pending','pending','work.hand_in_sent_back','user','approver','2026-10-01T14:00:00.000Z'),
					('too-late','org','pending','pending','work.hand_in_sent_back','user','approver','2026-10-02T00:00:00.001Z');
				INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,occurred_at)
				SELECT 'history-' || n,'org','history-' || n,'history-' || n,
					'work.hand_in_sent_back','user','approver','2026-10-03T00:00:00.000Z'
				FROM generate_series(1, 1000) AS n;
			`);
		});
		const after = await summary();
		expect(after).toMatchObject({
			attempts: 4,
			successes: 2,
			verifiedSuccesses: 1,
			selfReportedSuccesses: 1,
		});
		// One full and one half success out of four equally weighted results.
		expect(after.weightedSuccesses).toBeCloseTo(
			(after.weightedAttempts * 1.5) / 4,
		);
		// The stored facts alone: a lookup per run took up to 90 s in production.
		const [plan] = await explain(reads.slice(-1));
		expect(plan).toMatch(/ on work_attempt_routing_facts\n/);
		expect(plan).not.toMatch(/ on (?!work_attempt_routing_facts\b)work_\w+/);
	});

	it("follows a later change of owner and Check step", async () => {
		const { db, engine, seedWork } = await postgresFixture();
		await seedWork("work");
		await run(db, "work", {
			outcome: "failed",
			metadata: { failureSource: "agent", usage: { input: 1 } },
		});
		const attempts = async (
			options: Parameters<typeof routing>[1] = {},
		): Promise<number> => (await routing(db, options))[0]?.attempts ?? 0;
		expect(await attempts({ viewerUserId: "ann" })).toBe(1);
		expect(await attempts({ checks: "only" })).toBe(0);
		await engine.exec(
			`UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'bob', metadata = '{"reviewStep":"check"}'`,
		);
		expect(await attempts({ viewerUserId: "ann" })).toBe(0);
		expect(await attempts({ viewerUserId: "bob" })).toBe(1);
		expect(await attempts({ checks: "only" })).toBe(1);
		expect(await attempts({ checks: "exclude" })).toBe(0);
	});

	it("reports repeated labeling errors by Work class and matches settled observations", async () => {
		const reads: { query: string; params: unknown[] }[] = [];
		const { db, engine, seedWork, explain } = await postgresFixture(
			(query, params) => {
				if (query.includes('"label_attempts"')) reads.push({ query, params });
			},
		);
		const prediction = {
			difficulty: "mechanical",
			area: "other",
			size: "small",
		} as const;
		const actual = { difficulty: "hard", area: "api", size: "large" } as const;
		for (const [id, workClass, files, tokens, outcome] of [
			["one", "objective", 12, 45_000, "succeeded"],
			["two", "objective", 12, 45_000, "failed"],
			["infra", "objective", 12, 45_000, "failed"],
			["small", "maintenance", 1, 200, "succeeded"],
			["old", "objective", 12, 45_000, "succeeded"],
		] as const) {
			await seedWork(id, { workClass });
			await run(db, id, {
				outcome,
				...(id === "old" && {
					startedAt: "2026-08-01T12:00:00.000Z",
					settledAt: "2026-08-01T13:00:00.000Z",
				}),
				metadata: {
					routing: { clef: { features: prediction } },
					runnerChanges: {
						filesChanged: files,
						area: id === "small" ? "other" : "api",
						areaCount: 1,
					},
					runnerMetrics: { tokensOut: tokens, tokensIn: 100_000 },
					...(id === "infra" && { failureSource: "runner" }),
					...(id === "two" && {
						failureSource: "agent",
						usage: { input: 10, output: 5 },
					}),
				},
			});
		}
		await seedWork("running");
		await start(db, "running");
		// Exercise older outcome rows that still have their original Attempt.
		await engine.exec(
			"UPDATE work_attempt_outcomes SET metadata = metadata - 'realizedTaskFeatures' WHERE work_item_id = 'two'",
		);
		expect(await routing(db, { features: actual })).toMatchObject([
			{ attempts: 2, successes: 1 },
		]);
		expect(await routing(db, { features: prediction })).toMatchObject([
			{ attempts: 1, successes: 1 },
		]);
		const report = await summarizeTaskLabels(db, {
			orgId: "org",
			now: Date.parse(LATER),
		});
		const sizeGroup = (workClass: string) =>
			report.groups.find(
				(row) => row.workClass === workClass && row.dimension === "size",
			);
		expect(sizeGroup("objective")).toMatchObject({
			agreementRate: 0,
			comparisons: [
				{ predicted: "small", realized: "large", attempts: 2 },
				{ predicted: "small", realized: null, attempts: 1 },
			],
		});
		expect(sizeGroup("maintenance")).toMatchObject({
			compared: 1,
			agreementRate: 1,
		});
		const plans = await explain(reads);
		expect(plans).toHaveLength(1);
		for (const plan of plans) {
			// Outcomes by the org's finished range, each Attempt by its key.
			expect(plan).toMatch(
				/Index Scan using idx_work_attempt_outcome_org_(kind_)?finished on work_attempt_outcomes\n\s+Index Cond: \(\(org_id = 'org'::text\) AND \(finished_at >= /,
			);
			expect(plan).toMatch(
				/Index Scan using \w+ on work_attempts\b[^\n]*\n\s+Index Cond: [^\n]*\(id = work_attempt_outcomes\.attempt_id\)/,
			);
			expect(plan).not.toMatch(/Seq Scan on work_attempt/);
		}
	});

	it("lists the rejection reason and marks only the earlier outcome as reworked on retry", async () => {
		const { db, seedWork, insertOutcomes } = await postgresFixture();
		await seedWork("work", { admissions: ["a1", "a2"] });
		const reason =
			"Accepted outcome incomplete: production verification is pending.";
		const { attempt: rejected } = await run(db, "work", {
			outcome: "rejected",
			summary: `Result:\n${reason}\nSee the run log.`,
		});
		const { data } = await listWorkItemAttempts(db, {
			orgId: "org",
			workItemId: "work",
		});
		expect(data).toMatchObject([
			{
				id: rejected.id,
				outcome: "rejected",
				summary: expect.stringContaining(`Failed: ${reason}\n`),
				metadata: { failureReason: reason },
			},
		]);

		const retriedAt = "2026-10-01T14:00:00.000Z";
		const second = await start(db, "work", {
			admissionKey: "a2",
			startedAt: retriedAt,
		});
		const outcomeRows = () =>
			db
				.select()
				.from(workAttemptOutcomes)
				.orderBy(workAttemptOutcomes.attemptNumber);
		expect(await outcomeRows()).toMatchObject([
			{ attemptId: rejected.id, reworkedAt: retriedAt },
		]);
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: "work",
			attemptId: second.attempt.id,
			executor: { type: "tedi", id: "worker" },
			outcome: "succeeded",
			settledAt: "2026-10-01T15:00:00.000Z",
		});
		expect(await outcomeRows()).toMatchObject([
			{ attemptId: rejected.id, reworkedAt: retriedAt },
			{ attemptId: second.attempt.id, reworkedAt: null },
		]);

		// A retry after a run that delivered nothing is not rework, and the
		// report names the tedi that ran.
		await insertOutcomes(
			(["expired", "failed", "waiting_on_user"] as const).map((outcome) => ({
				id: outcome,
				outcome,
				reworkedAt: retriedAt,
			})),
		);
		const report = await summarizeWorkAttemptOutcomes(db, {
			orgId: "org",
			includeReportMetrics: true,
		});
		expect(
			report.rows.map(({ model, attempts, reworked }) => ({
				model,
				attempts,
				reworked,
			})),
		).toEqual([
			{ model: "worker", attempts: 3, reworked: 0 },
			{ model: "worker", attempts: 2, reworked: 1 },
		]);
	});
});

it("keeps T3 turn evidence but excludes unverifiable tier charges from Work and routing", async () => {
	const { db, engine, insertOutcomes } = await postgresFixture();
	await engine.exec(`INSERT INTO provider_model_rate_versions
		(id,provider,model_id,deployment_scope,input_token_min,effective_from,
		input_microusd_per_million,output_microusd_per_million,cache_read_microusd_per_million,
		cache_write_microusd_per_million,currency,evidence_uri,evidence_digest,verified_at,
		published_at,published_by,change_reason)
		SELECT id,'example','model','test',minimum,'${NOW}',1,1,1,1,'USD','test','test',
		'${NOW}','${NOW}','test','test' FROM (VALUES ('base',0),('high',1000)) rates(id,minimum)`);
	await insertOutcomes(
		[
			{ rateVersionIds: ["base"] },
			{ rateVersionIds: ["high"] },
			{ rateVersionIds: ["base", "high"] },
			{ rateVersionIds: ["missing"] },
			{ rateVersionIds: [] },
			{ rateVersionIds: ["high"], pricingVersion: 2 },
		].map(({ rateVersionIds, pricingVersion }, i) => ({
			id: `turn-${i}`,
			workItemId: "turns",
			attemptNumber: i + 1,
			tool: "t3",
			model: "model",
			executorType: "external_agent" as const,
			tokensIn: 2000,
			costMicros: 2000000,
			estimatedCostUsd: 2,
			metadata: {
				costBasis: "metered_rate",
				actualCostMicros: 2000000,
				pricingVersion: pricingVersion ?? null,
				rateVersionIds,
			},
		})),
	);
	expect(await routing(db)).toMatchObject([
		{ attempts: 6, pricedAttempts: 2, costMicros: 4000000, tokensIn: 12000 },
	]);
	expect(
		(await summarizeWorkAttemptOutcomes(db, { orgId: "org" })).rows,
	).toMatchObject([
		{ succeeded: 6, pricedAttempts: 2, costPerSuccessMicros: null },
	]);
	expect(
		await summarizeRoutingWindowOutcomes(db, {
			orgId: "org",
			now: Date.parse(LATER),
		}),
	).toMatchObject([
		{ days7: { costMicros: null }, days30: { costMicros: null } },
	]);
	expect(
		(
			await sumWorkItemRunCosts(db, { orgId: "org", workItemIds: ["turns"] })
		).get("turns"),
	).toEqual({ runs: 6, usd: 4, unreported: 4 });
	expect(
		(await db.select().from(workAttemptOutcomes)).map(
			(row) => row.estimatedCostUsd,
		),
	).toEqual([2, 2, 2, 2, 2, 2]);
});

it("reads only metered tenant spend after the balance and splits out the new budget window", async () => {
	const { db, insertOutcomes } = await postgresFixture();
	const finish = "2026-10-02T01:00:00.000Z";
	const windowStart = "2026-10-02T00:00:00.000Z";
	const costs = [
		["already in balance", "org", NOW, "metered_rate", 50],
		["prior day", "org", LATER, "metered_rate", 2],
		["current day", "org", finish, "metered_rate", 3],
		["subscription", "org", finish, "subscription_share", 40],
		["other tenant", "other", finish, "metered_rate", 100],
	] as const;
	await insertOutcomes(
		costs.map(([id, orgId, finishedAt, costBasis, usd]) => ({
			id,
			orgId,
			executorType: "external_agent",
			executorId: "test",
			tool: "t3",
			model: "azure/gpt",
			costMicros: usd * 1_000_000,
			finishedAt,
			metadata: { costBasis, routing: { providerKey: "opencode/azure" } },
		})),
	);
	expect(
		await sumRoutingSpendSince(db, {
			orgId: "org",
			since: NOW,
			until: finish,
			windowStart,
		}),
	).toEqual([
		{
			tool: "t3",
			model: "azure/gpt",
			provider: "opencode/azure",
			costUsd: 5,
			windowUsd: 3,
		},
	]);
});

it("counts expired runner spend using the recovered receipt when present", async () => {
	const { db, insertOutcomes } = await postgresFixture();
	const expired = {
		outcome: "expired",
		executorType: "external_agent",
		tool: "t3",
		model: "azure/gpt",
		costMicros: 2_000_000,
	} as const;
	await insertOutcomes([
		{ ...expired, id: "unrecovered", metadata: { costBasis: "metered_rate" } },
		{
			...expired,
			id: "recovered",
			metadata: {
				costBasis: "unknown",
				recoveredRunnerMetrics: {
					costBasis: "metered_rate",
					actualCostMicros: 500_000,
					pricingVersion: 2,
				},
			},
		},
		{
			...expired,
			id: "subscription",
			metadata: {
				costBasis: "metered_rate",
				recoveredRunnerMetrics: {
					costBasis: "subscription_share",
					actualCostMicros: 750_000,
				},
			},
		},
	]);
	expect(
		await sumRoutingSpendSince(db, {
			orgId: "org",
			since: NOW,
			until: LATER,
			windowStart: LATER,
		}),
	).toMatchObject([{ costUsd: 2.5, windowUsd: 2.5 }]);
});

it("finds exact relay receipts on Postgres with the production collation", async () => {
	const locale = "en_US.UTF-8";
	const database = await createIsolatedDatabase(
		testPostgresUrl(),
		"template0",
		locale,
	);
	try {
		await applyMigrations(database.url, corePostgresMigrations());
		const pg = await createPostgresSessionStore(database.url);
		try {
			const { rows } = await pg.engine.query(
				`SELECT datcollate, datlocprovider FROM pg_database WHERE datname = current_database()`,
			);
			expect(rows).toEqual([{ datcollate: locale, datlocprovider: "c" }]);
			await pg.engine.exec(`SET session_replication_role = replica;
				INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at, metadata)
				VALUES ('relay', 'item', 'org', 'external_agent', 'agent', 'session', 'key', 'finished', 'succeeded', 1, '${NOW}', '${NOW}', '${LATER}',
					'{"runnerMetrics":{"costBasis":"subscription_share","estimatedCostUsd":2,"usage":{"input":100}}}');
				INSERT INTO tedi_call_costs (id, org_id, work_item_id, gateway_log_id, gateway_id, snapshot_at, model, estimated_cost_usd, cost_basis, input_tokens)
				VALUES ('relay-call', 'org', 'item', 'provider-key-attempt:relay:1', 'provider-key-attempt', '${NOW}', 'model', 0.5, 'gateway_reported', 300),
					('nearby-relay-call', 'org', 'item', 'provider-key-attempt:relay-2:1', 'provider-key-attempt', '${NOW}', 'model', 9, 'gateway_reported', 999);
				SET session_replication_role = origin;`);
			const input = { orgId: "org", from: NOW, to: LATER, hourly: true };
			const report = await readRunnerUsage(pg.db, input);
			expect(report.groups).toMatchObject([
				{
					harness: "external_agent",
					basis: "provider_receipt",
					runs: 1,
					costUsd: 0.5,
					input: 300,
				},
			]);
			// With so few receipts, a sequential scan can be cheaper. Show
			// that the planner can use both bounds as index conditions.
			await pg.engine.exec("SET enable_seqscan = off");
			const queries = buildRunnerUsageQueries(pg.db, input);
			for (const query of [queries.runs, queries.planRuns({ from: NOW })]) {
				const { sql, params } = query.toSQL();
				const plan = await pg.engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN (COSTS OFF) ${sql}`,
					params,
				);
				const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
				expect(text).toMatch(
					/idx_call_costs_gateway_log_id_byte_order[^\n]*\n\s+Index Cond:.*gateway_log_id.*>=.*gateway_log_id.*</,
				);
				expect(text).not.toMatch(/Seq Scan on tedi_call_costs/);
			}
		} finally {
			await pg.close();
		}
	} finally {
		await database.drop();
	}
}, 60_000);

it("reads the same runner usage from Postgres usage facts as from the full Attempt metadata", async () => {
	const { iso, at } = clock();
	const runner = {
		harness: "codex",
		tool: "codex",
		modelId: "gpt-test",
		usage: { input: 900, output: 90, cached: 300 },
	};
	const routed = {
		executor: "codex",
		modelProvider: "openai",
		model: "gpt-routed",
		configuredModel: "gpt-configured",
	};
	// Every metadata path the report reads, beside a large unrelated document.
	const metadata = {
		metered: {
			runnerMetrics: {
				...runner,
				costBasis: "metered_rate",
				estimatedCostUsd: 0.42,
			},
			routing: routed,
			runnerTelemetry: { provider: "openai", model: "gpt-telemetry" },
			transcript: "x".repeat(20_000),
		},
		plan: {
			runnerMetrics: {
				harness: "claude-code",
				tokensIn: 400,
				tokensOut: 40,
				cachedTokens: 100,
				costBasis: "subscription_share",
				subscription: weeklyReading(at, {
					before: 10,
					beforeAt: 0,
					after: 12,
					afterAt: 30,
				}),
				planUsageAtStart: { windows: [] },
			},
			runnerCostBasis: "subscription_share",
			agentHarness: "claude-code",
			runnerTelemetry: {
				executor: "claude-code",
				provider: "anthropic",
				model: "claude-test",
				finishedAt: iso(30),
			},
		},
		noTurn: { agentTurnStarted: false, routing: routed },
		unknown: {
			runnerMetrics: { ...runner, costBasis: "unknown", costReason: "no_rate" },
			routing: { ...routed, model: null },
		},
	};
	const statements: { sql: string }[] = [];
	const { db, engine, seedWork, detached } = await postgresFixture({
		onBatch: (batch) => void statements.push(...batch),
	});
	await seedWork("item", { projectId: "alpha", admissions: [] });
	// The usage facts triggers still fire with the admission guards skipped.
	await engine.exec(`ALTER TABLE work_attempts ENABLE ALWAYS TRIGGER work_attempts_usage_facts_insert;
		ALTER TABLE work_attempts ENABLE ALWAYS TRIGGER work_attempts_usage_facts_update;`);
	await detached(async () => {
		for (const [index, [id, value]] of Object.entries(metadata).entries()) {
			await engine.query(
				`INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at)
				VALUES ($1, 'item', 'org', 'external_agent', 'agent', $2, $3, 'finished', 'succeeded', $4, $5, $5, $6)`,
				[id, `session-${id}`, `key-${id}`, index + 1, iso(index), iso(30)],
			);
			await engine.query(
				"UPDATE work_attempts SET metadata = $1 WHERE id = $2",
				[value, id],
			);
		}
	});
	const read = async () => {
		const report = await usage(db, {
			from: iso(0),
			to: iso(60),
			hourly: false,
		});
		expect(report.groups).toHaveLength(4);
		return report;
	};
	const group = {
		bucket: "2026-10-02",
		harness: "codex",
		model: "gpt-test",
		unpricedReason: null,
		runs: 1,
		creditBackedCostUsd: null,
		input: 900,
		output: 90,
		cached: 300,
		cacheEligibleInput: 900,
	};
	const planCostUsd = expect.closeTo(0.933333, 6);
	// What the report reads from the full metadata documents.
	const expected = {
		cacheBreakdown: [],
		coverage: [{ reason: "no_subscription_allocation", runs: 1 }],
		groups: expect.arrayContaining([
			{
				...group,
				model: "gpt-routed",
				basis: "no_agent_turn",
				costUsd: 0,
				input: 0,
				output: 0,
				cached: null,
				cacheEligibleInput: null,
			},
			{ ...group, basis: "metered_rate", costUsd: 0.42 },
			{
				...group,
				harness: "claude-code",
				model: "claude-test",
				basis: "subscription_share",
				costUsd: planCostUsd,
				input: 400,
				output: 40,
				cached: 100,
				cacheEligibleInput: 400,
			},
			{
				...group,
				basis: null,
				unpricedReason: "no_subscription_allocation",
				costUsd: null,
			},
		]),
		unpriced: [
			{
				attemptId: "unknown",
				workItemId: "item",
				startedAt: iso(3),
				harness: "codex",
				model: "gpt-test",
				reason: "no_subscription_allocation",
			},
		],
		projects: [
			{
				projectId: "alpha",
				name: "Alpha",
				runs: 4,
				unpricedRuns: 1,
				costUsd: expect.closeTo(1.353333, 6),
			},
		],
		planMovement: [
			{
				provider: "anthropic",
				window: "weekly",
				resetAt: at(24 * 60),
				from: at(0),
				to: at(30),
				observedPercent: 2,
				observedUsd: planCostUsd,
				recordedAttemptCostUsd: 0,
				unpricedAttempts: 1,
				unexplainedUsd: planCostUsd,
			},
		],
	};
	const facts = await engine.query<{ attempt_id: string }>(
		"SELECT attempt_id FROM work_attempt_usage_facts WHERE facts::text NOT LIKE '%xxxx%'",
	);
	expect(facts.rows).toHaveLength(4);
	expect(await read()).toEqual(expected);
	// JIT compiling these reports took seconds per statement in production.
	expect(statements[0]?.sql).toContain("set_config('jit', 'off', true)");
	// An Attempt without a facts row falls back to its metadata.
	await engine.exec(
		"DELETE FROM work_attempt_usage_facts WHERE attempt_id = 'plan'",
	);
	expect(await read()).toEqual(expected);
	await engine.exec("DELETE FROM work_attempt_usage_facts");
	expect(await read()).toEqual(expected);
}, 60_000);
