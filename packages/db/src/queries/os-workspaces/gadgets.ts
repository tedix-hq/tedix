import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { changedRows, containsText } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type NewOsGadgetRow,
	type OsGadgetRow,
	osGadgets as d1OsGadgets,
} from "../../schema/os-gadgets";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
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
	const osGadgets = coreTable(db, d1OsGadgets);
	const [row] = await db.insert(osGadgets).values(gadget).returning();
	if (!row) {
		throw new Error("OS gadget insert returned no row");
	}
	return row;
}

export async function getOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<OsGadgetRow | undefined> {
	const osGadgets = coreTable(db, d1OsGadgets);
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

export async function listOsGadgets(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsGadgetsOptions = {},
): Promise<OsGadgetRow[]> {
	const osGadgets = coreTable(db, d1OsGadgets);
	const conditions = [eq(osGadgets.organizationId, organizationId)];
	if (options.workspaceId) {
		conditions.push(eq(osGadgets.workspaceId, options.workspaceId));
	}
	if (options.status) {
		conditions.push(eq(osGadgets.status, options.status));
	}
	return db
		.select()
		.from(osGadgets)
		.where(and(...conditions))
		.orderBy(asc(osGadgets.name), asc(osGadgets.id))
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500))
		.offset(options.offset ?? 0);
}

export function searchOsWorkspaceApps(
	db: DbQueryClient,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	options: { query: string; limit: number },
) {
	const gadgets = coreTable(db, d1OsGadgets);
	const workspaces = coreTable(db, d1OsWorkspaces);
	const name = sql`lower(${gadgets.name})`;
	const text = sql`lower(${gadgets.name} || ' workspace app ' || ${workspaces.name} || ' ' || coalesce(${gadgets.description}, ''))`;
	const terms = options.query.toLowerCase().split(/\s+/).filter(Boolean);
	const nameMatch = and(...terms.map((term) => containsText(db, name, term)));
	return db
		.select({
			id: gadgets.id,
			name: gadgets.name,
			description: gadgets.description,
			workspaceId: gadgets.workspaceId,
			workspaceName: sql<string>`${workspaces.name}`.as("workspace_name"),
		})
		.from(gadgets)
		.innerJoin(workspaces, eq(workspaces.id, gadgets.workspaceId))
		.where(
			and(
				eq(gadgets.organizationId, organizationId),
				eq(workspaces.organizationId, organizationId),
				eq(gadgets.status, "active"),
				isNotNull(gadgets.currentRevisionId),
				eq(workspaces.status, "active"),
				osWorkspaceVisibleToPredicate(viewer, db),
				...terms.map((term) => containsText(db, text, term)),
			),
		)
		.orderBy(
			desc(
				sql`case when ${name} = ${terms.join(" ")} then 2 when ${nameMatch} then 1 else 0 end`,
			),
			asc(gadgets.name),
			asc(gadgets.id),
		)
		.limit(options.limit);
}

export async function updateOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
	patch: UpdateOsGadgetPatch,
): Promise<OsGadgetRow | undefined> {
	const osGadgets = coreTable(db, d1OsGadgets);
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
	return row;
}

export async function restoreOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<OsGadgetRow | undefined> {
	const osGadgets = coreTable(db, d1OsGadgets);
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
	return row ?? getOsGadget(db, params);
}

export async function deleteOsGadget(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
): Promise<boolean> {
	const osGadgets = coreTable(db, d1OsGadgets);
	const result = await db
		.delete(osGadgets)
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
			),
		)
		.returning({ id: osGadgets.id });
	return changedRows(result) > 0;
}
