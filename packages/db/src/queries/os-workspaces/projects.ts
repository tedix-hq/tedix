import { and, asc, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type NewOsWorkspaceProjectRow,
	type OsWorkspaceProjectRow,
	osWorkspaceProjects as d1OsWorkspaceProjects,
} from "../../schema/os-workspaces";
import { projects as d1Projects } from "../../schema/projects";

export interface OsWorkspaceProjectScope {
	organizationId: string;
	workspaceId: string;
}

export function listOsWorkspaceLinkedWorkProjects(
	db: DbQueryClient,
	params: OsWorkspaceProjectScope,
) {
	const links = coreTable(db, d1OsWorkspaceProjects);
	const projects = coreTable(db, d1Projects);
	return db
		.select({
			id: projects.id,
			name: projects.name,
			status: projects.status,
			metadata: projects.metadata,
		})
		.from(links)
		.innerJoin(
			projects,
			and(
				eq(projects.id, links.projectId),
				eq(projects.orgId, links.organizationId),
			),
		)
		.where(
			and(
				eq(links.organizationId, params.organizationId),
				eq(links.workspaceId, params.workspaceId),
				eq(links.status, "active"),
			),
		)
		.orderBy(asc(links.createdAt), asc(links.id));
}

export async function listOsWorkspaceProjects(
	db: DbQueryClient,
	params: OsWorkspaceProjectScope & {
		status?: OsWorkspaceProjectRow["status"];
		limit?: number;
	},
): Promise<OsWorkspaceProjectRow[]> {
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const conditions = [
		eq(osWorkspaceProjects.organizationId, params.organizationId),
		eq(osWorkspaceProjects.workspaceId, params.workspaceId),
	];
	if (params.status)
		conditions.push(eq(osWorkspaceProjects.status, params.status));
	return db
		.select()
		.from(osWorkspaceProjects)
		.where(and(...conditions))
		.orderBy(asc(osWorkspaceProjects.createdAt), asc(osWorkspaceProjects.id))
		.limit(Math.min(Math.max(params.limit ?? 100, 1), 500));
}

export async function getOsWorkspaceProject(
	db: DbQueryClient,
	params: OsWorkspaceProjectScope & { projectId: string },
): Promise<OsWorkspaceProjectRow | undefined> {
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const [row] = await db
		.select()
		.from(osWorkspaceProjects)
		.where(
			and(
				eq(osWorkspaceProjects.organizationId, params.organizationId),
				eq(osWorkspaceProjects.workspaceId, params.workspaceId),
				eq(osWorkspaceProjects.projectId, params.projectId),
			),
		)
		.limit(1);
	return row;
}

export async function createOsWorkspaceProject(
	db: DbQueryClient,
	row: NewOsWorkspaceProjectRow,
): Promise<OsWorkspaceProjectRow> {
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const [created] = await db
		.insert(osWorkspaceProjects)
		.values(row)
		.returning();
	if (!created) throw new Error("OS workspace project insert returned no row");
	return created;
}

export async function reactivateOsWorkspaceProject(
	db: DbQueryClient,
	params: OsWorkspaceProjectScope & { projectId: string; now: string },
): Promise<OsWorkspaceProjectRow | undefined> {
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const [row] = await db
		.update(osWorkspaceProjects)
		.set({ status: "active", removedAt: null, updatedAt: params.now })
		.where(
			and(
				eq(osWorkspaceProjects.organizationId, params.organizationId),
				eq(osWorkspaceProjects.workspaceId, params.workspaceId),
				eq(osWorkspaceProjects.projectId, params.projectId),
				eq(osWorkspaceProjects.status, "removed"),
			),
		)
		.returning();
	return row;
}

export async function removeOsWorkspaceProject(
	db: DbQueryClient,
	params: OsWorkspaceProjectScope & {
		projectId: string;
		expectedUpdatedAt: string;
		now: string;
	},
): Promise<OsWorkspaceProjectRow | undefined> {
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const [row] = await db
		.update(osWorkspaceProjects)
		.set({ status: "removed", removedAt: params.now, updatedAt: params.now })
		.where(
			and(
				eq(osWorkspaceProjects.organizationId, params.organizationId),
				eq(osWorkspaceProjects.workspaceId, params.workspaceId),
				eq(osWorkspaceProjects.projectId, params.projectId),
				eq(osWorkspaceProjects.status, "active"),
				eq(osWorkspaceProjects.updatedAt, params.expectedUpdatedAt),
			),
		)
		.returning();
	return row;
}
