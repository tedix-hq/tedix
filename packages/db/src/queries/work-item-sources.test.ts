import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	attachWorkItemSource,
	getSourceFreshness,
	listTombstoneCandidateSources,
	listWorkItemSources,
	markMissingSources,
	tombstoneMissingSources,
	WorkItemSourceError,
} from "./work-item-sources";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const PROJECT = "proj-acme";
const T0 = "2026-08-01T00:00:00.000Z";
const T1 = "2026-08-02T00:00:00.000Z";
const T5 = "2026-08-06T00:00:00.000Z";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO projects (id, org_id, key, name, status, created_at) VALUES (?,?,?,?,?,?)",
		)
		.run(PROJECT, ORG, "ACME", "acme", "active", T0);
	sqlite
		.prepare(
			"INSERT INTO work_items (id, org_id, title, project_id, created_at, admission_spec_revision) VALUES (?,?,?,?,?,?)",
		)
		.run("w1", ORG, "Engagement Status", PROJECT, T0, "test");
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

function attach(
	db: ReturnType<typeof fixture>["db"],
	over: Record<string, unknown> = {},
) {
	return attachWorkItemSource(db, {
		id: "s1",
		orgId: ORG,
		projectId: PROJECT,
		provider: "notion",
		externalId: "page-1",
		kind: "page",
		externalUrl: "https://notion.so/page-1",
		title: "Acme — AI Workflow Activation Pilot",
		contentHash: "hash-a",
		now: T0,
		...over,
	} as Parameters<typeof attachWorkItemSource>[1]);
}

describe("attachWorkItemSource", () => {
	it("requires an owner", async () => {
		const { db } = fixture();
		await expect(
			attach(db, { projectId: null, workItemId: null }),
		).rejects.toBeInstanceOf(WorkItemSourceError);
	});

	it("rejects an owner from another org", async () => {
		const { db, sqlite } = fixture();
		sqlite
			.prepare(
				"INSERT INTO projects (id, org_id, key, name, status, created_at) VALUES (?,?,?,?,?,?)",
			)
			.run("foreign", OTHER_ORG, "X", "x", "active", T0);
		await expect(attach(db, { projectId: "foreign" })).rejects.toMatchObject({
			reason: "owner_wrong_org",
		});
	});

	it("is idempotent: re-attaching an unchanged source only refreshes the check", async () => {
		const { db } = fixture();
		await attach(db);
		const again = await attach(db, { id: "s-other", now: T1 });

		expect(again.id).toBe("s1"); // same row, not a duplicate
		expect(again.state).toBe("current");
		expect(again.lastCheckedAt).toBe(T1);
		expect(again.lastChangedAt).toBeNull();

		const { total } = await listWorkItemSources(db, { orgId: ORG });
		expect(total).toBe(1);
	});

	it("concurrent attaches of the same source both succeed and leave one row", async () => {
		const { db, sqlite } = fixture();
		const [a, b] = await Promise.all([
			attach(db, { id: "s-a" }),
			attach(db, { id: "s-b" }),
		]);
		expect(a.id).toBe(b.id);
		const count = sqlite
			.prepare("SELECT count(*) AS n FROM work_item_sources")
			.get() as { n: number };
		expect(count.n).toBe(1);
	});

	it("flags a moved content hash as changed and stamps when it moved", async () => {
		const { db } = fixture();
		await attach(db);
		const moved = await attach(db, { contentHash: "hash-b", now: T1 });

		expect(moved.state).toBe("changed");
		expect(moved.lastChangedAt).toBe(T1);
		expect(moved.contentHash).toBe("hash-b");
	});

	it("lets the same source attach to a project AND a work item", async () => {
		const { db } = fixture();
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
	it("marks sources the sweep did not see as missing, sparing the ones it did", async () => {
		const { db } = fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "page-2" });

		const { marked } = await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: ["page-1"],
			now: T1,
		});
		expect(marked).toBe(1);

		const all = await listWorkItemSources(db, { orgId: ORG });
		const states = Object.fromEntries(
			all.data.map((r) => [r.externalId, r.state]),
		);
		expect(states).toEqual({ "page-1": "current", "page-2": "missing" });
	});

	it("does not tombstone inside the grace period, and does after it", async () => {
		const { db } = fixture();
		await attach(db);
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: [],
			now: T0,
		});

		const early = await tombstoneMissingSources(db, { orgId: ORG, now: T1 });
		expect(early.tombstoned).toEqual([]); // 24h < 72h grace

		const late = await tombstoneMissingSources(db, { orgId: ORG, now: T5 });
		expect(late.tombstoned).toEqual(["s1"]);
	});

	it("tombstones only the requested project's overdue missing sources", async () => {
		const { db, sqlite } = fixture();
		sqlite
			.prepare(
				"INSERT INTO projects (id, org_id, key, name, status, created_at) VALUES (?,?,?,?,?,?)",
			)
			.run("proj-other", ORG, "OTHER", "other", "active", T0);
		await attach(db);
		await attach(db, {
			id: "s2",
			projectId: "proj-other",
			externalId: "page-2",
		});
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: [],
			now: T0,
		});

		const { tombstoned } = await tombstoneMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			projectId: PROJECT,
			now: T5,
		});
		expect(tombstoned).toEqual(["s1"]);

		const all = await listWorkItemSources(db, {
			orgId: ORG,
			includeTombstoned: true,
		});
		const states = Object.fromEntries(all.data.map((r) => [r.id, r.state]));
		expect(states).toEqual({ s1: "tombstoned", s2: "missing" });
	});

	it("revives a tombstoned source that reappears upstream", async () => {
		const { db } = fixture();
		await attach(db);
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: [],
			now: T0,
		});
		await tombstoneMissingSources(db, { orgId: ORG, now: T5 });

		const revived = await attach(db, { now: T5 });
		expect(revived.state).toBe("current");
		expect(revived.tombstonedAt).toBeNull();
		expect(revived.missingSinceAt).toBeNull();
	});

	it("hides tombstoned sources from live reads but keeps them as evidence", async () => {
		const { db } = fixture();
		await attach(db);
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: [],
			now: T0,
		});
		await tombstoneMissingSources(db, { orgId: ORG, now: T5 });

		const live = await listWorkItemSources(db, { orgId: ORG });
		expect(live.total).toBe(0);

		const withEvidence = await listWorkItemSources(db, {
			orgId: ORG,
			includeTombstoned: true,
		});
		expect(withEvidence.total).toBe(1);
		expect(withEvidence.data[0]?.tombstonedAt).toBe(T5);
	});

	it("previews a sweep in dry run without changing any row", async () => {
		const { db, sqlite } = fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "page-2" });
		await attach(db, { id: "s3", externalId: "page-3" });
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: ["page-1", "page-2"],
			now: T0,
		});
		const snapshot = () =>
			sqlite.prepare("SELECT * FROM work_item_sources ORDER BY id").all();
		const before = snapshot();

		const { marked } = await markMissingSources(
			db,
			{
				orgId: ORG,
				provider: "notion",
				seenExternalIds: ["page-1"],
				now: T5,
			},
			{ dryRun: true },
		);
		const { tombstoned } = await listTombstoneCandidateSources(db, {
			orgId: ORG,
			provider: "notion",
			now: T5,
		});

		expect(marked).toBe(1);
		expect(tombstoned).toEqual(["s3"]);
		expect(snapshot()).toEqual(before);
	});

	it("chunks a wide seen-set without dropping the exclusion", async () => {
		const { db } = fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "gone" });
		// Wider than SEEN_ID_CHUNK, so the NOT IN is split across conditions.
		const seen = ["page-1", ...Array.from({ length: 120 }, (_, i) => `x${i}`)];

		const { marked } = await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: seen,
			now: T1,
		});
		expect(marked).toBe(1);

		const all = await listWorkItemSources(db, { orgId: ORG });
		const states = Object.fromEntries(
			all.data.map((r) => [r.externalId, r.state]),
		);
		expect(states).toEqual({ "page-1": "current", gone: "missing" });
	});
});

