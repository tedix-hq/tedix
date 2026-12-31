import {
	and,
	asc,
	desc,
	eq,
	isNotNull,
	not,
	notExists,
	sql,
} from "drizzle-orm";
import { anyIds, containsText, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { osGadgetRevisions, osGadgets } from "../../schema-pg/tables/os-apps";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";
import type { NewOsGadgetRow, OsGadgetRow } from "../../schema/os-gadgets";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import {
	osWorkspaceVisibleToPredicate,
	type OsWorkspaceViewer,
} from "./workspaces";

export interface OsGadgetScopeParams {
	organizationId: string;
	gadgetId: string;
}

export interface ListOsGadgetsOptions {
	workspaceId?: string;
	status?: OsGadgetRow["status"];
	excludeIds?: readonly string[];
	limit?: number;
	offset?: number;
}

export interface UpdateOsGadgetPatch {
	name?: string;
	description?: string | null;
	status?: OsGadgetRow["status"];
}

export async function createOsGadget(
	db: DbQueryClient,
	gadget: NewOsGadgetRow,
): Promise<OsGadgetRow> {
	const [row] = await db.insert(osGadgets).values(gadget).returning();
	if (!row) {
		throw new Error("OS gadget insert returned no row");
	}
	await announceOsWorkspaceChange(db, row.workspaceId, "files");
	return row;
}

export async function getOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<OsGadgetRow | undefined> {
	const [row] = await db
		.select()
		.from(osGadgets)
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
			),
		)
		.limit(1);
	return row;
}

/** Whether an app of any status already has exactly this name in the workspace. */
export async function isOsGadgetNameTaken(
	db: DbQueryClient,
	params: { organizationId: string; workspaceId: string; name: string },
): Promise<boolean> {
	const rows = await db
		.select({ id: osGadgets.id })
		.from(osGadgets)
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.workspaceId, params.workspaceId),
				eq(osGadgets.name, params.name),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function listOsGadgets(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsGadgetsOptions = {},
): Promise<OsGadgetRow[]> {
	const conditions = [eq(osGadgets.organizationId, organizationId)];
	if (options.workspaceId) {
		conditions.push(eq(osGadgets.workspaceId, options.workspaceId));
	}
	if (options.status) {
		conditions.push(eq(osGadgets.status, options.status));
	}
	if (options.excludeIds?.length) {
		conditions.push(not(anyIds(osGadgets.id, options.excludeIds)));
	}
	return db
		.select()
		.from(osGadgets)
		.where(and(...conditions))
		.orderBy(asc(osGadgets.name), asc(osGadgets.id))
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500))
		.offset(options.offset ?? 0);
}

/** The active app whose current version opens by default in its workspace. */
export async function getOsWorkspaceDefaultAppId(
	db: DbQueryClient,
	organizationId: string,
	workspaceId: string,
): Promise<string | null> {
	// Look each current version up by its ID. Joined on the organization as
	// well, Postgres read every version in the organization once per app
	// whenever its statistics did not know the organization yet.
	const opensByDefault = sql`(select ${osGadgetRevisions.manifest}::jsonb #>> '{navigation,workspaceDefault}' from ${osGadgetRevisions} where ${osGadgetRevisions.id} = ${osGadgets.currentRevisionId})`;
	const [row] = await db
		.select({ id: osGadgets.id })
		.from(osGadgets)
		.where(
			and(
				eq(osGadgets.organizationId, organizationId),
				eq(osGadgets.workspaceId, workspaceId),
				eq(osGadgets.status, "active"),
				sql`${opensByDefault} = 'true'`,
			),
		)
		.orderBy(asc(osGadgets.name), asc(osGadgets.id))
		.limit(1);
	return row?.id ?? null;
}

/** Apps matching every search term, best name match first; without a query, the last changed first. */
export function searchOsWorkspaceApps(
	db: DbQueryClient,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	options: { query?: string; limit: number },
) {
	const name = sql`lower(${osGadgets.name})`;
	const text = sql`lower(${osGadgets.name} || ' workspace app ' || ${osWorkspaces.name} || ' ' || coalesce(${osGadgets.description}, ''))`;
	const terms = (options.query ?? "")
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
	const nameMatch = and(...terms.map((term) => containsText(name, term)));
	return db
		.select({
			id: osGadgets.id,
			name: osGadgets.name,
			description: osGadgets.description,
			workspaceId: osGadgets.workspaceId,
			updatedAt: osGadgets.updatedAt,
			workspaceName: sql<string>`${osWorkspaces.name}`.as("workspace_name"),
		})
		.from(osGadgets)
		.innerJoin(osWorkspaces, eq(osWorkspaces.id, osGadgets.workspaceId))
		.where(
			and(
				eq(osGadgets.organizationId, organizationId),
				eq(osWorkspaces.organizationId, organizationId),
				eq(osGadgets.status, "active"),
				isNotNull(osGadgets.currentRevisionId),
				eq(osWorkspaces.status, "active"),
				osWorkspaceVisibleToPredicate(viewer),
				// The editor of a file is found as the file itself.
				notExists(
					db
						.select({ id: osWorkspaceResources.id })
						.from(osWorkspaceResources)
						.where(
							and(
								eq(osWorkspaceResources.organizationId, organizationId),
								eq(osWorkspaceResources.workspaceId, osGadgets.workspaceId),
								eq(osWorkspaceResources.providerId, "tedix"),
								eq(osWorkspaceResources.resourceType, "output"),
								eq(osWorkspaceResources.status, "active"),
								sql`${jsonRead(sql`${osWorkspaceResources.metadata}::jsonb`, ["gadgetId"])} = ${osGadgets.id}`,
							),
						),
				),
				...terms.map((term) => containsText(text, term)),
			),
		)
		.orderBy(
			desc(
				terms.length
					? sql`case when ${name} = ${terms.join(" ")} then 2 when ${nameMatch} then 1 else 0 end`
					: osGadgets.updatedAt,
			),
			asc(osGadgets.name),
			asc(osGadgets.id),
		)
		.limit(options.limit);
}

export async function updateOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
	patch: UpdateOsGadgetPatch,
): Promise<OsGadgetRow | undefined> {
	const [row] = await db
		.update(osGadgets)
		.set({ ...patch, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
			),
		)
		.returning();
	await announceOsWorkspaceChange(db, row?.workspaceId, "files");
	return row;
}

export async function restoreOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<OsGadgetRow | undefined> {
	const [row] = await db
		.update(osGadgets)
		.set({ status: "active", updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
				eq(osGadgets.status, "archived"),
			),
		)
		.returning();
	await announceOsWorkspaceChange(db, row?.workspaceId, "files");
	return row ?? getOsGadget(db, params);
}

export async function deleteOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<boolean> {
	const result = await db
		.delete(osGadgets)
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
			),
		)
		.returning({ workspaceId: osGadgets.workspaceId });
	await announceOsWorkspaceChange(db, result[0]?.workspaceId, "files");
	return result.length > 0;
}
