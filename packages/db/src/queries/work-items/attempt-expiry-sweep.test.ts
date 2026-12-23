import type { DatabaseSync } from "node:sqlite";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import {
	listUnpricedExpiredAttempts,
	recordExpiredAttemptCost,
} from "@tedix/db/queries/work-items/expired-attempt-cost";

const ORG = "org-1";
const NOW = "2026-08-25T12:00:00.000Z";
const PAST = "2026-08-25T11:00:00.000Z";
const FUTURE = "2026-08-25T13:00:00.000Z";

let sqlite: DatabaseSync;

function seedAttempt(id: string, expiresAt: string) {
	const workItemId = `work-${id}`;
	sqlite
		.prepare(
			`INSERT OR IGNORE INTO work_items (id, org_id, title, created_at, disposition, admission_spec_revision)
			 VALUES (?, ?, 'Work', ?, 'accepted', 'test')`,
		)
		.run(workItemId, ORG, PAST);
	sqlite
		.prepare(
			`INSERT INTO work_attempts
			 (id, admission_id, work_item_id, org_id, executor_type, executor_id, executor_session_id,
			  external_session_key, runtime_state, outcome, attempt_number, started_at, heartbeat_at,
			  expires_at, finished_at, metadata)
			 VALUES (?, ?, ?, ?, 'external_agent', 'agent-1', 'session-1', 'key-1', 'running', null,
			  1, ?, ?, ?, null, '{}')`,
		)
		.run(id, `admission-${id}`, workItemId, ORG, PAST, PAST, expiresAt);
}

function seedReservations(id: string, workItemId: string) {
	sqlite
		.prepare(
			`INSERT INTO work_resource_reservations
			 (id, org_id, admission_id, work_item_id, pool_id, pool_version, resource_key, quantity, state, reserved_at, expires_at)
			 VALUES (?, ?, ?, ?, 'pool-1', 1, 'runner', 1, 'active', ?, ?)`,
		)
		.run(`resource-${id}`, ORG, `admission-${id}`, workItemId, PAST, NOW);
	sqlite
		.prepare(
			`INSERT INTO work_budget_reservations
			 (id, org_id, admission_id, work_item_id, envelope_id, envelope_version, amount_micros, state, reserved_at, expires_at)
			 VALUES (?, ?, ?, ?, 'envelope-1', 1, 5000, 'active', ?, ?)`,
		)
		.run(`budget-${id}`, ORG, `admission-${id}`, workItemId, PAST, NOW);
}

function reservationStates(id: string) {
	return {
		resource: sqlite
			.prepare(
				"SELECT state, settled_at FROM work_resource_reservations WHERE id = ?",
			)
			.get(`resource-${id}`),
		budget: sqlite
			.prepare(
				"SELECT state, consumed_micros, settled_at FROM work_budget_reservations WHERE id = ?",
			)
			.get(`budget-${id}`),
	};
}

function attemptStates() {
	return sqlite
		.prepare(
			"SELECT id, runtime_state, outcome, finished_at, version FROM work_attempts ORDER BY id",
		)
		.all();
}

function expiryEvents() {
	return sqlite
		.prepare(
			`SELECT attempt_id, actor_type, actor_id,
		        json_extract(payload, '$.reason') AS reason,
		        json_extract(payload, '$.reapedBy') AS reaped_by
		 FROM work_events WHERE event_type = 'attempt.expired'`,
		)
		.all();
}

