import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { batchNonEmpty } from "../../utils/batch";
import {
	buildBlueprintProvisioningStatements,
	getBlueprintApplyReceipt,
	type BlueprintProvisioningRows,
} from "./provisioning";
import { projects } from "../../schema-pg/tables/work";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";

const at = "2026-11-20T12:00:00.000Z";
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});
async function fixture(): Promise<DbQueryClient> {
	let db: DbQueryClient;
	const fixture = await createMigratedPostgres();
	closers.push(fixture.close);
	db = fixture.db;
	await fixture.engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other')",
	);

	await db.insert(osWorkspaces).values({
		id: "workspace",
		organizationId: "org",
		name: "Workspace",
		createdByKind: "user",
		createdById: "owner",
	});
	return db;
}
function provisioningRows(count: number): BlueprintProvisioningRows {
	return {
		projects: Array.from({ length: count }, (_, index) => ({
			id: `project-${index}`,
			orgId: "org",
			key: `P${index}`,
			name: `Project ${index}`,
			createdAt: at,
		})),
		projectLinks: Array.from({ length: count }, (_, index) => ({
			id: `link-${index}`,
			organizationId: "org",
			workspaceId: "workspace",
			projectId: `project-${index}`,
			createdByKind: "user",
			createdById: "owner",
			createdAt: at,
			updatedAt: at,
		})),
		epics: [],
		items: [],
		relations: [],
		epicItems: [],
		outputs: [],
		outputRevisions: [],
		schedules: [],
	};
}

describe("blueprint provisioning", () => {
	it("writes large related sets within D1 limits and reads receipts only in scope", async () => {
		const db = await fixture();
		const statements = buildBlueprintProvisioningStatements(
			db,
			provisioningRows(140),
		);
		expect(statements).toHaveLength(2);

		await db.batch(batchNonEmpty(statements));
		expect(
			(
				await db
					.select({ count: sql<number>`count(*)`.mapWith(Number) })
					.from(projects)
			)[0]?.count,
		).toBe(140);
		expect(
			(
				await db
					.select({ count: sql<number>`count(*)`.mapWith(Number) })
					.from(osWorkspaceProjects)
			)[0]?.count,
		).toBe(140);
		await db.insert(osWorkspaceResources).values({
			id: "receipt",
			organizationId: "org",
			workspaceId: "workspace",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "receipt",
			providerResourceId: "receipt",
			slot: "blueprint-apply-receipt",
			name: "Receipt",
			metadata: '{"applied":true}',
			createdByKind: "user",
			createdById: "owner",
		});
		expect(await getBlueprintApplyReceipt(db, "org", "workspace")).toBe(
			'{"applied":true}',
		);
		expect(
			await getBlueprintApplyReceipt(db, "other", "workspace"),
		).toBeUndefined();
	});
	it("rolls back projects and links when a later statement fails", async () => {
		const db = await fixture();
		const rows = provisioningRows(1);
		await expect(
			db.batch(
				batchNonEmpty([
					...buildBlueprintProvisioningStatements(db, rows),
					db
						.insert(projects)
						.values({ ...rows.projects[0]!, key: "Duplicate" }),
				]),
			),
		).rejects.toThrow();
		expect(
			await db.select().from(projects).where(eq(projects.id, "project-0")),
		).toEqual([]);
		expect(await db.select().from(osWorkspaceProjects)).toEqual([]);
	});
});
