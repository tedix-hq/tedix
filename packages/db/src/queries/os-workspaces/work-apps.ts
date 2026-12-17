import { and, asc, eq, sql } from "drizzle-orm";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import { coreTable } from "../../core-store/client";
import {
	containsText,
	coreStore,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
	osWorkspaces as d1OsWorkspaces,
} from "../../schema/os-workspaces";
import { prefixedColumns } from "../../utils/select";
import {
	osWorkspaceVisibleToPredicate,
	type OsWorkspaceViewer,
} from "./workspaces";

/**
 * Installed Work apps and their current manifests, authorized before
 * pagination. `sidebar` keeps only the apps placed on that sidebar page, so
 * finding one never depends on how many other Work apps exist.
 */
export async function listOsWorkApps(
	db: DbQueryClient,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	limit: number,
	filter: {
		workspaceId?: string;
		sidebar?: string;
		entry?: string;
		projectDashboards?: boolean;
		organizationOnly?: boolean;
	} = {},
) {
	const { workspaceId, sidebar, entry } = filter;
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const sidebarPage =
		coreStore(db) === "postgres"
			? sql`(${osGadgetRevisions.manifest}::jsonb #>> '{navigation,sidebar}')`
			: jsonRead(db, osGadgetRevisions.manifest, ["navigation", "sidebar"]);
	const manifest =
		coreStore(db) === "postgres"
			? sql`(${osGadgetRevisions.manifest}::jsonb)`
			: osGadgetRevisions.manifest;
	const projectDashboard = filter.projectDashboards
		? and(
				eq(jsonRead(db, manifest, ["entry"]), APP_RUNTIME_ENTRY),
				eq(
					jsonRead(db, manifest, ["config", "settings", "workView"]),
					"dashboard",
				),
				eq(
					jsonRead(db, manifest, ["config", "settings", "scope", "kind"]),
					"project",
				),
			)
		: undefined;
	// CROSS JOIN keeps the ordered gadget seek ahead of workspace and revision lookups.
	return db
		.select({
			gadget: prefixedColumns(osGadgets, "gadget"),
			revision: prefixedColumns(osGadgetRevisions, "revision"),
		})
		.from(osGadgets)
		.crossJoin(osWorkspaces)
		.crossJoin(osGadgetRevisions)
		.where(
			and(
				eq(osWorkspaces.id, osGadgets.workspaceId),
				eq(osWorkspaces.organizationId, organizationId),
				eq(osGadgetRevisions.id, osGadgets.currentRevisionId),
				sql`${sqliteIndexHint(db, osGadgetRevisions.organizationId)} = ${organizationId}`,
				sql`${sqliteIndexHint(db, osGadgetRevisions.gadgetId)} = ${osGadgets.id}`,
				eq(osGadgets.organizationId, organizationId),
				eq(osGadgets.status, "active"),
				workspaceId ? eq(osGadgets.workspaceId, workspaceId) : undefined,
				eq(osWorkspaces.status, "active"),
				filter.organizationOnly
					? eq(osWorkspaces.visibility, "org")
					: undefined,
				osWorkspaceVisibleToPredicate(viewer, db),
				projectDashboard,
				entry ? eq(jsonRead(db, manifest, ["entry"]), entry) : undefined,
				!filter.projectDashboards && (sidebar || !entry)
					? eq(osGadgets.hasWorkNavigation, true)
					: undefined,
				sidebar ? sql`${sidebarPage} = ${sidebar}` : undefined,
			),
		)
		.orderBy(asc(osGadgets.createdAt), asc(osGadgets.id))
		.limit(Math.min(Math.max(limit, 1), 201));
}

/**
 * Active Card review and Decision Deck apps with their current manifests,
 * the apps whose config names factory card sources. With `organizationId`
 * the read is tenant-scoped; without it (the weekly weight job only) it
 * spans organizations, oldest first, and `weightUpdateOnly` keeps apps
 * whose manifest mentions a weight update.
 */
export async function listCardSourceApps(
	db: DbQueryClient,
	params: {
		organizationId?: string;
		weightUpdateOnly?: boolean;
		limit: number;
	},
) {
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	// Postgres paths are literals so the predicate matches the partial index
	// os_gadget_revisions_card_source_org_idx under any plan mode.
	const postgres = coreStore(db) === "postgres";
	const entry = postgres
		? sql`(${osGadgetRevisions.manifest}::jsonb #>> '{entry}')`
		: jsonRead(db, osGadgetRevisions.manifest, ["entry"]);
	const workView = postgres
		? sql`(${osGadgetRevisions.manifest}::jsonb #>> '{config,settings,workView}')`
		: jsonRead(db, osGadgetRevisions.manifest, [
				"config",
				"settings",
				"workView",
			]);
	return db
		.select({
			gadget: prefixedColumns(osGadgets, "gadget"),
			revision: prefixedColumns(osGadgetRevisions, "revision"),
		})
		.from(osGadgets)
		.innerJoin(
			osGadgetRevisions,
			and(
				eq(osGadgetRevisions.id, osGadgets.currentRevisionId),
				eq(osGadgetRevisions.organizationId, osGadgets.organizationId),
				eq(osGadgetRevisions.gadgetId, osGadgets.id),
			),
		)
		.where(
			and(
				params.organizationId
					? eq(osGadgets.organizationId, params.organizationId)
					: undefined,
				eq(osGadgets.status, "active"),
				sql`(${entry} IN ('tedix:app/card-review', 'tedix:app/decision-deck') OR (${entry} = 'tedix:runtime/v1' AND ${workView} = 'deck'))`,
				params.weightUpdateOnly
					? containsText(db, osGadgetRevisions.manifest, '"weightUpdate"')
					: undefined,
			),
		)
		.orderBy(asc(osGadgets.createdAt), asc(osGadgets.id))
		.limit(Math.min(Math.max(params.limit, 1), 500));
}