it("bounds each pass and drains only elapsed, active leases, including the exact expiry instant", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
			INSERT INTO organizations (id,name,slug) VALUES ('${ORG}','Org','org');
			INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
			SELECT 'work-' || id,'${ORG}',id,'accepted','${PAST}','test'
			FROM unnest(ARRAY['past','boundary','future','no-expiry','finished']) AS id;
			SET session_replication_role = replica;
			INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,expires_at,finished_at)
			SELECT id,'${ORG}','work-' || id,'tedi','worker',state,outcome,1,'${PAST}','${PAST}',expiry,finished
			FROM (VALUES ('past','running',null,'${PAST}',null),
				('boundary','running',null,'${NOW}',null),('future','running',null,'${FUTURE}',null),
				('no-expiry','running',null,null,null),('finished','finished','succeeded','${PAST}','${PAST}'))
				AS rows(id,state,outcome,expiry,finished);
			SET session_replication_role = origin;
		`);
	const states = async () =>
		(
			await engine.query(
				"SELECT id, runtime_state, outcome, finished_at, version FROM work_attempts ORDER BY id",
			)
		).rows;

	expect(await sweepElapsedWorkAttempts(db, { now: NOW, limit: 1 })).toEqual({
		observed: 1,
		expired: 1,
		skipped: 0,
	});
	expect(
		(await states()).filter((row) => row.runtime_state === "expired"),
	).toEqual([
		{
			id: "past",
			runtime_state: "expired",
			outcome: "expired",
			finished_at: NOW,
			version: 2,
		},
	]);
	expect(await sweepElapsedWorkAttempts(db, { now: NOW, limit: 1 })).toEqual({
		observed: 1,
		expired: 1,
		skipped: 0,
	});
	expect(await sweepElapsedWorkAttempts(db, { now: NOW })).toEqual({
		observed: 0,
		expired: 0,
		skipped: 0,
	});
	expect(
		(await states()).map(({ id, runtime_state, version }) => [
			id,
			runtime_state,
			version,
		]),
	).toEqual([
		["boundary", "expired", 2],
		["finished", "finished", 1],
		["future", "running", 1],
		["no-expiry", "running", 1],
		["past", "expired", 2],
	]);
	await engine.exec(`SET session_replication_role = replica;
			INSERT INTO work_attempts (id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ('successor','${ORG}','work-past','tedi','worker','running',2,'${NOW}','${NOW}','${FUTURE}');
			SET session_replication_role = origin;`);
});

describe("D1 sweep plans and atomic batches", () => {
	beforeEach(() => {
		sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
			DROP TRIGGER work_resource_reservation_insert_guard;
			DROP TRIGGER work_budget_reservation_insert_guard;`);
		onTestFinished(() => sqlite.close());
	});
	it("retires reservations by admission index and records one audit event across retries", async () => {
		seedAttempt("elapsed", PAST);
		seedReservations("elapsed", "work-elapsed");
		seedReservations("other", "work-elapsed");
		const queries = new Set<string>();
		const indexed = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare: (query) => {
					if (/^update "work_(resource|budget)_reservations"/.test(query))
						queries.add(query);
				},
			}),
		);

		await sweepElapsedWorkAttempts(indexed, { now: NOW });
		await sweepElapsedWorkAttempts(indexed, { now: FUTURE });

		expect(reservationStates("elapsed")).toEqual({
			resource: { state: "expired", settled_at: NOW },
			budget: { state: "released", consumed_micros: null, settled_at: NOW },
		});
		expect(reservationStates("other")).toEqual({
			resource: { state: "active", settled_at: null },
			budget: { state: "active", consumed_micros: null, settled_at: null },
		});
		expect(expiryEvents()).toEqual([
			{
				attempt_id: "elapsed",
				actor_type: "external_agent",
				actor_id: "agent-1",
				reason: "lease_elapsed",
				reaped_by: "sweeper",
			},
		]);
		expect(queries.size).toBe(2);
		for (const query of queries) {
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...Array.from(query.matchAll(/\?/g), () => null))
				.map((row) => String(row.detail))
				.join("\n");
			expect(plan).toMatch(
				/USING INDEX uniq_work_(resource|budget)_reservation_admission_\w+ \(admission_id=\?\)/,
			);
		}
	});

	it("leaves a concurrent winner and its side effects alone", async () => {
		seedAttempt("raced", PAST);
		seedReservations("raced", "work-raced");
		const racing = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare: (query) => {
					// Retire the selected lease before the sweep's batch executes.
					if (/^\s*update\s+"work_attempts"/i.test(query)) {
						sqlite
							.prepare(
								`UPDATE work_attempts SET runtime_state = 'expired', outcome = 'expired',
						 finished_at = ?, version = version + 1 WHERE id = 'raced' AND version = 1`,
							)
							.run(PAST);
					}
				},
			}),
		);
		const reservations = reservationStates("raced");

		expect(await sweepElapsedWorkAttempts(racing, { now: NOW })).toEqual({
			observed: 1,
			expired: 0,
			skipped: 1,
		});
		expect(attemptStates()).toMatchObject([
			{ id: "raced", finished_at: PAST, version: 2 },
		]);
		expect(reservationStates("raced")).toEqual(reservations);
		expect(expiryEvents()).toEqual([]);
		expect(
			sqlite.prepare("SELECT attempt_id FROM work_attempt_outcomes").all(),
		).toEqual([]);
	});

	it("rolls back retirement when the outcome cannot be written", async () => {
		const db = createDbQueryClient(createD1Facade(sqlite));
		seedAttempt("elapsed", PAST);
		seedReservations("elapsed", "work-elapsed");
		const attempts = attemptStates();
		const reservations = reservationStates("elapsed");
		sqlite.exec(`CREATE TRIGGER reject_outcome BEFORE INSERT ON work_attempt_outcomes
			BEGIN SELECT RAISE(ABORT, 'outcome write failed'); END;`);

		await expect(sweepElapsedWorkAttempts(db, { now: NOW })).rejects.toThrow(
			"outcome write failed",
		);
		expect(attemptStates()).toEqual(attempts);
		expect(reservationStates("elapsed")).toEqual(reservations);
		expect(expiryEvents()).toEqual([]);
	});
});

