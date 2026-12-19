import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps } from "../../schema/apps";
import { appTools } from "../../schema/tools";
import { createMigratedPostgres } from "../../test/test-postgres";
import { reportUnclassifiedWriteCapability } from "./write-capability";

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	return db;
}

async function seedApp(db: DbClient, id: string, slug: string) {
	await db.insert(coreTable(db, apps)).values({
		id,
		organizationId: "org-1",
		name: slug,
		slug,
		visibility: "public",
	});
}

async function seedTool(
	db: DbClient,
	values: Partial<typeof appTools.$inferInsert> & {
		id: string;
		appId: string;
		toolId: string;
	},
) {
	await db.insert(coreTable(db, appTools)).values({
		title: values.toolId,
		toolTypeId: "mcp",
		enabled: true,
		...values,
	});
}

describe("reportUnclassifiedWriteCapability", () => {
	it("lists every undeclared tool with the app and the reason it is unclassified", async () => {
		const db = await setup();
		await seedApp(db, "app-1", "atlassian");
		await seedApp(db, "app-2", "cms");

		// Upstream sends nothing → needs an explicit declaration.
		await seedTool(db, {
			id: "t-1",
			appId: "app-1",
			toolId: "createJiraIssue",
			schemaSource: "mcp",
		});
		// Annotated but the hints classify nothing.
		await seedTool(db, {
			id: "t-2",
			appId: "app-1",
			toolId: "getJiraIssue",
			annotations: { idempotentHint: true },
		});
		// Hints DO classify — the column just was never populated.
		await seedTool(db, {
			id: "t-3",
			appId: "app-2",
			toolId: "content_restore",
			annotations: { readOnlyHint: false },
		});
		// Already declared — must not appear.
		await seedTool(db, {
			id: "t-4",
			appId: "app-2",
			toolId: "content_delete",
			annotations: { destructiveHint: true },
			writeCapability: "destructive",
		});
		// Declared read-only — must not appear either. A report that listed
		// declared reads would be the same "everything is suspicious" noise the
		// gating change is trying to avoid.
		await seedTool(db, {
			id: "t-5",
			appId: "app-2",
			toolId: "content_list",
			annotations: { readOnlyHint: true },
			writeCapability: "read",
		});

		const report = await reportUnclassifiedWriteCapability(db);

		expect(report.totalTools).toBe(3);
		expect(report.totalApps).toBe(2);
		expect(report.truncated).toBe(false);
		expect(report.items.map((i) => i.toolId).sort()).toEqual([
			"content_restore",
			"createJiraIssue",
			"getJiraIssue",
		]);

		const byTool = new Map(report.items.map((i) => [i.toolId, i]));
		expect(byTool.get("createJiraIssue")).toMatchObject({
			appSlug: "atlassian",
			reason: "no_annotations",
			derivable: null,
			schemaSource: "mcp",
		});
		expect(byTool.get("getJiraIssue")).toMatchObject({
			reason: "inconclusive_annotations",
			derivable: null,
		});
		// Actionable: says exactly what a re-sync would write.
		expect(byTool.get("content_restore")).toMatchObject({
			appSlug: "cms",
			reason: "stale_sync",
			derivable: "write",
		});
		expect(report.summary).toContain("1 fixable by re-syncing");
	});

	// The report's stated job is "every currently unclassified tool". Scoping it
	// to enabled rows made the backlog look smaller than it is — a disabled row
	// is one re-enable away from being a live undeclared tool, and a backlog
	// report that under-counts itself is the one failure it cannot have.
	it("counts enabled and disabled undeclared tools in the summary", async () => {
		const db = await setup();
		await seedApp(db, "app-1", "atlassian");
		await seedTool(db, {
			id: "t-off",
			appId: "app-1",
			toolId: "nuke_tenant",
			enabled: false,
			writeCapability: null,
		});

		await seedTool(db, {
			id: "t-on",
			appId: "app-1",
			toolId: "list_projects",
		});

		const report = await reportUnclassifiedWriteCapability(db);

		expect(report.totalTools).toBe(2);
		expect(report.summary).toContain(
			"2 tool(s) across 1 app(s) have no declared write capability",
		);
		const item = report.items.find((row) => row.toolId === "nuke_tenant");
		expect(item).toBeDefined();
		expect(item?.enabled).toBe(false);
	});
});
