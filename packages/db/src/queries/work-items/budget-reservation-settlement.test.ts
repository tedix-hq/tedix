import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { findWorkToolApprovalWait } from "./tool-approval-wait";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { listWorkBudgetEnvelopes } from "./budgets";

const ORG = "org-1";
const ITEM = "work-1";
const PAST = "2026-09-29T10:00:00.000Z";
const LEASE_END = "2026-09-29T11:00:00.000Z";
const NOW = "2026-09-29T12:00:00.000Z";
const FUTURE = "2026-09-29T13:00:00.000Z";
const LIMIT = 25_000_000;
const scope = { orgId: ORG, workItemId: ITEM };
const executor = { type: "tedi", id: "worker" } as const;

let engine: PostgresTestEngine;
let db: ReturnType<typeof createDbQueryClient>;

async function seedItemWithEnvelope() {
	await engine.query(
		`INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,accountable_owner_type,accountable_owner_id,created_at,accepted_at)
			 VALUES ($1,$2,'item','accepted','rev-1','system','test',$3,$4)`,
		[ITEM, ORG, PAST, PAST],
	);
	await engine.query(
		`INSERT INTO work_budget_envelopes (id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at)
			 VALUES ('env-1',$1,'work_item',$2,$3,$4,$5)`,
		[ORG, ITEM, LIMIT, LIMIT, PAST],
	);
}

async function startAttempt(
	id = "adm-1",
	expiresAt = FUTURE,
	startedAt = PAST,
) {
	await engine.query(
		`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			 VALUES ($1,$2,$3,1,'rev-1','tedi','worker','admitted',$4,$5,$6)`,
		[id, ORG, ITEM, startedAt, expiresAt, startedAt],
	);
	await engine.query(
		`INSERT INTO work_budget_reservations (id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at)
			 VALUES ($1,$2,$3,$4,'env-1',1,$5,'active',$6,$7)`,
		[`bud-${id}`, ORG, id, ITEM, LIMIT, startedAt, expiresAt],
	);
	await engine.query(
		`INSERT INTO work_resource_reservations (id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
			 VALUES ($1,$2,$3,$4,'pool-1',1,'runner',1,'active',$5,$6)`,
		[`res-${id}`, ORG, id, ITEM, startedAt, expiresAt],
	);
	return startWorkItemAttempt(db, {
		...scope,
		priceRunnerSample: async () => null,
		admissionId: id,
		executor,
		expiresAt,
		startedAt,
	});
}

async function budgetRow(admissionId: string) {
	const {
		rows: [row],
	} = await engine.query(
		"SELECT state, consumed_micros::int, settled_at FROM work_budget_reservations WHERE admission_id=$1",
		[admissionId],
	);
	return row;
}

async function committedMicros(at: string) {
	const page = await listWorkBudgetEnvelopes(db, {
		orgId: ORG,
		scopeType: "work_item",
		scopeId: ITEM,
		at,
	});
	return page.data[0]?.committedMicros;
}

async function setup() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	({ db, engine } = fixture);
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES ($1,'Example','example')",
		[ORG],
	);
	await engine.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org-1','Worker','worker'),('anchor','org-1','Anchor','anchor')",
	);
	await seedItemWithEnvelope();
	await engine.query(
		`INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES ('pool-1',$1,'runner','exclusive',1,$2)`,
		[ORG, PAST],
	);
	await engine.query(
		`INSERT INTO work_resource_requirements (org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES ($1,$2,'runner',1,$3,$4)`,
		[ORG, ITEM, PAST, PAST],
	);
}

