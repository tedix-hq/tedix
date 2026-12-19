import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { osWorkspaces } from "../../schema/os-workspaces";
import { confirmOsWorkspaceFile } from "./files";

describe("file resource persistence", () => {
	it("retains resource-only confirmations idempotently without document tables", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(
			"INSERT INTO organizations(id, name, slug) VALUES ('org-1', 'Org', 'org-1')",
		);
		const resource = {
			id: "file-1",
			organizationId: "org-1",
			workspaceId: "ws-1",
			providerId: "tedix",
			connectionScope: "tenant" as const,
			resourceType: "file",
			providerResourceId: "file-1",
			name: "File",
			createdByKind: "user" as const,
			createdById: "u-1",
			createdAt: "2026-11-12",
			updatedAt: "2026-11-12",
		};
		await db.insert(coreTable(db, osWorkspaces)).values({
			id: "ws-1",
			organizationId: "org-1",
			name: "Files",
			createdByKind: "user",
			createdById: "u-1",
			createdAt: "2026-11-12",
			updatedAt: "2026-11-12",
		});
		const count = async () =>
			(
				await engine.query<{ n: number }>(
					"SELECT count(*)::int AS n FROM os_workspace_resources",
				)
			).rows[0]?.n;
		await confirmOsWorkspaceFile(db, { resource });
		await confirmOsWorkspaceFile(db, { resource });
		expect(await count()).toBe(1);
		await expect(
			confirmOsWorkspaceFile(db, {
				resource,
				output: {
					id: "output-1",
					organizationId: "org-1",
					kind: "document",
					title: "File",
					createdByKind: "user",
					createdById: "u-1",
				},
			}),
		).rejects.toThrow("workspace object service");
		expect(await count()).toBe(1);
	});
});
