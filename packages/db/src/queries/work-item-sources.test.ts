import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { type DbClient, createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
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
	const { db, engine, close } = await createMigratedPostgres();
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
	return { db, engine, addProject };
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

	it("lets the same source attach to a project AND a work item", async () => {
		const { db } = await fixture();
		await attach(db);
		await attach(db, { id: "s2", projectId: null, workItemId: "w1" });

		const { total } = await listWorkItemSources(db, { orgId: ORG });
		expect(total).toBe(2);
		const byItem = await listWorkItemSources(db, {
			orgId: ORG,
			workItemId: "w1",
		});
		expect(byItem.data.map((r) => r.id)).toEqual(["s2"]);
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
