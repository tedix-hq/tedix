import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade, type D1FacadeOptions } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPGlite } from "../../test/pglite-facade";
import {
	applyMigrations,
	corePostgresMigrations,
	createIsolatedDatabase,
	createPostgresSessionStore,
	testPostgresUrl,
} from "../../test/test-postgres";
import {
	workAttemptOutcomes,
	type NewWorkAttemptOutcomeRow,
} from "../../schema/work-items";
import { listWorkItemAttempts } from "./attempt-reads";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import {
	recordExpiredAttemptCost,
	recordRecoveredRunnerUsage,
} from "./expired-attempt-cost";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";
import { buildRunnerUsageQueries, readRunnerUsage } from "./runner-usage";
import { summarizeWorkCostVariance } from "./work-cost-variance";
import { sumWorkItemRunCosts } from "./work-run-costs";
import { summarizeTaskLabels } from "./task-label-report";
import {
	summarizeRoutingOutcomes,
	sumRoutingSpendSince,
} from "./routing-outcome-summaries";
import { listRoutingCalibrationAttempts } from "../routing-calibration";

type Db = ReturnType<typeof createDbQueryClient>;
type StartParams = Parameters<typeof startWorkItemAttempt>[1];
type SettleParams = Parameters<typeof settleWorkItemAttempt>[1];

const NOW = "2026-10-01T12:00:00.000Z";
const LATER = "2026-10-01T13:00:00.000Z";
const FOREVER = "2099-01-01T00:00:00.000Z";
const CONTRACT = '{"version":1,"doneLooksLike":"Done when it is delivered"}';

function fixture(options?: D1FacadeOptions) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture'),('other','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org','Worker','worker'),('other-worker','other','Other worker','other-worker'); INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('alpha','org','ALPHA','Alpha','2026-10-01T00:00:00.000Z')",
	);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite, options)) };
}