describe("getSourceFreshness", () => {
	it("reports index rot by state and the oldest check", async () => {
		const { db } = fixture();
		await attach(db);
		await attach(db, { id: "s2", externalId: "page-2", now: T1 });
		await attach(db, {
			id: "s3",
			externalId: "page-3",
			contentHash: null,
			now: T1,
		});
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: ["page-1", "page-3"],
			now: T1,
		});

		const report = await getSourceFreshness(db, {
			orgId: ORG,
			projectId: PROJECT,
		});
		expect(report.total).toBe(3);
		expect(report.byState.missing).toBe(1);
		expect(report.oldestCheckedAt).toBe(T0);
		// Attached by reference with no hash — never content-checked.
		expect(report.neverChecked).toBe(1);
	});

	it("scopes to one work item and provider, counting tombstoned sources", async () => {
		const { db } = fixture();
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
			externalId: "page-3",
		});
		await attach(db, {
			id: "s4",
			projectId: null,
			workItemId: "w1",
			provider: "github",
			externalId: "pr-1",
		});
		await markMissingSources(db, {
			orgId: ORG,
			provider: "notion",
			seenExternalIds: ["page-1", "page-2"],
			now: T0,
		});
		await tombstoneMissingSources(db, { orgId: ORG, now: T5 });

		const item = await getSourceFreshness(db, { orgId: ORG, workItemId: "w1" });
		const rows = await listWorkItemSources(db, {
			orgId: ORG,
			workItemId: "w1",
			includeTombstoned: true,
		});
		expect(item.total).toBe(3);
		expect(item.total).toBe(rows.total);
		expect(item.byState.tombstoned).toBe(1);

		const notion = await getSourceFreshness(db, {
			orgId: ORG,
			workItemId: "w1",
			provider: "notion",
		});
		expect(notion.total).toBe(2);
	});
});
