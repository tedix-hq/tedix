import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import {
	workResourcePools,
	workResourceReservations,
} from "../../schema/work-factory";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { tableDdl } from "../../test/schema-ddl";
import {
	listActiveWorkResourceHolders,
	listWorkResourcePools,
} from "./resources";

const NOW = "2026-10-03T12:00:00.000Z";
const FUTURE = "2026-10-03T12:05:00.000Z";
const databases: DatabaseSync[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
type Run = (sql: string, params: unknown[]) => unknown;
/** Seeds cross-tenant and orphaned rows, so the store must not check them. */
function seeders(run: Run) {
	const pool = (id: string, org = "org-a") =>
		run(
			"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES (?,?,?,'exclusive',1,?)",
			[id, org, `file:${id}`, NOW],
		);
	const holder = async (
		id: string,
		options: {
			org?: string;
			poolId?: string;
			state?: string;
			expiresAt?: string;
			attemptOrg?: string;
			itemOrg?: string;
		} = {},
	) => {
		const org = options.org ?? "org-a";
		const poolId = options.poolId ?? "pool";
		const state = options.state ?? "active";
		const expiresAt = options.expiresAt ?? FUTURE;
		const attemptOrg = options.attemptOrg ?? org;
		const itemOrg = options.itemOrg ?? org;
		await run(
			"INSERT INTO work_items (id,org_id,title,created_at) VALUES (?,?,?,?)",
			[`work-${id}`, itemOrg, `Work ${id}`, NOW],
		);
		await run(
			"INSERT INTO work_attempts (id,admission_id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at) VALUES (?,?,?,?,'external_agent','principal','session',?,1,?,?,?)",
			[
				`attempt-${id}`,
				`admission-${id}`,
				`work-${id}`,
				attemptOrg,
				`codex:chat-${id}`,
				NOW,
				NOW,
				expiresAt,
			],
		);
		await run(
			"INSERT INTO work_resource_reservations (id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES (?,?,?,?,?,1,?,1,?,?,?)",
			[
				id,
				org,
				`admission-${id}`,
				`work-${id}`,
				poolId,
				`file:${poolId}`,
				state,
				NOW,
				expiresAt,
			],
		);
	};
	return { pool, holder };
}
function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	databases.push(sqlite);
	for (const table of [
		workItems,
		workAttempts,
		workResourcePools,
		workResourceReservations,
	])
		sqlite.exec(tableDdl(table).join(";"));
	const db = createDbQueryClient(createD1Facade(sqlite));
	return {
		db,
		...seeders((sql, params) =>
			sqlite.prepare(sql).run(...(params as string[])),
		),
	};
}
async function unconstrainedPostgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec("SET session_replication_role = replica");
	return {
		db,
		engine,
		...seeders((sql, params) => {
			let n = 0;
			return engine.query(
				sql.replace(/\?/g, () => `$${++n}`),
				params,
			);
		}),
	};
}
async function postgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const start = "2026-10-03T11:55:00.000Z";
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-a','Org','org');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('worker','org-a','Worker','worker');
	`);
	const pool = (id: string, capacity = 1) =>
		engine.query(
			"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES ($1,'org-a',$2,'capacity',$3,$4)",
			[id, `file:${id}`, capacity, start],
		);
	const holder = async (
		id: string,
		{ poolId = "pool", expiresAt = FUTURE } = {},
	) => {
		const item = `work-${id}`;
		const admission = `admission-${id}`;
		const resource = `file:${poolId}`;
		await engine.query(
			"INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at) VALUES ($1,'org-a',$1,'accepted','test',$2)",
			[item, start],
		);
		await engine.query(
			"INSERT INTO work_resource_requirements (org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES ('org-a',$1,$2,1,$3,$3)",
			[item, resource, start],
		);
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ($1,'org-a',$2,1,'test','tedi','worker','admitted',$3,$4,$3)`,
			[admission, item, start, expiresAt],
		);
		await engine.query(
			`INSERT INTO work_resource_reservations
				(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
			VALUES ($1,'org-a',$2,$3,$4,1,$5,1,'active',$6,$7)`,
			[id, admission, item, poolId, resource, start, expiresAt],
		);
		await engine.query(
			`INSERT INTO work_attempts
				(id,org_id,admission_id,work_item_id,executor_type,executor_id,attempt_number,runtime_state,started_at,heartbeat_at,expires_at)
			VALUES ($1,'org-a',$2,$3,'tedi','worker',1,'running',$4,$4,$5)`,
			[`attempt-${id}`, admission, item, start, expiresAt],
		);
	};
	return { db, pool, holder };
}

describe("current resource holder projections", () => {
	it("links only active unexpired same-tenant reservations to their admitted Work and session", async () => {
		const { db, engine, pool, holder } = await unconstrainedPostgresFixture();
		await pool("pool");
		await holder("valid");
		await holder("expired", { expiresAt: NOW });
		await holder("settled", { state: "settled" });
		await holder("foreign", { org: "org-b" });
		await holder("foreign-attempt", { attemptOrg: "org-b" });
		await holder("foreign-work", { itemOrg: "org-b" });
		await holder("other-pool", { poolId: "other" });
		await engine.exec("SET session_replication_role = origin");
		const rows = await listActiveWorkResourceHolders(db, {
			orgId: "org-a",
			poolIds: ["pool"],
			at: NOW,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			workItemId: "work-valid",
			workTitle: "Work valid",
			attemptId: "attempt-valid",
			externalSessionKey: "codex:chat-valid",
			quantity: 1,
			expiresAt: FUTURE,
		});
		expect(
			await listActiveWorkResourceHolders(db, {
				orgId: "org-a",
				poolIds: [],
				at: NOW,
			}),
		).toEqual([]);
	});
	it("retains an overflow row independently for every pool", async () => {
		const { db, pool, holder } = await postgresFixture();
		await pool("pool", 12);
		await pool("next");
		for (let n = 0; n < 12; n++)
			await holder(`holder-${String(n).padStart(2, "0")}`);
		await holder("second", { poolId: "next" });
		const rows = await listActiveWorkResourceHolders(db, {
			orgId: "org-a",
			poolIds: ["pool", "next"],
			at: NOW,
		});
		expect(rows.filter((row) => row.poolId === "pool")).toHaveLength(9);
		expect(rows.filter((row) => row.poolId === "next")).toHaveLength(1);
	});
	it("filters pressure before pagination and respects expiry and exact keys", async () => {
		const { db, pool, holder } = await postgresFixture();
		await pool("available");
		await pool("pool");
		await pool("expired");
		await holder("valid");
		await holder("old", { poolId: "expired", expiresAt: NOW });
		const page = await listWorkResourcePools(db, {
			orgId: "org-a",
			at: NOW,
			saturatedOnly: true,
			limit: 1,
		});
		expect(page.data.map((row) => row.pool.id)).toEqual(["pool"]);
		expect(page.nextCursor).toBeNull();
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: "org-a",
					at: NOW,
					saturatedOnly: true,
					resourceKey: "file:available",
				})
			).data,
		).toEqual([]);
	});
	it("keeps holder reads inside D1's parameter limit for a full pool page", async () => {
		const { db, pool, holder } = d1Fixture();
		const ids = Array.from({ length: 101 }, (_, n) => `pool-${n}`);
		for (const id of ids) {
			await pool(id);
			await holder(id, { poolId: id });
		}
		const rows = await listActiveWorkResourceHolders(db, {
			orgId: "org-a",
			poolIds: ids,
			at: NOW,
		});
		expect(rows).toHaveLength(101);
		expect(new Set(rows.map((row) => row.poolId))).toEqual(new Set(ids));
	});
});