describe("budget reservation settlement", () => {
	it.each([
		{ costMicros: undefined, state: "released", consumed: null },
		{ costMicros: 1_200_000, state: "consumed", consumed: 1_200_000 },
	])(
		"sweeps an expired hold to $state with reported cost $costMicros",
		async ({ costMicros, state, consumed }) => {
			await setup();
			const { attempt } = await startAttempt("adm-1", LEASE_END);
			const heartbeatAt = "2026-09-29T10:30:00.000Z";
			if (costMicros !== undefined) {
				await heartbeatWorkItemAttempt(db, {
					...scope,
					attemptId: attempt.id,
					executor,
					heartbeatAt,
					leaseTtlMs: 30 * 60_000,
					costMicros,
				});
			}
			expect(await committedMicros(heartbeatAt)).toBe(LIMIT);
			expect(await committedMicros(NOW)).toBe(0);
			await sweepElapsedWorkAttempts(db, { now: NOW });
			expect(await budgetRow("adm-1")).toEqual({
				state,
				consumed_micros: consumed,
				settled_at: NOW,
			});
			expect(await committedMicros(NOW)).toBe(consumed ?? 0);
		},
	);

	it("releases the expired hold when a successor starts and keeps the new hold", async () => {
		await setup();
		await startAttempt("adm-1", LEASE_END);
		await startAttempt("adm-2", FUTURE, NOW);
		expect(await budgetRow("adm-1")).toMatchObject({ state: "released" });
		expect(await committedMicros(NOW)).toBe(LIMIT);
	});

	it("releases both reservations when cancelling to wait for a tool approval", async () => {
		await setup();
		const { attempt } = await startAttempt();
		const wait = { id: "approval", expiresAt: "2026-09-30T12:00:00.000Z" };
		await engine.query(
			`INSERT INTO tedi_approval_requests
			(id,tedi_id,org_id,action_type,description,payload,created_at,expires_at)
			VALUES ($1,'anchor',$2,'mcp.tool_call','Exact call',$3,$4,$5)`,
			[
				wait.id,
				ORG,
				{
					workItemId: ITEM,
					requestingWorkVersion: 1,
					requestingAttemptId: attempt.id,
					requestingAgent: { principalId: "agent" },
				},
				PAST,
				wait.expiresAt,
			],
		);
		const approvalScope = { ...scope, workVersion: 1, now: NOW };
		expect(
			await findWorkToolApprovalWait(db, {
				...approvalScope,
				attemptId: attempt.id,
			}),
		).toEqual(wait);
		for (const patch of [{ orgId: "other" }, { workItemId: "other" }])
			expect(
				await findWorkToolApprovalWait(db, {
					...approvalScope,
					attemptId: attempt.id,
					...patch,
				}),
			).toBeUndefined();
		await settleWorkItemAttempt(db, {
			...scope,
			attemptId: attempt.id,
			executor,
			outcome: "cancelled",
			metadata: { dispatchVersion: 1, approvalWait: wait },
			settledAt: NOW,
		});
		expect(await budgetRow("adm-1")).toMatchObject({
			state: "released",
			consumed_micros: null,
		});
		expect(
			(
				await engine.query(
					"SELECT state FROM work_resource_reservations WHERE admission_id='adm-1'",
				)
			).rows[0],
		).toEqual({ state: "released" });
		await engine.exec("UPDATE tedi_approval_requests SET status='approved'");
		expect(await findWorkToolApprovalWait(db, approvalScope)).toEqual(wait);
		await engine.query("UPDATE tedi_approval_requests SET payload=$1", [
			{
				workItemId: 1234,
				requestingWorkVersion: 1,
				requestingAttemptId: attempt.id,
				requestingAgent: { principalId: "agent" },
			},
		]);
		expect(
			await findWorkToolApprovalWait(db, {
				...approvalScope,
				workItemId: "1234",
				attemptId: attempt.id,
			}),
		).toBeUndefined();
	});

	it.each([
		{
			name: "charges reported spend on cancellation",
			input: { outcome: "cancelled", costMicros: 400_000 },
			consumed: 400_000,
		},
		{
			name: "caps reported spend at the reservation",
			input: { outcome: "failed", costMicros: LIMIT * 3 },
			consumed: LIMIT,
		},
		{
			name: "charges the full reservation for unknown spend on completion",
			input: { outcome: "succeeded" },
			consumed: LIMIT,
		},
		{
			name: "charges actual spend from priced runner metrics",
			input: {
				outcome: "failed",
				metadata: {
					runnerMetrics: { costBasis: "metered_rate", estimatedCostUsd: 0.325 },
				},
			},
			consumed: 325_000,
		},
		{
			name: "releases the reservation for explicitly zero spend on completion",
			input: { outcome: "succeeded", costMicros: 0 },
			consumed: null,
		},
	] as const)("$name", async ({ input, consumed }) => {
		await setup();
		const { attempt } = await startAttempt();
		await settleWorkItemAttempt(db, {
			...scope,
			attemptId: attempt.id,
			executor,
			settledAt: NOW,
			...input,
		});
		expect(await budgetRow("adm-1")).toEqual({
			state: consumed === null ? "released" : "consumed",
			consumed_micros: consumed,
			settled_at: NOW,
		});
	});
});

it("reports disabled and missing pools by key when rejecting a specification", async () => {
	await setup();
	await engine.query(
		`INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at) VALUES ('disabled-pool',$1,'disabled','exclusive',1,false,$2)`,
		[ORG, PAST],
	);
	await expect(
		replaceWorkAdmissionSpecification(db, {
			...scope,
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: "rev-1",
			specification: {
				resources: ["runner", "disabled", "missing"].map((resourceKey) => ({
					resourceKey,
					quantity: 1,
				})),
				budget: null,
			},
			now: NOW,
		}),
	).rejects.toMatchObject({
		code: "NOT_ELIGIBLE",
		missingResourceKeys: ["disabled", "missing"],
	});
});

it("seeks the exact tool approval on D1", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	const wait = { id: "approval", expiresAt: "2026-09-30T12:00:00.000Z" };
	const attemptId = "fixture-attempt";
	const approvalScope = { ...scope, workVersion: 1, now: NOW };
	sqlite
		.prepare(`INSERT INTO tedi_approval_requests
		(id,tedi_id,org_id,action_type,description,payload,created_at,expires_at)
		VALUES (?,'anchor',?,'mcp.tool_call','Exact call',?,?,?)`)
		.run(
			wait.id,
			ORG,
			JSON.stringify({
				workItemId: ITEM,
				requestingWorkVersion: 1,
				requestingAttemptId: attemptId,
				requestingAgent: { principalId: "agent" },
			}),
			PAST,
			wait.expiresAt,
		);
	const plans: string[] = [];
	const approvalDb = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				if (!query.includes('from "tedi_approval_requests"')) return;
				plans.push(
					...sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
						.map((row) => String(row.detail)),
				);
			},
		}),
	);
	expect(
		await findWorkToolApprovalWait(approvalDb, {
			...approvalScope,
			attemptId: attemptId,
		}),
	).toEqual(wait);
	expect(plans.join("\n")).toContain(
		"USING INDEX idx_approval_requests_org_action_work_status (org_id=? AND action_type=? AND work_item_id=?",
	);
});
