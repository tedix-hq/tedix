import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import {
	osGadgetRevisions,
	osGadgets,
	osWorkspaces,
} from "../../schema/os-workspaces";
import { createD1Facade } from "../../test/d1-facade";
import { createPGliteFacade } from "../../test/pglite-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	createOsGadgetRevision,
	listOsWorkApps,
	listCardSourceApps,
} from "./gadgets";

describe("OS gadget list query plans", () => {
	it("reads active apps in creation order without scanning or sorting the gadget table", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`
			CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
			CREATE TABLE os_workspaces (
				id TEXT PRIMARY KEY NOT NULL,
				organization_id TEXT NOT NULL REFERENCES organizations(id)
			);
		`);
		sqlite.exec(schemaDdl(osGadgets, osGadgetRevisions));

		let query = "";
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(sql) {
					query = sql;
				},
			}),
		);
		await listCardSourceApps(db, { limit: 500 });

		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
			.map((row) => String(row.detail));
		expect(plan).toContain(
			"SEARCH os_gadgets USING INDEX os_gadgets_status_created_idx (status=?)",
		);
		expect(plan.some((line) => /SCAN os_gadgets/.test(line))).toBe(false);
		expect(plan.some((line) => /TEMP B-TREE/.test(line))).toBe(false);
		sqlite.close();
	});

	it("seeks card-source revisions before gadgets with production statistics", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(schemaDdl(osGadgets, osGadgetRevisions));
		// Existing production stats, plus new-index cardinality from 32 matching
		// revisions across 10 organizations and 16 gadgets (ceil averages).
		sqlite.exec(`
			ANALYZE;
			INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
				('os_gadgets', 'os_gadgets_triggers_status_created_idx', '1389 153 153 1 1'),
				('os_gadgets', 'os_gadgets_org_status_created_idx', '1389 31 31 1 1'),
				('os_gadgets', 'os_gadgets_status_created_idx', '1389 162 1 1'),
				('os_gadgets', 'os_gadgets_workspace_name_unique', '1389 39 1'),
				('os_gadgets', 'sqlite_autoindex_os_gadgets_1', '1389 1'),
				('os_gadget_revisions', 'os_gadget_revisions_org_idx', '2260 23'),
				('os_gadget_revisions', 'os_gadget_revisions_gadget_revision_unique', '2260 2 1'),
				('os_gadget_revisions', 'sqlite_autoindex_os_gadget_revisions_1', '2260 1'),
				('os_gadget_revisions', 'os_gadget_revisions_card_source_org_idx', '32 4 2 1');
			ANALYZE sqlite_schema;
		`);
		let query = "";
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare: (sql) => {
					query = sql;
				},
			}),
		);
		await listCardSourceApps(db, { organizationId: "org-1", limit: 201 });
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all("org-1", "active", 201)
			.map((row) => String(row.detail));
		expect(plan[0]).toBe(
			"SEARCH os_gadget_revisions USING INDEX os_gadget_revisions_card_source_org_idx (organization_id=?)",
		);
		expect(plan[1]).toBe(
			"SEARCH os_gadgets USING INDEX sqlite_autoindex_os_gadgets_1 (id=?)",
		);
		sqlite.close();
	});
});

it("seeks Work apps past unrelated manifests and revision history with bounded ordered results", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(
			schemaDdl(
				{ foreignKeys: false },
				osWorkspaces,
				osGadgets,
				osGadgetRevisions,
			),
		);
		sqlite.exec(`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
			VALUES ('ws', 'org', 'Apps', 'user', 'ada', 'now', 'now');
			WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000)
			INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
			SELECT 'ws-'||x, 'org', 'Apps-'||x, 'user', 'ada', 'now', 'now' FROM n;
			WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<6000)
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, created_by_kind, created_by_id, created_at, updated_at)
			SELECT 'plain-'||x, 'org', 'ws', 'plain-'||x, 'user', 'ada', 'now', 'now' FROM n;
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, created_by_kind, created_by_id, created_at, updated_at)
			VALUES ('work', 'org', 'ws', 'Work', 'user', 'ada', 'now', 'now');`);
		let query = "";
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare: (sql) => {
					query = sql;
				},
			}),
		);
		await createOsGadgetRevision(db, {
			id: "r1",
			gadgetId: "work",
			organizationId: "org",
			manifest: '{"navigation":{"work":"deck"}}',
			createdByKind: "user",
			createdById: "ada",
		});
		sqlite.exec(`WITH RECURSIVE n(x) AS (SELECT 2 UNION ALL SELECT x+1 FROM n WHERE x<1000)
			INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at)
			SELECT 'history-'||x, 'org', 'work', x, '{}', 'user', 'ada', 'now' FROM n;
			ANALYZE;`);
		expect(
			(await listOsWorkApps(db, "org", { userIds: [] }, 1)).map(
				({ gadget }) => gadget.id,
			),
		).toEqual(["work"]);
		expect(query).not.toContain("json_extract");
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all("org", "org", "org", "active", "active", "org", 1, 1)
			.map((row) => String(row.detail))
			.join("\n");
		expect(plan).toContain("os_gadgets_org_work_status_created_idx");
		expect(plan).toContain("sqlite_autoindex_os_gadget_revisions_1 (id=?)");
		expect(plan).not.toMatch(/SCAN |TEMP B-TREE/);
		await createOsGadgetRevision(db, {
			id: "r2",
			gadgetId: "work",
			organizationId: "org",
			manifest: "{}",
			expectedRevision: 1000,
			createdByKind: "user",
			createdById: "ada",
		});
		expect(await listOsWorkApps(db, "org", { userIds: [] }, 201)).toEqual([]);
	} finally {
		sqlite.close();
	}
});

