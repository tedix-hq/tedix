import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade, type D1FacadeOptions } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPGlite } from "../../test/pglite-facade";
import { workAttemptOutcomes } from "../../schema/work-items";
import { listWorkItemAttempts } from "./attempt-reads";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import {
	recordExpiredAttemptCost,
	recordRecoveredRunnerUsage,
} from "./expired-attempt-cost";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";
import {
	readRunnerUsage,
	summarizeWorkCostVariance,
	sumWorkItemRunCosts,
} from "./work-cost-queries";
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
			[undefined, 500],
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

	it("counts each completed item once and includes its earlier retries in the project cost", async () => {
		const { sqlite, db } = fixture();
		const since = "2026-10-02T00:00:00.000Z";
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
			until: "2026-10-03T00:00:00.000Z",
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
		const { sqlite, db } = fixture();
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
		const plans: string[][] = [];
		const reportDb = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					if (!query.includes("tedi_call_costs")) return;
					const rows = sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...Array(query.match(/\?/g)?.length ?? 0).fill(null));
					plans.push(rows.map((row) => String(row.detail)));
				},
			}),
		);
		const report = await usage(reportDb);
		expect(plans).toHaveLength(4);
		const indexed =
			/SEARCH tedi_call_costs USING INDEX idx_call_costs_(run|gateway_log_id)/;
		for (const plan of plans) expect(plan.join("\n")).toMatch(indexed);
		expect(report.groups).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					basis: "provider_receipt",
					costUsd: 0.25,
					creditBackedCostUsd: 0.25,
					runs: 1,
					input: 8,
					output: 2,
					model: "opencode/amazon-bedrock/test-model",
				}),
				expect.objectContaining({ basis: "no_agent_turn", costUsd: 0 }),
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
		const page = await usage(db, { unpricedBefore: report.unpriced[0] });
		expect(page.unpriced).toEqual([]);
		expect(page.groups).toEqual(report.groups);
		const split = "2026-10-01T12:10:00.000Z";
		const bedrockPage = await usage(reportDb, {
			groupsDeadline: Date.now() + 9_000,
			bedrockWindow: { from: NOW, to: split },
		});
		expect(plans.at(-1)?.join("\n")).toMatch(indexed);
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

	it("attributes expired external_agent runs to their routed harness instead of external_agent", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "expired-codex", { admissions: [] });
		sqlite.exec(
			`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,status) VALUES('any-local','org','any-local','Any Local','api_key','binding','system','tedix','active');
			 INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES('ext-session','org','any-local','codex:ext-session','codex','1','openai','gpt-6.2-sol','1','verified','active','${NOW}','${NOW}');
			 INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES('admission-expired-codex-a1','org','expired-codex',1,'test-revision','external_agent','any-local','ext-session','codex:ext-session','admitted','${NOW}','${FOREVER}','${NOW}');`,
		);
		const session = {
			executor: { type: "external_agent", id: "any-local" },
			sessionId: "ext-session",
			externalSessionKey: "codex:ext-session",
		} as const;
		const tokens = { input: 500, cached: 400, output: 10 };
		const started = await start(db, "expired-codex", {
			...session,
			metadata: { routing: { executor: "codex", model: "gpt-6.2-sol" } },
		});
		const settled = await settleWorkItemAttempt(db, {
			...session,
			orgId: "org",
			workItemId: "expired-codex",
			attemptId: started.attempt.id,
			outcome: "expired",
			settledAt: "2026-10-01T12:06:00.000Z",
			metadata: { runnerMetrics: { modelId: "gpt-6.2-sol", usage: tokens } },
		});
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			harness: "codex",
			tool: "codex",
			modelId: "gpt-6.2-sol",
		});
		expect((await usage(db)).groups).toEqual([
			expect.objectContaining({
				...tokens,
				harness: "codex",
				model: "gpt-6.2-sol",
			}),
		]);
	});

	it("reconciles an expired runner once and uses an exact late gateway receipt", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "recovered", { admissions: [] });
		sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('runner','org','runner','Runner','api_key','binding','user','owner');
			INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','runner','t3:thread','t3','1','opencode','test-model','1','verified','${NOW}','${NOW}');
			INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES('admission-recovered-a1','org','recovered',1,'test-revision','external_agent','runner','session','t3:thread','admitted','${NOW}','2026-10-01T12:05:00.000Z','${NOW}');
			INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES ('attempt-recovered','admission-recovered-a1','recovered','org','external_agent','runner','session','t3:thread','running',1,'${NOW}','${NOW}','2026-10-01T12:05:00.000Z',
				'{"routing":{"executor":"t3","modelProvider":"opencode","model":"test-model"}}')`);
		await sweepElapsedWorkAttempts(db, { now: "2026-10-01T12:06:00.000Z" });
		expect((await usage(db)).groups[0]?.unpricedReason).toBe(
			"expired_without_usage",
		);
		const recovered = {
			orgId: "org",
			workItemId: "recovered",
			attemptId: "attempt-recovered",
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
		insert.run("other-work-attempt", "attempt-recovered-later", "org", 5);
		insert.run("foreign-org", "attempt-recovered", "other", 5);
		insert.run("exact-attempt", "attempt-recovered", "org", 0.25);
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

	it("prices expired runs from their outcome row and plan runs from the provider's weekly movement", async () => {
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
		const swept = await sweepElapsedWorkAttempts(db, { now: iso(5) });
		expect(swept.expired).toBe(2);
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
		const { groups, unpriced, projects } = await usage(db, {
			from: iso(-1),
			to: iso(60),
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
			 VALUES (?1, ?2, ?3, 'attempt-' || ?1, 1, 'coding', 'medium', 'tedi', 'worker', ?4, '${NOW}', '${NOW}', 'succeeded',
			   CASE WHEN ?5 IS NULL THEN '{}' ELSE json_object('costBasis', ?5) END)`,
		);
		for (const row of [
			["a1", "org", "priced", 0.5, "metered_rate"],
			["a2", "org", "priced", 0.25, "metered_rate"],
			["b1", "org", "partial", 0.1, "metered_rate"],
			["b2", "org", "partial", null, null],
			["c1", "org", "unpriced", 0, "unknown"],
			["d1", "other", "priced", 9, "metered_rate"],
		] as const)
			insert.run(...row);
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
		const harnesses = groups.map(({ harness }) => harness).sort();
		expect(harnesses).toEqual(["codex", "t3"]);
		for (const group of groups) {
			expect(group).toMatchObject({
				bucket: "2026-10-02",
				basis: "subscription_share",
				input: 100,
			});
			expect(group.costUsd).toBeCloseTo(3.5);
		}
		expect(unpriced).toEqual([]);
	});

	it("settle writes one row with task features, settings, usage and result", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", {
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
		const settled = await run(db, "work", {
			costMicros: 400_000,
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
					usage: usageSample,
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
						{ ...usageSample, model: "model-served", cacheWrite: 120 },
					],
				},
			},
		});
		const rows = await db
			.select()
			.from(workAttemptOutcomes)
			.where(eq(workAttemptOutcomes.attemptId, settled.attempt.id));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: "org",
			admissionId: "admission-work-a1",
			riskLevel: "low",
			projectId: "project",
			size: "m",
			tags: ["ui", "api"],
			workItemVersion: 3,
			tool: "devin",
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
			outcome: "succeeded",
			reworkedAt: null,
		});
		const normalized = {
			usage: usageSample,
			cachedTokens: 250,
			reasoningTokens: 50,
			cacheWriteTokens: 120,
			tools: { read_file: 6, run_command: 2 },
		};
		expect(rows[0]?.metadata).toMatchObject({
			...normalized,
			routing: { executor: "devin" },
			costBasis: "metered_rate",
			workLabels: {
				complexity: "hard",
				risk: "high",
				reason: "Requires changes to payment permissions.",
				priority: "normal",
			},
		});
		expect(settled.attempt.metadata.runnerMetrics).toMatchObject({
			...normalized,
			reportedCostUsd: 0.4,
		});
	});

	it("lists the settlement outcome as the reason for a newly rejected Attempt", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "incomplete");
		const reason =
			"Accepted outcome incomplete: production verification is pending.";
		const { attempt } = await run(db, "incomplete", {
			outcome: "rejected",
			summary: `Result:\n${reason}\nSee the run log.`,
		});

		const { data } = await listWorkItemAttempts(db, {
			orgId: "org",
			workItemId: "incomplete",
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

	it("learns from model failures but excludes failures the model does not own", async () => {
		const { sqlite, db } = fixture();
		const agent = { failureSource: "agent", usage: { input: 10, output: 5 } };
		const cases = [
			["success", "succeeded", {}],
			["model", "failed", agent],
			["verdict", "rejected", {}],
			["runner", "failed", { failureSource: "runner" }],
			["platform", "rejected", { failureSource: "tedix" }],
			["environment", "failed", { failureClass: "environment" }],
			["capacity", "rejected", { routing: { capacityRefused: true } }],
			["credential", "failed", { failureCategory: "credential_exchange" }],
			[
				"store",
				"failed",
				{ ...agent, failureReason: "Failed to execute statement" },
			],
			[
				"provider",
				"failed",
				agent,
				"Result:\nThe provider could not start this turn. Retry the turn.",
			],
			["no-usage", "failed", { failureSource: "agent" }],
			["unreadable", "failed", agent, "Result:\nNo final message"],
			["no-provenance", "failed", {}],
			["cancelled", "cancelled", {}],
		] as const;
		for (const [id, outcome, metadata, summary] of cases) {
			seed(sqlite, id);
			await run(db, id, { outcome, metadata, summary });
		}
		expect(await routing(db)).toMatchObject([
			{
				attempts: 3,
				successes: 1,
				rawAttempts: 13,
				excludedFailures: { dispatch: 2, infrastructure: 5, unknown: 3 },
			},
		]);
		// Calibration reads the same attribution for each Attempt.
		sqlite.exec(
			`UPDATE work_attempt_outcomes SET metadata = json_set(coalesce(metadata, '{}'), '$.routing', json_object('decisionId', work_item_id))`,
		);
		const calibration = await listRoutingCalibrationAttempts(db, {
			since: NOW,
			until: LATER,
		});
		expect(
			Object.fromEntries(
				calibration.map((row) => [row.decisionId, row.failureAttribution]),
			),
		).toEqual({
			success: null,
			model: "model",
			verdict: "model",
			runner: "infrastructure",
			platform: "infrastructure",
			environment: "infrastructure",
			capacity: "dispatch",
			credential: "dispatch",
			store: "infrastructure",
			provider: "infrastructure",
			"no-usage": "unknown",
			unreadable: "unknown",
			"no-provenance": "unknown",
		});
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

	it("a later admitted Attempt stamps reworked on the item's earlier rows", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", { admissions: ["a1", "a2"] });
		await run(db, "work", { outcome: "failed" });
		const second = await start(db, "work", {
			admissionKey: "a2",
			startedAt: "2026-10-01T14:00:00.000Z",
		});
		const outcomeRows = () => db.select().from(workAttemptOutcomes);
		const rows = await outcomeRows();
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
		const settled = await outcomeRows();
		expect(settled).toHaveLength(2);
		expect(
			settled.find((row) => row.attemptId === second.attempt.id)?.reworkedAt,
		).toBeNull();
	});

	it("the expiry sweep writes an expired row carrying committed spend", async () => {
		const { sqlite, db } = fixture();
		seed(sqlite, "work", {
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
		const swept = await sweepElapsedWorkAttempts(db, { now: NOW });
		expect(swept.expired).toBe(1);
		const rows = await db.select().from(workAttemptOutcomes);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			attemptId: "attempt-old",
			outcome: "expired",
			finishedAt: NOW,
			costMicros: 1200,
			wallTimeMs: 7_200_000,
			tool: "tedi",
		});
		expect(
			await routing(db, { since: "2026-10-01T10:00:00.000Z", until: NOW }),
		).toEqual([]);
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
	await db.insert(workAttemptOutcomes).values(
		costs.map(([id, orgId, finishedAt, costBasis, usd]) => ({
			id,
			attemptId: id,
			workItemId: id,
			orgId,
			workKind: "coding" as const,
			executorType: "external_agent" as const,
			attemptNumber: 1,
			riskLevel: "low" as const,
			executorId: "test",
			tool: "t3",
			model: "azure/gpt",
			costMicros: usd * 1_000_000,
			startedAt: NOW,
			finishedAt,
			outcome: "succeeded" as const,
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

it("reads runner receipts on Postgres by each Attempt's exact receipt key", async () => {
	const statements: { sql: string; params: unknown[] }[] = [];
	const pg = await createMigratedPGlite({
		onBatch: (batch) => void statements.push(...batch),
	});
	try {
		await pg.engine.exec(`SET session_replication_role = replica;
			INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, run_id, runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at)
			VALUES ('native', 'item', 'org', 'tedi', 'worker', NULL, NULL, 'run-1', 'finished', 'succeeded', 1, '${NOW}', '${NOW}', '${LATER}'),
				('relay', 'item', 'org', 'external_agent', 'agent', 'session', 'key', NULL, 'finished', 'succeeded', 2, '${NOW}', '${NOW}', '${LATER}');
			INSERT INTO tedi_call_costs (id, org_id, tedi_id, run_id, work_item_id, gateway_log_id, gateway_id, snapshot_at, model, estimated_cost_usd, cost_basis)
			VALUES ('native-call', 'org', 'worker', 'run-1', 'item', 'log-1', 'gw', '${NOW}', 'model', 0.25, 'gateway_reported'),
				('relay-call', 'org', NULL, NULL, 'item', 'provider-key-attempt:relay:1', 'provider-key-attempt', '${NOW}', 'model', 0.5, 'gateway_reported'),
				('same-item-call', 'org', 'worker', 'run-2', 'item', 'log-2', 'gw', '${NOW}', 'model', 9, 'gateway_reported');
			SET session_replication_role = origin;
			SET enable_seqscan = off;`);
		const report = await usage(pg.db);
		expect(
			report.groups.map(({ harness, basis, runs, costUsd }) => ({
				harness,
				basis,
				runs,
				costUsd,
			})),
		).toEqual(
			expect.arrayContaining([
				{ harness: "tedi", basis: "provider_receipt", runs: 1, costUsd: 0.25 },
				{
					harness: "external_agent",
					basis: "provider_receipt",
					runs: 1,
					costUsd: 0.5,
				},
			]),
		);
		expect(statements).toHaveLength(4);
		for (const { sql, params } of statements) {
			const plan = await pg.engine.query<{ "QUERY PLAN": string }>(
				`EXPLAIN (COSTS OFF) ${sql}`,
				params,
			);
			const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
			const callIndexes = [...text.matchAll(/\b(idx_call_costs_\w+)/g)].map(
				([, index]) => index,
			);
			expect(text).not.toMatch(/Seq Scan on tedi_call_costs/);
			expect(callIndexes.length).toBeGreaterThan(0);
			for (const index of callIndexes)
				expect(index).toMatch(/^idx_call_costs_(run|gateway_log_id)$/);
		}
	} finally {
		await pg.close();
	}
}, 60_000);
