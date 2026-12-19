import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listWorkResourcePools } from "./resources";

const NOW = "2026-09-20T00:00:00.000Z";
const ORG = "org-a";
const KEY = "file:tedix:src/last.ts";
async function fixture() {
	const queries: { sql: string; params: unknown[] }[] = [];
	const { db, engine, close } = await createMigratedPostgres((sql, params) =>
		queries.push({ sql, params }),
	);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-a','Org A','org-a'),('org-b','Org B','org-b')
	`);
	const seed = (
		id: string,
		key: string,
		org = ORG,
		enabled = true,
		capacity = 1,
	) =>
		engine.query(
			"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,owner_ref,enabled,created_at) VALUES ($1,$2,$3,'capacity',$4,'owner',$5,$6)",
			[id, org, key, capacity, enabled, NOW],
		);
	return { engine, db, seed, queries };
}

describe("exact Work resource pool reads", () => {
	it("finds a key beyond 800 unrelated pools using the org/key index", async () => {
		const { db, engine, seed, queries } = await fixture();
		await engine.exec(`
			INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,created_at)
			SELECT n::text,'org-a','unrelated:' || n,'capacity',1,'${NOW}'
			FROM generate_series(0,800) AS n;
		`);
		await seed("9999", KEY);
		await engine.exec("ANALYZE work_resource_pools");
		const result = await listWorkResourcePools(db, {
			orgId: ORG,
			resourceKey: KEY,
			limit: 1,
			at: NOW,
		});
		expect(result.data.map(({ pool }) => pool.resourceKey)).toEqual([KEY]);
		expect(result.nextCursor).toBeNull();
		expect(result.observedAt).toBe(NOW);
		expect(queries).toHaveLength(1);
		const query = queries[0]!;
		const { rows } = await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${query.sql}`,
			query.params,
		);
		const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
		expect(plan).toContain("Index Scan using uniq_work_resource_pool_key");
		expect(plan).toMatch(/Index Cond: .*org_id.*resource_key/);
		expect(plan).not.toContain("Seq Scan on work_resource_pools");
		const absent = await listWorkResourcePools(db, {
			orgId: ORG,
			resourceKey: "absent",
			limit: 1,
			at: NOW,
		});
		expect(absent.data).toEqual([]);
		expect(absent.nextCursor).toBeNull();
	});

	it("keeps tenant, enabled and active reservation predicates with exact matching", async () => {
		const { db, engine, seed, queries } = await fixture();
		await seed("a", KEY, ORG, true, 10);
		await seed("b", KEY, "org-b", true, 99);
		await seed("c", "disabled", ORG, false);
		await seed("d", `${KEY}:suffix`);
		const reservedAt = "2026-09-19T00:00:00.000Z";
		const future = "2026-09-21T00:00:00.000Z";
		await engine.exec(`
			INSERT INTO tedis(id,organization_id,name,slug)
			VALUES ('worker-a','org-a','Worker A','worker-a'),('worker-b','org-b','Worker B','worker-b');
		`);
		const reserve = async (
			id: string,
			org: string,
			pool: string,
			quantity: number,
			expiry: string,
		) => {
			await engine.query(
				`INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
				 VALUES ($1,$2,$1,'accepted',$3,'spec')`,
				[id, org, reservedAt],
			);
			await engine.query(
				`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at)
				 VALUES ($1,$2,$3,$4,$5,$5)`,
				[org, id, KEY, quantity, reservedAt],
			);
			await engine.query(
				`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
				 VALUES ($1,$2,$1,1,'spec','tedi',$3,'admitted',$4,$5,$4)`,
				[id, org, `worker-${pool}`, reservedAt, future],
			);
			await engine.query(
				`INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
				 VALUES ($1,$2,$1,$1,$3,1,$4,$5,'active',$6,$7)`,
				[id, org, pool, KEY, quantity, reservedAt, expiry],
			);
		};
		await reserve("released", ORG, "a", 5, future);
		await engine.query(
			"UPDATE work_resource_reservations SET state='released', version=2, settled_at=$1 WHERE id='released'",
			[reservedAt],
		);
		await reserve("active", ORG, "a", 3, future);
		await reserve("expired", ORG, "a", 5, NOW);
		await reserve("other-org", "org-b", "b", 9, future);
		await expect(
			engine.query(
				`INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
			 VALUES ('wrong-pool','org-b','other-org','other-org','a',1,$1,9,'active',$2,$3)`,
				[KEY, reservedAt, future],
			),
		).rejects.toThrow("does not match admission requirement");
		const result = await listWorkResourcePools(db, {
			orgId: ORG,
			resourceKey: KEY,
			at: NOW,
		});
		expect(queries[0]?.sql).toContain(
			'r.org_id="work_resource_pools"."org_id"',
		);
		expect(queries[0]?.sql).toContain('r.pool_id="work_resource_pools"."id"');
		expect(result.data).toHaveLength(1);
		expect(result.data[0]).toMatchObject({
			pool: {
				id: "a",
				orgId: ORG,
				resourceKey: KEY,
				ownerRef: "owner",
				capacity: 10,
			},
			activeReserved: 3,
			effectiveAvailable: 7,
		});
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: "missing-org",
					resourceKey: KEY,
					at: NOW,
				})
			).data,
		).toEqual([]);
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: ORG,
					resourceKey: "disabled",
					at: NOW,
				})
			).data,
		).toEqual([]);
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: ORG,
					resourceKey: "disabled",
					includeDisabled: true,
					at: NOW,
				})
			).data,
		).toHaveLength(1);
	});

	it("preserves unfiltered keyset pages and treats filter text literally", async () => {
		const { db, seed } = await fixture();
		await seed("a", "literal_%' key");
		await seed("b", "literal_X' key");
		await seed("c", "other");
		const first = await listWorkResourcePools(db, {
			orgId: ORG,
			limit: 2,
			at: NOW,
		});
		expect(first.data.map(({ pool }) => pool.id)).toEqual(["a", "b"]);
		expect(first.nextCursor).toBe("b");
		const next = await listWorkResourcePools(db, {
			orgId: ORG,
			limit: 2,
			cursor: first.nextCursor!,
			at: NOW,
		});
		expect(next.data.map(({ pool }) => pool.id)).toEqual(["c"]);
		expect(next.nextCursor).toBeNull();
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: ORG,
					resourceKey: "literal_%' key",
					at: NOW,
				})
			).data.map(({ pool }) => pool.id),
		).toEqual(["a"]);
		expect(
			(
				await listWorkResourcePools(db, {
					orgId: ORG,
					resourceKey: "literal_%' key",
					cursor: "a",
					at: NOW,
				})
			).data,
		).toEqual([]);
	});
});