it("seeks Postgres card sources through the partial index and keeps membership", async () => {
	const { db, engine, close } = await createPGliteFacade();
	try {
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await engine.exec(ddl);
		// 1,200 unrelated apps in the reader's organization, each with history.
		await engine.exec(`SET session_replication_role = replica;
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, status, current_revision_id, created_by_kind, created_by_id, created_at)
			SELECT 'plain-'||x, 'org', 'ws', 'plain-'||x, 'active', 'plain-'||x||'-2', 'user', 'ada', lpad(x::text, 8, '0') FROM generate_series(1, 1200) x;
			INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id)
			SELECT 'plain-'||x||'-'||v, 'org', 'plain-'||x, v, '{"entry":"tedix:runtime/v1","config":{"settings":{}},"pad":"'||repeat('x', 2000)||'"}', 'user', 'ada' FROM generate_series(1, 1200) x, generate_series(1, 2) v;
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, status, current_revision_id, created_by_kind, created_by_id, created_at) VALUES
				('review', 'org', 'ws', 'review', 'active', 'review-1', 'user', 'ada', 'a'),
				('legacy', 'org', 'ws', 'legacy', 'active', 'legacy-1', 'user', 'ada', 'b'),
				('deck', 'org', 'ws', 'deck', 'active', 'deck-1', 'user', 'ada', 'c'),
				('archived', 'org', 'ws', 'archived', 'archived', 'archived-1', 'user', 'ada', 'd'),
				('replaced', 'org', 'ws', 'replaced', 'active', 'replaced-2', 'user', 'ada', 'e'),
				('other', 'other-org', 'ws-2', 'other', 'active', 'other-1', 'user', 'ada', 'f');
			INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id) VALUES
				('review-1', 'org', 'review', 1, '{"entry":"tedix:app/card-review"}', 'user', 'ada'),
				('legacy-1', 'org', 'legacy', 1, '{"entry":"tedix:app/decision-deck"}', 'user', 'ada'),
				('deck-1', 'org', 'deck', 1, '{"entry":"tedix:runtime/v1","config":{"settings":{"workView":"deck"}}}', 'user', 'ada'),
				('archived-1', 'org', 'archived', 1, '{"entry":"tedix:app/card-review"}', 'user', 'ada'),
				('replaced-1', 'org', 'replaced', 1, '{"entry":"tedix:app/card-review"}', 'user', 'ada'),
				('replaced-2', 'org', 'replaced', 2, '{"entry":"tedix:runtime/v1"}', 'user', 'ada'),
				('other-1', 'other-org', 'other', 1, '{"entry":"tedix:app/card-review","config":{"weightUpdate":{}}}', 'user', 'ada');
			ANALYZE os_gadgets; ANALYZE os_gadget_revisions;`);
		let statement = { text: "", params: [] as unknown[] };
		const query = engine.query.bind(engine);
		engine.query = ((text: string, params: unknown[], options: never) => {
			statement = { text, params };
			return query(text, params, options);
		}) as typeof engine.query;
		expect(
			(await listCardSourceApps(db, { organizationId: "org", limit: 201 })).map(
				({ gadget, revision }) => [gadget.id, revision.id],
			),
		).toEqual([
			["review", "review-1"],
			["legacy", "legacy-1"],
			["deck", "deck-1"],
		]);
		const plan = (
			await query<{ "QUERY PLAN": string }>(
				`EXPLAIN ${statement.text}`,
				statement.params,
			)
		).rows
			.map((row) => row["QUERY PLAN"])
			.join("\n");
		expect(plan).toContain("os_gadget_revisions_card_source_org_idx");
		expect(plan).not.toContain("Seq Scan on os_gadget_revisions");
		expect(
			(
				await listCardSourceApps(db, { weightUpdateOnly: true, limit: 500 })
			).map(({ gadget }) => gadget.id),
		).toEqual(["other"]);
	} finally {
		await close();
	}
});
