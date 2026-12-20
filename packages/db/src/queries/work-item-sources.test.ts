import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { type DbClient, createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	applyMigrations,
	corePostgresMigrations,
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../test/test-postgres";
import { attachWorkItemSource } from "./work-item-sources/attach";
import {
	getSourceFreshness,
	listWorkItemSources,
} from "./work-item-sources/reads";
import {
	listTombstoneCandidateSources,
	markMissingSources,
	tombstoneMissingSources,
} from "./work-item-sources/reconcile";
import type { AttachSourceInput } from "./work-item-sources/types";

const ORG = "org-1";
const PROJECT = "proj-acme";
const T0 = "2026-08-01T00:00:00.000Z";
const T1 = "2026-08-02T00:00:00.000Z";
const T5 = "2026-08-06T00:00:00.000Z";

async function fixture() {
	const { db, engine, close, url } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org One','org-1'),('org-2','Org Two','org-2')
	`);
	const addProject = (id: string, orgId = ORG) =>
		engine.query(
			"INSERT INTO projects (id, org_id, key, name, status, created_at) VALUES ($1,$2,$1,$1,'active',$3)",
			[id, orgId, T0],
		);
	await addProject(PROJECT);
	await engine.query(
		"INSERT INTO work_items (id, org_id, title, project_id, created_at, admission_spec_revision) VALUES ('w1',$1,'Engagement Status',$2,$3,'test')",
		[ORG, PROJECT, T0],
	);
	return { db, engine, addProject, url };
}

function attach(db: DbClient, overrides: Partial<AttachSourceInput> = {}) {
	return attachWorkItemSource(db, {
		id: "s1",
		orgId: ORG,
		projectId: PROJECT,
		provider: "notion",
		externalId: "page-1",
		contentHash: "hash-a",
		now: T0,
		...overrides,
	});
}

const notionSweep = { orgId: ORG, provider: "notion" };

describe("attachWorkItemSource", () => {
	it("requires an owner", async () => {
		const { db } = await fixture();
		await expect(
			attach(db, { projectId: null, workItemId: null }),
		).rejects.toMatchObject({ reason: "no_owner" });
	});

	it("rejects an owner from another org", async () => {
		const { db, engine, addProject } = await fixture();
		await addProject("foreign", "org-2");
		await expect(attach(db, { projectId: "foreign" })).rejects.toMatchObject({
			reason: "owner_wrong_org",
		});
		expect(
			(await engine.query("SELECT id FROM work_item_sources")).rows,
		).toEqual([]);
	});

	it("reuses the source and records a change only when its hash moves", async () => {
		const { db } = await fixture();
		await attach(db);
		const again = await attach(db, { id: "s-other", now: T1 });

		expect(again).toMatchObject({
			id: "s1",
			state: "current",
			lastCheckedAt: T1,
			lastChangedAt: null,
		});

		const moved = await attach(db, { contentHash: "hash-b", now: T5 });
		expect(moved).toMatchObject({
			state: "changed",
			lastChangedAt: T5,
			contentHash: "hash-b",
		});
	});

	it("D1 owner uniqueness makes concurrent attaches converge to one row", async () => {
		const db = d1SourceFixture();
		const [a, b] = await Promise.all([
			attach(db, { id: "s-a" }),
			attach(db, { id: "s-b" }),
		]);
		expect(a.id).toBe(b.id);
		const { data } = await listWorkItemSources(db, { orgId: ORG });
		expect(data.map((row) => row.id)).toEqual([a.id]);
	});

	it("Postgres owner uniqueness makes concurrent attaches converge across sessions", async () => {
		const { db, url } = await fixture();
		const writer = await createPostgresSessionStore(url);
		try {
			const [a, b] = await Promise.all([
				attach(db, { id: "s-a" }),
				attach(writer.db, { id: "s-b" }),
			]);
			expect(a.id).toBe(b.id);
			const { data } = await listWorkItemSources(db, { orgId: ORG });
			expect(data.map((row) => row.id)).toEqual([a.id]);

			const ids = [a.id];
			for (const [prefix, projectId] of [
				["both", PROJECT],
				["work", null],
			] as const) {
				const owner = { projectId, workItemId: "w1" };
				const [first, second] = await Promise.all([
					attach(db, { ...owner, id: `${prefix}-a` }),
					attach(writer.db, { ...owner, id: `${prefix}-b` }),
				]);
				expect(first.id).toBe(second.id);
				ids.push(first.id);
			}
			const persisted = await listWorkItemSources(db, { orgId: ORG });
			expect(persisted.data.map((row) => row.id).sort()).toEqual(ids.sort());
		} finally {
			await writer.close();
		}
	});

	it("keeps Work references after Work deletion and cascades project-owned sources", async () => {
		const { db, engine } = await fixture();
		await attach(db, { id: "project" });
		await attach(db, { id: "both", workItemId: "w1" });
		await attach(db, { id: "work", projectId: null, workItemId: "w1" });
		await engine.exec("DELETE FROM work_items WHERE id = 'w1'");
		const sources = () =>
			engine.query(
				"SELECT id, work_item_id FROM work_item_sources ORDER BY id",
			);
		expect((await sources()).rows).toEqual([
			{ id: "both", work_item_id: "w1" },
			{ id: "project", work_item_id: null },
			{ id: "work", work_item_id: "w1" },
		]);
		await engine.query("DELETE FROM projects WHERE id = $1", [PROJECT]);
		expect((await sources()).rows).toEqual([
			{ id: "work", work_item_id: "w1" },
		]);
	});
});

it("diagnoses duplicates before upgrading and leaves the legacy table unchanged on failure", async () => {
	const upgrade = corePostgresMigrations().find((migration) =>
		migration.sql.some((statement) =>
			statement.includes("work_item_source_duplicates"),
		),
	);
	if (!upgrade)
		throw new Error("Missing Work source owner uniqueness migration");
	expect(upgrade.sql).toHaveLength(1);
	const { engine, url } = await fixture();
	// This migration only adds indexes. Remove that delta in the isolated
	// database to reproduce the legacy table without replaying the full history.
	await engine.exec(`
		DROP INDEX uniq_work_item_source_owner_external_both,
			uniq_work_item_source_owner_external_project,
			uniq_work_item_source_owner_external_work_item,
			uniq_work_item_source_owner_external_orphan
	`);
	await engine.query(
		`
		INSERT INTO work_item_sources
			(id, org_id, project_id, work_item_id, provider, external_id, created_at, updated_at)
		SELECT id, org_id, project_id, work_item_id, 'notion', 'page-1', $2, $2
		FROM (VALUES
			('both', 'org-1', $1::text, 'w1'), ('project', 'org-1', $1, NULL),
			('work', 'org-1', NULL, 'w1'), ('orphan', 'org-1', NULL, NULL),
			('other-org', 'org-2', NULL, NULL)
		) AS owners(id, org_id, project_id, work_item_id)
	`,
		[PROJECT, T0],
	);
	const preflight = readFileSync(
		new URL(
			"../../examples/pg-work-item-source-duplicates.sql",
			import.meta.url,
		),
		"utf8",
	);
	const snapshot = () =>
		engine.query("SELECT * FROM work_item_sources ORDER BY id");
	const clean = await snapshot();
	expect((await engine.query(preflight)).rows).toEqual([]);
	await engine.exec("BEGIN");
	try {
		await engine.exec(`
			INSERT INTO work_item_sources
				(id, org_id, project_id, work_item_id, provider, external_id, created_at, updated_at)
			SELECT id || '-duplicate', org_id, project_id, work_item_id, provider, external_id, created_at, updated_at
			FROM work_item_sources WHERE org_id = 'org-1'
		`);
		const duplicates = await snapshot();
		expect((await engine.query(preflight)).rows).toMatchObject([
			{
				org_id: ORG,
				project_id: PROJECT,
				work_item_id: "w1",
				source_count: 2,
			},
			{
				org_id: ORG,
				project_id: PROJECT,
				work_item_id: null,
				source_count: 2,
			},
			{ org_id: ORG, project_id: null, work_item_id: "w1", source_count: 2 },
			{ org_id: ORG, project_id: null, work_item_id: null, source_count: 2 },
		]);
		await engine.exec("SAVEPOINT before_upgrade");
		await expect(engine.exec(upgrade.sql[0]!)).rejects.toMatchObject({
			constraint: "work_item_source_duplicates",
		});
		await engine.exec("ROLLBACK TO SAVEPOINT before_upgrade");
		expect(await snapshot()).toEqual(duplicates);
		expect(
			(
				await engine.query(`
			SELECT indexname FROM pg_indexes WHERE tablename = 'work_item_sources'
			AND indexname LIKE 'uniq_work_item_source_owner_external_%'
		`)
			).rows,
		).toEqual([]);
	} finally {
		await engine.exec("ROLLBACK");
	}
	await applyMigrations(url, [upgrade]);
	expect(await snapshot()).toEqual(clean);
	await expect(
		engine.exec(`
		INSERT INTO work_item_sources (id, org_id, provider, external_id, created_at, updated_at)
		VALUES ('orphan-repeat', 'org-2', 'notion', 'page-1', 'test', 'test')
	`),
	).rejects.toMatchObject({
		constraint: "uniq_work_item_source_owner_external_orphan",
	});
});

describe("reconciliation ladder", () => {
	it("keeps overdue missing sources as reversible evidence for the requested project", async () => {
		const { db, addProject } = await fixture();
		await addProject("proj-other");
		await attach(db);
		await attach(db, {
			id: "s2",
			projectId: "proj-other",
			externalId: "page-2",
		});
		await markMissingSources(db, {
			...notionSweep,
			seenExternalIds: [],
			now: T0,
		});

		const sweep = { ...notionSweep, projectId: PROJECT };
		const early = await tombstoneMissingSources(db, { ...sweep, now: T1 });
		expect(early.tombstoned).toEqual([]);

		const overdue = await tombstoneMissingSources(db, { ...sweep, now: T5 });
		expect(overdue.tombstoned).toEqual(["s1"]);

		const live = await listWorkItemSources(db, { orgId: ORG });
		expect(live.data).toMatchObject([{ id: "s2", state: "missing" }]);
		const evidence = await listWorkItemSources(db, {
			orgId: ORG,
			projectId: PROJECT,
			includeTombstoned: true,
		});
		expect(evidence.data).toMatchObject([
			{ id: "s1", state: "tombstoned", tombstonedAt: T5 },
		]);
		expect(await attach(db, { id: "s-returned", now: T5 })).toMatchObject({
			id: "s1",
			state: "current",
			tombstonedAt: null,
			missingSinceAt: null,
		});
	});

	it("previews a sweep in dry run without changing any row", async () => {
		const { db, engine } = await fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "page-2" });
		await markMissingSources(db, {
			...notionSweep,
			seenExternalIds: ["page-1"],
			now: T0,
		});
		const snapshot = async () =>
			(await engine.query("SELECT * FROM work_item_sources ORDER BY id")).rows;
		const before = await snapshot();

		const { marked } = await markMissingSources(
			db,
			{
				...notionSweep,
				seenExternalIds: [],
				now: T5,
			},
			{ dryRun: true },
		);
		const { tombstoned } = await listTombstoneCandidateSources(db, {
			...notionSweep,
			now: T5,
		});

		expect(marked).toBe(1);
		expect(tombstoned).toEqual(["s2"]);
		expect(await snapshot()).toEqual(before);
	});

	it.each(["Postgres", "D1"] as const)(
		"spares seen sources and marks a large missing set on %s",
		async (store) => {
			const db =
				store === "Postgres" ? (await fixture()).db : d1SourceFixture();
			await attach(db);
			// D1 allows 100 bound parameters per statement.
			const missing = Array.from({ length: 101 }, (_, i) => `gone-${i}`);
			for (const id of missing) await attach(db, { id, externalId: id });

			const { marked } = await markMissingSources(db, {
				...notionSweep,
				seenExternalIds: ["page-1", ...missing.map((id) => `unattached-${id}`)],
				now: T1,
			});
			expect(marked).toBe(missing.length);

			const { data } = await listWorkItemSources(db, {
				orgId: ORG,
				limit: missing.length + 1,
			});
			const current = data.filter((row) => row.state === "current");
			expect(current.map((row) => row.externalId)).toEqual(["page-1"]);
			expect(data.filter((row) => row.state === "missing")).toHaveLength(
				missing.length,
			);
		},
	);
});

describe("getSourceFreshness", () => {
	it("reports index rot by state and the oldest check", async () => {
		const { db } = await fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "page-2", now: T1 });
		await attach(db, {
			id: "s3",
			externalId: "page-3",
			contentHash: null,
			now: T1,
		});
		await markMissingSources(db, {
			...notionSweep,
			seenExternalIds: ["page-1", "page-3"],
			now: T1,
		});

		const report = await getSourceFreshness(db, {
			orgId: ORG,
			projectId: PROJECT,
		});
		expect(report).toEqual({
			total: 3,
			byState: { current: 2, missing: 1 },
			oldestCheckedAt: T0,
			neverChecked: 1,
		});
	});

	it("scopes to one work item and provider, counting tombstoned sources", async () => {
		const { db } = await fixture();
		await attach(db);
		await attach(db, {
			id: "s2",
			projectId: null,
			workItemId: "w1",
			externalId: "page-2",
		});
		await attach(db, {
			id: "s3",
			projectId: null,
			workItemId: "w1",
			provider: "github",
			externalId: "pr-1",
		});
		await markMissingSources(db, {
			...notionSweep,
			seenExternalIds: ["page-1"],
			now: T0,
		});
		await tombstoneMissingSources(db, { orgId: ORG, now: T5 });

		const notion = await getSourceFreshness(db, {
			...notionSweep,
			workItemId: "w1",
		});
		expect(notion).toMatchObject({ total: 1, byState: { tombstoned: 1 } });
	});
});

function d1SourceFixture() {
	const sqlite = createMigratedSqlite();
	onTestFinished(() => sqlite.close());
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('${ORG}','Org One','org-1');
		INSERT INTO projects (id,org_id,key,name,status,created_at)
		VALUES ('${PROJECT}','${ORG}','PROJECT','Project','active','${T0}');
	`);
	return createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
}
