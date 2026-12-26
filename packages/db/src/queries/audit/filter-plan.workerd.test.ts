/// <reference types="@cloudflare/vitest-plugin/types" />
/// <reference types="vite/client" />
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createLogPartitionClient } from "../../log-stores";
import {
	GOVERNANCE_AUDIT_ACTIONS,
	listGovernanceAuditEvents,
} from "../governance-overview";
import { getAuditEventsByResource, searchAuditEvents } from "./search";

const binding = (env as unknown as { DB: D1Database }).DB;
const migrations = import.meta.glob<string>(
	"../../../logs-db/migrations/*.sql",
	{
		eager: true,
		query: "?raw",
		import: "default",
	},
);
const org = "fictional-filter-cost";
const proof: { query: string; rowsRead: number; plan: unknown[] }[] = [];
function measured() {
	const proxy = new Proxy(binding, {
		get(target, key) {
			if (key !== "prepare") {
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return (query: string) => {
				let params: unknown[] = [];
				const all = async () => {
					const plan = await binding
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.bind(...params)
						.all();
					const result = await binding
						.prepare(query)
						.bind(...params)
						.all<Record<string, unknown>>();
					proof.push({
						query,
						rowsRead: result.meta.rows_read,
						plan: plan.results,
					});
					return result;
				};
				const statement = {
					bind: (...values: unknown[]) => {
						params = values;
						return statement;
					},
					all,
					raw: async () =>
						(await all()).results.map((row) => Object.values(row)),
				};
				return statement as unknown as D1PreparedStatement;
			};
		},
	});
	return createLogPartitionClient(proxy) as DbClient;
}
const db = measured();
beforeAll(async () => {
	// D1 exec treats newlines as separate executions; keep statements/triggers intact.
	for (const path of Object.keys(migrations).sort())
		await binding.exec(
			migrations[path]!.replace(/--[^\n]*/g, "").replace(/\n/g, " "),
		);
	await binding.exec(
		`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
    INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp)
    SELECT printf('new-%06d',x),'${org}','test','user','other','common',CASE WHEN x%2=0 THEN 'same' ELSE printf('many-%06d',x) END,10000+x FROM n;
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1500)
    INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp)
    SELECT printf('old-%06d',x),'${org}','test','user','other','old',printf('resource-%04d',x%30),x FROM n;`.replace(
			/\n/g,
			" ",
		),
	);
});
it("runs seven and twenty actions on D1 without compound-select failures", async () => {
	for (const [i, action] of GOVERNANCE_AUDIT_ACTIONS.entries()) {
		await binding
			.prepare(
				"INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp) VALUES(?,?,'test','user',?,'decision','same',?)",
			)
			.bind(`decision-${i}`, org, action, 200000 + i)
			.run();
	}
	expect(await listGovernanceAuditEvents(db, org, 20)).toHaveLength(7);
	for (const size of [5, 6, 7, 20]) {
		const actions = [
			...GOVERNANCE_AUDIT_ACTIONS,
			...Array.from({ length: 13 }, (_, i) => `absent.${i}`),
		].slice(0, size);
		expect(
			await getAuditEventsByResource(db, org, "decision", "same", 20, actions),
		).toHaveLength(Math.min(size, 7));
	}
});
it("bounds rare and common filters with real D1 rows_read and preserves pages", async () => {
	await binding.exec(
		`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5) INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp) SELECT printf('few-%06d',x),'${org}','test','user','rare','few','few-id',x FROM n;`,
	);
	const filters = [
		{ resourceType: "absent" },
		{ resourceType: "few" },
		{ resourceType: "old" },
		{ resourceType: "common" },
		{ resourceId: "absent" },
		{ resourceId: "few-id" },
		{ resourceId: "same" },
		{ action: "absent" },
		{ action: "rare" },
		{ action: "other" },
		{ resourceType: "old", action: "absent" },
		{ resourceType: "old", action: "other" },
		{ resourceType: "common", action: "absent" },
		{ resourceType: "common", action: "rare" },
		{ resourceType: "common", resourceId: "same", action: "other" },
	];
	const metrics: string[] = [];
	const plans = new Set<string>();
	for (const base of filters)
		for (const window of [
			{},
			{
				startDate: new Date(0).toISOString(),
				endDate: new Date(110000000).toISOString(),
			},
			{
				startDate: new Date(40000000).toISOString(),
				endDate: new Date(100000000).toISOString(),
			},
			{
				startDate: new Date(1000000).toISOString(),
				endDate: new Date(1400000).toISOString(),
			},
		]) {
			const filter = { ...base, ...window };
			for (const offset of [0, 50]) {
				proof.length = 0;
				const found = await searchAuditEvents(db, {
					organizationId: org,
					...filter,
					offset,
					limit: 50,
					withTotal: false,
				});
				const params: unknown[] = [org];
				let where = "organization_id=?";
				for (const [key, column] of [
					["resourceType", "resource_type"],
					["resourceId", "resource_id"],
					["action", "action"],
				] as const) {
					if (filter[key]) {
						where += ` AND ${column}=?`;
						params.push(filter[key]);
					}
				}
				if (filter.startDate) {
					where += " AND timestamp>=? AND timestamp<=?";
					params.push(
						Date.parse(filter.startDate) / 1000,
						Date.parse(filter.endDate!) / 1000,
					);
				}
				const baseline = `SELECT id FROM audit_events INDEXED BY idx_audit_events_org_timestamp_logs WHERE ${where} ORDER BY timestamp DESC,id DESC LIMIT 50 OFFSET ${offset}`;
				const beforePlan = await binding
					.prepare(`EXPLAIN QUERY PLAN ${baseline}`)
					.bind(...params)
					.all();
				const before = await binding
					.prepare(baseline)
					.bind(...params)
					.all<{ id: string }>();
				expect(found.data.map((row) => row.id)).toEqual(
					before.results.map((row) => row.id),
				);
				const afterRows = proof.reduce((sum, row) => sum + row.rowsRead, 0);
				expect(afterRows, JSON.stringify({ filter, offset })).toBeLessThan(
					18000,
				);
				if (
					base.resourceType === "common" &&
					(base.action === "absent" || base.action === "rare")
				)
					expect(afterRows).toBeLessThan(100);
				metrics.push(
					`${filters.indexOf(base)}/${filter.startDate ? Date.parse(filter.startDate) / 1000 : "all"}/${offset}:${before.meta.rows_read}>${afterRows}`,
				);
				for (const row of beforePlan.results)
					plans.add(`BEFORE ${(row as { detail: string }).detail}`);
				for (const row of proof.flatMap((item) => item.plan))
					plans.add(`AFTER ${(row as { detail: string }).detail}`);
			}
		}
	console.log(
		"D1_COST_MATRIX",
		JSON.stringify({ filters, metrics, plans: [...plans] }),
	);
	await binding.exec(
		`INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp) VALUES('null-id','${org}','test','user','other','old',NULL,200000),('empty-id','${org}','test','user','other','old','',200001)`,
	);
	const page = await searchAuditEvents(db, {
		organizationId: org,
		resourceType: "old",
		withTotal: false,
		limit: 2,
	});
	expect(page.data.map((row) => row.id)).toEqual(["empty-id", "null-id"]);
	const cursor = {
		timestamp: page.data[1]!.timestamp.toISOString(),
		id: "null-id",
	};
	expect(
		(
			await searchAuditEvents(db, {
				organizationId: org,
				resourceType: "old",
				withTotal: false,
				limit: 2,
				cursor,
			})
		).data.map((row) => row.id),
	).toEqual(["old-001500", "old-001499"]);
});

it("caps distinct-key work and preserves high-cardinality type pages", async () => {
	await binding.exec(
		"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<40000) INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp) SELECT printf('distinct-%06d',x),'fictional-filter-cost','test','user','other','distinct',printf('key-%06d',x),108000+x%100 FROM n;",
	);
	for (const offset of [0, 50]) {
		proof.length = 0;
		const found = await searchAuditEvents(db, {
			organizationId: org,
			resourceType: "distinct",
			offset,
			limit: 50,
			withTotal: false,
		});
		const rowsRead = proof.reduce((sum, row) => sum + row.rowsRead, 0);
		const baseline = await binding
			.prepare(
				"SELECT id FROM audit_events INDEXED BY idx_audit_events_org_timestamp_logs WHERE organization_id=? AND resource_type='distinct' ORDER BY timestamp DESC,id DESC LIMIT 50 OFFSET ?",
			)
			.bind(org, offset)
			.all<{ id: string }>();
		expect(found.data.map((row) => row.id)).toEqual(
			baseline.results.map((row) => row.id),
		);
		expect(rowsRead).toBeLessThan(40000);
		console.log(
			"D1_DISTINCT_COST",
			JSON.stringify({
				offset,
				before: baseline.meta.rows_read,
				after: rowsRead,
				plans: proof.flatMap((row) => row.plan),
			}),
		);
	}
	await binding.exec(
		"UPDATE audit_events SET timestamp=18000+(timestamp%100) WHERE resource_type='distinct';",
	);
	for (const start of [undefined, 50000]) {
		proof.length = 0;
		const found = await searchAuditEvents(db, {
			organizationId: org,
			resourceType: "distinct",
			startDate:
				start === undefined ? undefined : new Date(start * 1000).toISOString(),
			endDate:
				start === undefined ? undefined : new Date(60000 * 1000).toISOString(),
			limit: 50,
			withTotal: false,
		});
		const baseline = await binding
			.prepare(
				`SELECT id FROM audit_events INDEXED BY idx_audit_events_org_timestamp_logs WHERE organization_id=? AND resource_type='distinct' ${start === undefined ? "" : "AND timestamp BETWEEN ? AND 60000"} ORDER BY timestamp DESC,id DESC LIMIT 50`,
			)
			.bind(org, ...(start === undefined ? [] : [start]))
			.all<{ id: string }>();
		expect(found.data.map((row) => row.id)).toEqual(
			baseline.results.map((row) => row.id),
		);
		console.log(
			"D1_OLD_DISTINCT_COST",
			JSON.stringify({
				start,
				before: baseline.meta.rows_read,
				after: proof.reduce((sum, row) => sum + row.rowsRead, 0),
				plans: proof.flatMap((row) => row.plan),
			}),
		);
	}
});