async function postgresFixture(
	metadata: Record<string, unknown> = {},
	{ reserve = false } = {},
) {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('${ORG}','Org','org');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('worker','${ORG}','Worker','worker');
		INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at)
		VALUES ('work-billable','${ORG}','Billable','accepted','test','${PAST}');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission-billable','${ORG}','work-billable',1,'test','tedi','worker','admitted','2026-08-25T10:00:00.000Z','${PAST}','2026-08-25T10:00:00.000Z');
	`);
	if (reserve) {
		await engine.exec(`
			INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES ('pool','${ORG}','runner','exclusive',1,'${PAST}');
			INSERT INTO work_resource_requirements (org_id,work_item_id,resource_key,quantity,created_at,updated_at)
			VALUES ('${ORG}','work-billable','runner',1,'${PAST}','${PAST}');
			INSERT INTO work_budget_envelopes (id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at)
			VALUES ('envelope','${ORG}','work_item','work-billable',5000,5000,'USD','${PAST}');
			INSERT INTO work_resource_reservations
				(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
			SELECT 'resource',org_id,id,work_item_id,'pool',1,'runner',1,'active',decided_at,expires_at
			FROM work_admissions WHERE id='admission-billable';
			INSERT INTO work_budget_reservations
				(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at)
			SELECT 'budget',org_id,id,work_item_id,'envelope',1,5000,'active',decided_at,expires_at
			FROM work_admissions WHERE id='admission-billable';
		`);
	}
	await engine.query(
		`INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
		VALUES ('billable','admission-billable','work-billable',$1,'tedi','worker','running',1,'2026-08-25T10:00:00.000Z','2026-08-25T10:00:00.000Z',$2,$3)`,
		[ORG, PAST, metadata],
	);
	return { db, engine, url };
}

it("rolls back the Postgres Attempt, reservations and audit event when the outcome write fails", async () => {
	const { db, engine } = await postgresFixture({}, { reserve: true });
	const snapshot = async () => ({
		attempt: (
			await engine.query("SELECT * FROM work_attempts WHERE id='billable'")
		).rows,
		resource: (
			await engine.query(
				"SELECT * FROM work_resource_reservations WHERE admission_id='admission-billable'",
			)
		).rows,
		budget: (
			await engine.query(
				"SELECT * FROM work_budget_reservations WHERE admission_id='admission-billable'",
			)
		).rows,
		audit: (
			await engine.query(
				"SELECT * FROM work_events WHERE work_item_id='work-billable' ORDER BY id",
			)
		).rows,
		outcome: (
			await engine.query(
				"SELECT * FROM work_attempt_outcomes WHERE attempt_id='billable'",
			)
		).rows,
	});
	const before = await snapshot();
	expect(before.attempt).toMatchObject([{ runtime_state: "running" }]);
	expect(before.resource).toMatchObject([{ state: "active" }]);
	expect(before.budget).toMatchObject([{ state: "active" }]);
	expect(before.outcome).toEqual([]);
	await engine.exec(`
		CREATE FUNCTION reject_sweep_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'outcome write failed';
		END;
		$$;
		CREATE TRIGGER reject_outcome BEFORE INSERT ON work_attempt_outcomes
			FOR EACH ROW EXECUTE FUNCTION reject_sweep_outcome();
	`);
	await expect(sweepElapsedWorkAttempts(db, { now: NOW })).rejects.toThrow(
		"outcome write failed",
	);
	expect(await snapshot()).toEqual(before);
});

it("does not write a second Postgres expiry outcome after a peer wins the fence", async () => {
	const { db, engine, url } = await postgresFixture();
	const peer = await createPostgresSessionStore(url);
	const batch = db.batch.bind(db);
	vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
		await peer.engine.query(
			"UPDATE work_attempts SET runtime_state='expired',outcome='expired',finished_at=$1,version=version+1 WHERE id='billable'",
			[PAST],
		);
		return batch(statements);
	});
	try {
		expect(await sweepElapsedWorkAttempts(db, { now: NOW })).toEqual({
			observed: 1,
			expired: 0,
			skipped: 1,
		});
		expect(
			(
				await engine.query(
					"SELECT finished_at,version::int FROM work_attempts WHERE id='billable'",
				)
			).rows,
		).toEqual([{ finished_at: PAST, version: 2 }]);
		expect(
			(
				await engine.query(
					"SELECT attempt_id FROM work_attempt_outcomes WHERE attempt_id='billable'",
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await engine.query(
					"SELECT id FROM work_events WHERE event_type='attempt.expired'",
				)
			).rows,
		).toEqual([]);
	} finally {
		await peer.close();
	}
});

describe("expired Attempt cost", () => {
	const sample = {
		modelId: "bedrock-model",
		usage: { input: 1000, cached: 0, output: 10, reasoning: 0 },
	};
	const price = {
		costBasis: "metered_rate",
		estimatedCostUsd: 0.25,
		rateVersionIds: ["rate-1"],
	};
	const window = { since: "2026-08-25T10:00:00.000Z", until: NOW, limit: 10 };

	async function expectPricedOutcome(
		engine: Awaited<ReturnType<typeof postgresFixture>>["engine"],
	) {
		expect(
			(
				await engine.query(
					`SELECT estimated_cost_usd, metadata->>'costBasis' AS cost_basis,
					metadata->'rateVersionIds'->>0 AS rate_version
				FROM work_attempt_outcomes WHERE attempt_id='billable'`,
				)
			).rows[0],
		).toEqual({
			estimated_cost_usd: 0.25,
			cost_basis: "metered_rate",
			rate_version: "rate-1",
		});
	}

	it("persists the price on both the immutable Attempt and its outcome during expiry", async () => {
		const { db, engine } = await postgresFixture({ runnerMetrics: sample });
		await sweepElapsedWorkAttempts(db, {
			now: NOW,
			priceRunnerSample: async ({ metadata }) => {
				expect(metadata.runnerMetrics).toEqual(sample);
				return { ...sample, ...price };
			},
		});

		const {
			rows: [attempt],
		} = await engine.query(
			"SELECT metadata->'runnerMetrics' AS sample FROM work_attempts WHERE id='billable'",
		);
		expect(attempt?.sample).toEqual({
			...sample,
			...price,
		});
		await expectPricedOutcome(engine);
		expect(await listUnpricedExpiredAttempts(db, window)).toEqual([]);
	});

	it("backfills an unpriced outcome and removes it from the retry list", async () => {
		const { db, engine } = await postgresFixture({ runnerMetrics: sample });
		await sweepElapsedWorkAttempts(db, { now: NOW });
		expect(await listUnpricedExpiredAttempts(db, window)).toMatchObject([
			{ id: "billable" },
		]);
		await recordExpiredAttemptCost(db, {
			attemptId: "billable",
			orgId: ORG,
			...price,
			costTypeSegments: null,
		});
		await expectPricedOutcome(engine);
		expect(await listUnpricedExpiredAttempts(db, window)).toEqual([]);
	});
});