function seed(
	sqlite: DatabaseSync,
	id: string,
	options: {
		orgId?: string;
		executorId?: string;
		riskLevel?: string;
		projectId?: string;
		metadata?: string;
		admissions?: string[];
		admissionWindow?: { decidedAt: string; expiresAt: string };
	} = {},
) {
	const { orgId = "org", executorId = "worker", projectId } = options;
	const { decidedAt = NOW, expiresAt = FOREVER } =
		options.admissionWindow ?? {};
	sqlite.exec(`INSERT INTO work_items
		(id,org_id,title,disposition,work_kind,risk_level,project_id,acceptance_contract,accountable_owner_type,accountable_owner_id,metadata,created_at,accepted_at,work_class,objective_id,admission_spec_revision)
		VALUES ('${id}','${orgId}','${id}','accepted','coding','${options.riskLevel ?? "medium"}',${projectId ? `'${projectId}'` : "NULL"},'${CONTRACT}','system','test','${options.metadata ?? "{}"}','${NOW}','${NOW}','objective','objective','test-revision')`);
	for (const admission of options.admissions ?? ["a1"]) {
		sqlite.exec(`INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission-${id}-${admission}','${orgId}','${id}',1,'test-revision','tedi','${executorId}','admitted','${decidedAt}','${expiresAt}','${NOW}')`);
	}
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

async function insertOutcomes(
	db: Db,
	rows: (Partial<NewWorkAttemptOutcomeRow> & { id: string })[],
) {
	for (const row of rows) {
		await db.insert(workAttemptOutcomes).values({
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
		});
	}
}

function seedExternalRunner(
	sqlite: DatabaseSync,
	workItemId: string,
	expiresAt = FOREVER,
	work?: Parameters<typeof seed>[2],
) {
	seed(sqlite, workItemId, { ...work, admissions: [] });
	// The session's host harness and the route's model executor can differ.
	sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,status) VALUES('runner','org','runner','Runner','api_key','binding','system','tedix','active');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','runner','t3:thread','t3','1','opencode','test-model','1','verified','${NOW}','${NOW}');
		INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES('admission-${workItemId}-a1','org','${workItemId}',1,'test-revision','external_agent','runner','session','t3:thread','admitted','${NOW}','${expiresAt}','${NOW}');`);
	return {
		executor: { type: "external_agent", id: "runner" },
		sessionId: "session",
		externalSessionKey: "t3:thread",
	} as const;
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
		const { sqlite, db } = fixture();
		seed(sqlite, "cost-work");
		const addAttempt = sqlite.prepare(
			`INSERT INTO work_attempt_outcomes
			 (id, org_id, work_item_id, attempt_id, attempt_number, work_kind, risk_level, executor_type, executor_id, tool, model, started_at, finished_at, outcome)
			 VALUES (?, 'org', 'cost-work', ?, ?, 'coding', 'medium', 'tedi', 'worker', 'tedi', ?, ?, ?, 'succeeded')`,
		);
		for (let attempt = 1; attempt <= 501; attempt++) {
			const id = `attempt-${attempt}`;
			addAttempt.run(id, id, attempt, `model-${attempt}`, NOW, LATER);
		}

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
		const { sqlite, db } = fixture();
		const since = "2026-10-02T00:00:00.000Z";
		const completedAt = "2026-10-02T12:00:00.000Z";
		const complete = sqlite.prepare(
			"UPDATE work_items SET disposition = 'completed', completed_at = ? WHERE id = ?",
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
		const attempts = [
			["retried", 1, NOW, "failed", 1_000_000, 0.5],
			["retried", 2, since, "succeeded", 2_000_000, 0.25],
			["first-try", 1, since, "succeeded", 4_000_000, 1],
			["still-open", 1, since, "failed", 8_000_000, 0.1],
			["still-open", 2, since, "failed", null, null],
			["previous-period", 1, NOW, "succeeded", 16_000_000, 3],
			["unpriced", 1, since, "succeeded", null, null],
		] as const;
		await insertOutcomes(db, [
			...attempts.map(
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
			),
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
			await run(db, id, {
				orgId,
				executor: { type: "tedi", id: executorId },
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
		const read = await usage(db);
		const bounded = await usage(db, { groupsDeadline: Date.now() + 9_000 });
		expect(bounded.groups).toEqual(read.groups);
		const tokens = { bucket: "2026-10-01T12", input: 8, output: 2, cached: 3 };
		expect(read.groups).toHaveLength(2);
		expect(read.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ ...tokens, costUsd: 0, runs: 1 }),
				expect.objectContaining({ ...tokens, costUsd: null, basis: null }),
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
			{ projectId: null, name: null, runs: 1, unpricedRuns: 1, costUsd: null },
		]);
	});

	it("uses only exact native run receipts and leaves a partially priced run unpriced", async () => {
		const plans: string[] = [];
		const { sqlite, db } = fixture({
			onPrepare(query, source) {
				if (!query.includes("tedi_call_costs")) return;
				const steps = source
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...Array(query.match(/\?/g)?.length ?? 0).fill(null)) as {
					detail: string;
				}[];
				plans.push(steps.map(({ detail }) => detail).join("\n"));
			},
		});
		for (const id of ["complete", "partial", "never-started"]) {
			seed(sqlite, id);
			await run(db, id, {
				runId: `run-${id}`,
				outcome: "failed",
				settledAt: "2026-10-01T12:15:00.000Z",
				metadata: id === "never-started" ? { agentTurnStarted: false } : {},
			});
		}
		const insert = sqlite.prepare(
			`INSERT INTO tedi_call_costs
			 (id, gateway_log_id, gateway_id, org_id, tedi_id, run_id, work_item_id, snapshot_at, model, input_tokens, output_tokens, estimated_cost_usd, cost_basis, billing_reservation_id)
			 VALUES ('call-' || ?1, 'log-' || ?1, 'test', ?2, ?3, ?4, ?5, '${NOW}', 'opencode/amazon-bedrock/test-model', 8, 2, ?6,
			   CASE WHEN ?6 IS NULL THEN 'unknown' ELSE 'governed_estimate' END, CASE ?1 WHEN 1 THEN 'test-reservation' END)`,
		);
		for (const row of [
			[1, "org", "worker", "run-complete", "complete", 0.25],
			[2, "org", "worker", "run-partial", "partial", 0.5],
			[3, "org", "worker", "run-partial", "partial", null],
			[4, "other", "other-worker", "run-complete", "complete", 42],
			[5, "org", "worker", "different-attempt", "complete", 42],
		] as const)
			insert.run(...row);
		const report = await usage(db);
		expect(plans.length).toBeGreaterThan(0);
		const indexed =
			/SEARCH tedi_call_costs USING INDEX idx_call_costs_(run|gateway_log_id)/;
		for (const plan of plans) expect(plan).toMatch(indexed);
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
		expect(page.groups).toEqual(report.groups);
		const split = "2026-10-01T12:10:00.000Z";
		plans.length = 0;
		const bedrockPage = await usage(db, {
			groupsDeadline: Date.now() + 9_000,
			bedrockWindow: { from: NOW, to: split },
		});
		expect(plans.at(-1)).toMatch(indexed);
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
		const { sqlite, db } = fixture();
		const expiresAt = "2026-10-01T12:05:00.000Z";
		const session = seedExternalRunner(sqlite, "recovered", expiresAt);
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
			},
		};
		expect(
			await recordRecoveredRunnerUsage(db, { ...recovered, orgId: "other" }),
		).toBe(false);
		expect(await recordRecoveredRunnerUsage(db, recovered)).toBe(true);
		expect(await recordRecoveredRunnerUsage(db, recovered)).toBe(false);
		expect((await usage(db)).groups).toMatchObject([
			{
				runs: 1,
				costUsd: 0.5,
				input: 100,
				output: 20,
				cached: 10,
				basis: "metered_rate",
			},
		]);
		const insert = sqlite.prepare(`INSERT INTO tedi_call_costs
			(id, gateway_log_id, gateway_id, org_id, work_item_id, snapshot_at, model, input_tokens, output_tokens, cache_read_tokens, estimated_cost_usd, cost_basis)
			VALUES (?1, 'provider-key-attempt:' || ?2 || ':' || ?1, 'provider-key-attempt', ?3, 'recovered', '${NOW}', 'test-model', 8, 2, 1, ?4, 'governed_estimate')`);
		insert.run("other-work-attempt", `${attempt.id}-later`, "org", 5);
		insert.run("foreign-org", attempt.id, "other", 5);
		insert.run("exact-attempt", attempt.id, "org", 0.25);
		expect((await usage(db)).groups).toMatchObject([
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
		const { sqlite, db } = fixture();
		const { at, iso } = clock();
		// Expired runs keep the last runner sample the lease sweep finds.
		for (const [id, executor, modelProvider, modelId, input] of [
			["expired-bedrock", "t3", "opencode", "bedrock-haiku", 50],
			["expired-codex", "codex", "openai", "gpt-6.2-sol", 300],
		] as const) {
			seed(sqlite, id, {
				projectId: "alpha",
				admissionWindow: { decidedAt: iso(-10), expiresAt: iso(3) },
			});
			const metadata = JSON.stringify({
				routing: { executor, modelProvider },
				runnerMetrics: { modelId, usage: { input, output: 0 } },
			});
			sqlite.exec(`INSERT INTO work_attempts
				(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
				VALUES ('attempt-${id}','admission-${id}-a1','${id}','org','tedi','worker','running',1,'${iso(0)}','${iso(1)}','${iso(3)}','${metadata}')`);
		}
		sqlite.exec(`INSERT INTO work_budget_envelopes
			(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at)
			VALUES ('envelope','org','work_item','expired-bedrock',10000000,2000000,'${iso(-10)}');
		INSERT INTO work_budget_reservations
			(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at)
			VALUES ('budget','org','admission-expired-bedrock-a1','expired-bedrock','envelope',1,2000000,'active','${iso(-10)}','${iso(3)}');
		UPDATE work_budget_reservations SET consumed_micros=1200, version=2 WHERE id='budget';`);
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
		expect(await routing(db, { since: iso(-1), until: iso(6) })).toEqual([]);
		await recordExpiredAttemptCost(db, {
			attemptId: "attempt-expired-bedrock",
			orgId: "org",
			costBasis: "metered_rate",
			estimatedCostUsd: 0.25,
			rateVersionIds: [],
			costTypeSegments: null,
		});
		seed(sqlite, "settled-codex", { projectId: "alpha" });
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

	it("shares each weekly increase once across native and hosted runs by token count", async () => {
		const { sqlite, db } = fixture();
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
			seed(sqlite, id, id === "claude" ? {} : { projectId: "alpha" });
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
		for (const hourly of [true, false]) {
			const { groups, unpriced, planMovement, projects } = await usage(db, {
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
			).toMatchObject({ input: 900, costUsd: 1 });
			expect(unpriced).toEqual([]);
			// Overlapping hosted runs share one group per bucket.
			const hostedRuns = hosted.map(({ runs }) => runs).sort();
			expect(hostedRuns).toEqual(hourly ? [1, 2] : [3]);
			expect(groups.reduce((sum, group) => sum + group.runs, 0)).toBe(6);
			// Allocated subscription cost lands in the same project rollup.
			expect(projects).toMatchObject([
				{ projectId: "alpha", runs: 5, unpricedRuns: 0 },
				{ projectId: null, runs: 1, unpricedRuns: 0 },
			]);
			expect(projects[0]!.costUsd).toBeCloseTo(8);
			expect(projects[1]!.costUsd).toBeCloseTo(3.266667);
		}
	});

	it("prices Claude's shared weekly movement from launch readings with drifting resets", async () => {
		const { sqlite, db } = fixture();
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
			seed(sqlite, id);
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

		const { groups, unpriced } = await usage(db, {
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
		expect(unpriced.map((row) => row.workItemId)).toEqual(["observer"]);
	});

	it("keeps the previous quota reading and charges only the in-report movement across native and hosted runs", async () => {
		const { sqlite, db } = fixture();
		const { at, iso } = clock();
		const beforeMidnight = { before: 7, after: 12, beforeAt: -15, afterAt: -5 };
		const afterMidnight = { before: 27, after: 27, beforeAt: 3, afterAt: 4 };
		for (const [harness, begin, end, reading] of [
			["previous", -15, -6, beforeMidnight],
			["codex", -2, 1, afterMidnight],
			["t3", 0, 2, afterMidnight],
		] as const) {
			seed(sqlite, harness);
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

	it("records an expired external Attempt with its routed harness, task features, and usage", async () => {
		const { sqlite, db } = fixture();
		const session = seedExternalRunner(sqlite, "work", FOREVER, {
			riskLevel: "low",
			projectId: "project",
			metadata: JSON.stringify({
				size: "m",
				tags: ["ui", "api"],
				complexity: "hard",
				routingRisk: "high",
				labelReason: "Requires changes to payment permissions.",
			}),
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
		const settled = await settleWorkItemAttempt(db, {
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
					tokensIn: 1200,
					tokensOut: 340,
					usage: usageSample,
					costBasis: "metered_rate",
					estimatedCostUsd: 0.5,
					rateVersionIds: ["rate-1"],
				},
				runnerTelemetry: {
					model: "model-telemetry",
					reasoningEffort: "low",
					tools: { read_file: 6, run_command: 2 },
					usageSamples: [
						{ ...usageSample, model: "model-served", cacheWrite: 120 },
					],
				},
			},
		});
		expect(await db.select().from(workAttemptOutcomes)).toMatchObject([
			{
				attemptId: settled.attempt.id,
				orgId: "org",
				admissionId: "admission-work-a1",
				riskLevel: "low",
				projectId: "project",
				size: "m",
				tags: ["ui", "api"],
				workItemVersion: 3,
				tool: "codex",
				model: "model-served",
				effort: "high",
				decider: "clef",
				tokensIn: 1200,
				tokensOut: 340,
				costMicros: 400_000,
				estimatedCostUsd: 0.5,
				startedAt: NOW,
				finishedAt: LATER,
				wallTimeMs: 3_600_000,
				outcome: "expired",
				reworkedAt: null,
				metadata: {
					usage: usageSample,
					cachedTokens: 250,
					reasoningTokens: 50,
					cacheWriteTokens: 120,
					tools: { read_file: 6, run_command: 2 },
					costBasis: "metered_rate",
					workLabels: {
						complexity: "hard",
						risk: "high",
						reason: "Requires changes to payment permissions.",
						priority: "normal",
					},
				},
			},
		]);
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			harness: "codex",
			reportedCostUsd: 0.4,
		});
	});

	it("learns from model failures but excludes failures the model does not own", async () => {
		const { sqlite, db } = fixture();
		const agent = { failureSource: "agent", usage: { input: 10, output: 5 } };
		const cases = [
			["success", "succeeded", null, {}],
			["model", "failed", "model", agent],
			["verdict", "rejected", "model", {}],
			["runner", "failed", "infrastructure", { failureSource: "runner" }],
			["platform", "rejected", "infrastructure", { failureSource: "tedix" }],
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
			seed(sqlite, id);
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
				rawAttempts: 13,
				excludedFailures: { dispatch: 2, infrastructure: 5, unknown: 3 },
			},
		]);
		const calibration = await listRoutingCalibrationAttempts(db, {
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
		const { sqlite, db } = fixture();
		for (const id of ["confirmed", "refuted", "sent-back", "pending"]) {
			seed(sqlite, id);
			await run(db, id);
		}
		sqlite.exec(
			"UPDATE work_attempt_outcomes SET outcome = 'landed_unverified'",
		);
		const summary = async () =>
			(await routing(db, { until: "2026-10-02T00:00:00.000Z" }))[0]!;
		// [attempts, successes, verified successes, self-reported successes]
		const counts = (row: Awaited<ReturnType<typeof summary>>) => [
			row.attempts,
			row.successes,
			row.verifiedSuccesses,
			row.selfReportedSuccesses,
		];
		const before = await summary();
		expect(counts(before)).toEqual([4, 4, 0, 4]);
		expect(before.weightedSuccesses).toBeCloseTo(before.weightedAttempts / 2);
		const event = sqlite.prepare(
			"INSERT INTO work_events (id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES (?,'org',?,?,'system','check',?,'2026-10-01T14:00:00.000Z')",
		);
		const check = '{"verification":{"method":"check"}}';
		event.run("passed", "confirmed", "work.completed", check);
		event.run("failed", "refuted", "work.review_failed", "{}");
		// A send-back refutes only its own Attempt's landing.
		sqlite.exec(
			"INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at) SELECT 'returned','org','sent-back',attempt_id,'work.hand_in_sent_back','user','approver','{}','2026-10-01T14:00:00.000Z' FROM work_attempt_outcomes WHERE work_item_id = 'sent-back'",
		);
		const after = await summary();
		expect(counts(after)).toEqual([4, 2, 1, 1]);
		// One full and one half success out of four equally weighted results.
		expect(after.weightedSuccesses).toBeCloseTo(
			(after.weightedAttempts * 1.5) / 4,
		);
	});

	it("reports repeated labeling errors by Work class and matches settled observations", async () => {
		const plans = new Map<string, string>();
		const { sqlite, db } = fixture({
			onPrepare(query, source) {
				const kind = query.includes('"label_attempts"')
					? "report"
					: query.includes('"g_weighted_attempts"') &&
						  query.includes("realizedTaskFeatures")
						? "match"
						: null;
				if (!kind || plans.has(kind)) return;
				const params = Array.from(
					{ length: query.match(/\?/g)?.length ?? 0 },
					() => "fixture",
				);
				const steps = source
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...params) as { detail: string }[];
				plans.set(kind, steps.map((step) => step.detail).join("\n"));
			},
		});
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
			seed(sqlite, id);
			sqlite
				.prepare("UPDATE work_items SET work_class = ? WHERE id = ?")
				.run(workClass, id);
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
		seed(sqlite, "running");
		await start(db, "running");
		// Exercise older outcome rows that still have their original Attempt.
		sqlite.exec(
			"UPDATE work_attempt_outcomes SET metadata = json_remove(metadata, '$.realizedTaskFeatures') WHERE work_item_id = 'two'",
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
		const group = (workClass: string, dimension: string) =>
			report.groups.find(
				(row) => row.workClass === workClass && row.dimension === dimension,
			);
		for (const [dimension, predicted, realized] of [
			["difficulty", "mechanical", "hard"],
			["area", "other", "api"],
			["size", "small", "large"],
			["effort", "small", "large"],
		] as const) {
			expect(group("objective", dimension)).toMatchObject({
				compared: 2,
				matched: 0,
				agreementRate: 0,
				comparisons: [
					{ predicted, realized, attempts: 2 },
					{ predicted, realized: null, attempts: 1 },
				],
			});
			expect(group("maintenance", dimension)).toMatchObject({
				compared: 1,
				matched: 1,
				agreementRate: 1,
			});
		}
		for (const kind of ["report", "match"]) {
			expect(plans.get(kind)).toMatch(
				/SEARCH work_attempt_outcomes USING INDEX idx_work_attempt_outcome_org_finished/,
			);
			expect(plans.get(kind)).toMatch(
				/SEARCH work_attempts USING INDEX sqlite_autoindex_work_attempts_1/,
			);
		}
	});

	it("lists the rejection reason and marks only the earlier outcome as reworked on retry", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", { admissions: ["a1", "a2"] });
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
				summary: expect.stringMatching(
					/^Failed: Accepted outcome incomplete: production verification is pending\.\n/,
				),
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
	});
});

it("reads only metered tenant spend after the balance and splits out the new budget window", async () => {
	const { db } = fixture();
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
		db,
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

it("counts exact runner receipts on Postgres with the production collation", async () => {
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
				INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, run_id, runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at, metadata)
				VALUES ('native', 'item', 'org', 'tedi', 'worker', NULL, NULL, 'run-1', 'finished', 'succeeded', 1, '${NOW}', '${NOW}', '${LATER}', '{}'),
					('relay', 'item', 'org', 'external_agent', 'agent', 'session', 'key', NULL, 'finished', 'succeeded', 2, '${NOW}', '${NOW}', '${LATER}',
					'{"runnerMetrics":{"costBasis":"subscription_share","estimatedCostUsd":2,"usage":{"input":100}}}');
				INSERT INTO tedi_call_costs (id, org_id, tedi_id, run_id, work_item_id, gateway_log_id, gateway_id, snapshot_at, model, estimated_cost_usd, cost_basis, input_tokens)
				VALUES ('native-call', 'org', 'worker', 'run-1', 'item', 'log-1', 'gw', '${NOW}', 'model', 0.25, 'gateway_reported', 0),
					('relay-call', 'org', NULL, NULL, 'item', 'provider-key-attempt:relay:1', 'provider-key-attempt', '${NOW}', 'model', 0.5, 'gateway_reported', 300),
					('nearby-relay-call', 'org', NULL, NULL, 'item', 'provider-key-attempt:relay-2:1', 'provider-key-attempt', '${NOW}', 'model', 9, 'gateway_reported', 999),
					('same-item-call', 'org', 'worker', 'run-2', 'item', 'log-2', 'gw', '${NOW}', 'model', 9, 'gateway_reported', 999);
				SET session_replication_role = origin;`);
			const metadata = await pg.engine.query(
				"SELECT jsonb_typeof(metadata) AS type FROM work_attempts WHERE id = 'relay'",
			);
			expect(metadata.rows).toEqual([{ type: "object" }]);
			const input = { orgId: "org", from: NOW, to: LATER, hourly: true };
			const report = await readRunnerUsage(pg.db, input);
			expect(report.groups).toHaveLength(2);
			expect(report.groups).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						harness: "tedi",
						basis: "provider_receipt",
						runs: 1,
						costUsd: 0.25,
					}),
					expect.objectContaining({
						harness: "external_agent",
						basis: "provider_receipt",
						runs: 1,
						costUsd: 0.5,
						input: 300,
					}),
				]),
			);
			// With only four receipts, a sequential scan can be cheaper. Show
			// that the planner can use both bounds as index conditions.
			await pg.engine.exec("SET enable_seqscan = off");
			for (const query of buildRunnerUsageQueries(pg.db, input)) {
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

it("reads the same runner usage from Postgres usage facts as from D1 metadata", async () => {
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
	const rows = Object.keys(metadata).map(
		(id, index) =>
			`('${id}', 'item', 'org', 'external_agent', 'agent', 'session-${id}', 'key-${id}', 'finished', 'succeeded', ${index + 1}, '${iso(index)}', '${iso(index)}', '${iso(30)}')`,
	);
	const insert = `INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at) VALUES ${rows.join(", ")};`;
	const updates = Object.entries(metadata)
		.map(
			([id, value]) =>
				`UPDATE work_attempts SET metadata = '${JSON.stringify(value)}' WHERE id = '${id}';`,
		)
		.join("\n");
	const read = (db: Db) =>
		usage(db, { from: iso(0), to: iso(60), hourly: false });

	const { sqlite, db: d1 } = fixture();
	seed(sqlite, "item", { projectId: "alpha" });
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_attempt_admission_update_guard;
		${insert}
		${updates}`);
	const statements: { sql: string }[] = [];
	const pg = await createMigratedPGlite({
		onBatch: (batch) => void statements.push(...batch),
	});
	try {
		// The usage facts triggers still fire with the admission guards skipped.
		await pg.engine
			.exec(`ALTER TABLE work_attempts ENABLE ALWAYS TRIGGER work_attempts_usage_facts_insert;
			ALTER TABLE work_attempts ENABLE ALWAYS TRIGGER work_attempts_usage_facts_update;
			SET session_replication_role = replica;
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Fixture', 'fixture');
			INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('alpha', 'org', 'ALPHA', 'Alpha', '${iso(0)}');
			INSERT INTO work_items (id, org_id, title, project_id, created_at) VALUES ('item', 'org', 'Work', 'alpha', '${iso(0)}');
			${insert}
			${updates}
			SET session_replication_role = origin;`);
		const expected = await read(d1);
		expect(expected.groups.length).toBeGreaterThan(2);
		expect(expected.planMovement.length).toBeGreaterThan(0);
		const facts = await pg.engine.query<{ attempt_id: string }>(
			"SELECT attempt_id FROM work_attempt_usage_facts WHERE facts::text NOT LIKE '%xxxx%'",
		);
		expect(facts.rows).toHaveLength(4);
		expect(await read(pg.db)).toEqual(expected);
		// JIT compiling these reports took seconds per statement in production.
		expect(statements[0]?.sql).toContain("set_config('jit', 'off', true)");
		// An Attempt without a facts row falls back to its metadata.
		await pg.engine.exec(
			"DELETE FROM work_attempt_usage_facts WHERE attempt_id = 'plan'",
		);
		expect(await read(pg.db)).toEqual(expected);
	} finally {
		await pg.close();
	}
}, 60_000);
