import { projects } from "../../schema-pg/tables/work";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	createOsWorkspaceProject,
	getOsWorkspaceProject,
	listOsWorkspaceProjects,
	reactivateOsWorkspaceProject,
	removeOsWorkspaceProject,
} from "./projects";

async function seed() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org'),('org-2','Other','other')",
	);
	await db.insert(projects).values({
		id: "project-1",
		orgId: "org-1",
		key: "FIN",
		name: "Finance",
		createdAt: "2026-09-21T00:00:00.000Z",
	});
	await db.insert(osWorkspaces).values({
		id: "workspace-1",
		organizationId: "org-1",
		name: "Books",
		createdByKind: "user",
		createdById: "user-1",
	});
	const link = await createOsWorkspaceProject(db, {
		id: "link-1",
		organizationId: "org-1",
		workspaceId: "workspace-1",
		projectId: "project-1",
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-09-21T00:00:00.000Z",
		updatedAt: "2026-09-21T00:00:00.000Z",
	});
	return { db, link };
}

describe("OS Workspace Work projects", () => {
	it("scopes links by organization and Workspace", async () => {
		const { db } = await seed();
		expect(
			await listOsWorkspaceProjects(db, {
				organizationId: "org-1",
				workspaceId: "workspace-1",
				status: "active",
			}),
		).toHaveLength(1);
		expect(
			await getOsWorkspaceProject(db, {
				organizationId: "org-2",
				workspaceId: "workspace-1",
				projectId: "project-1",
			}),
		).toBeUndefined();
	});

	it("soft-removes with CAS and reactivates the canonical link", async () => {
		const { db, link } = await seed();
		expect(
			await removeOsWorkspaceProject(db, {
				organizationId: "org-1",
				workspaceId: "workspace-1",
				projectId: "project-1",
				expectedUpdatedAt: "stale",
				now: "2026-09-21T01:00:00.000Z",
			}),
		).toBeUndefined();
		const removed = await removeOsWorkspaceProject(db, {
			organizationId: "org-1",
			workspaceId: "workspace-1",
			projectId: "project-1",
			expectedUpdatedAt: link.updatedAt,
			now: "2026-09-21T01:00:00.000Z",
		});
		expect(removed?.status).toBe("removed");
		const restored = await reactivateOsWorkspaceProject(db, {
			organizationId: "org-1",
			workspaceId: "workspace-1",
			projectId: "project-1",
			now: "2026-09-21T02:00:00.000Z",
		});
		expect(restored).toMatchObject({ status: "active", removedAt: null });
	});
});
