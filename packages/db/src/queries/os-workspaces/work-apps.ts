import { and, asc, eq, or, sql } from "drizzle-orm";
import { ACTIVITY_FEED_ENTRY } from "@tedix/api-contract/schemas/os-activity-feed";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import { DECISION_DECK_ENTRY } from "@tedix/api-contract/schemas/os-decision-deck";
import { containsText, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { prefixedColumns } from "../../utils/select";
import {
	osWorkspaceVisibleToPredicate,
	type OsWorkspaceViewer,
} from "./workspaces";
import { osGadgetRevisions, osGadgets } from "../../schema-pg/tables/os-apps";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";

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
	const sidebarPage = sql`(${osGadgetRevisions.manifest}::jsonb #>> '{navigation,sidebar}')`;
	const manifest = sql`(${osGadgetRevisions.manifest}::jsonb)`;
	const manifestEntry = jsonRead(manifest, ["entry"]);
	const workRole =
		entry === ACTIVITY_FEED_ENTRY
			? "feed"
			: entry === DECISION_DECK_ENTRY
				? "deck"
				: undefined;
	const workView = jsonRead(manifest, ["config", "settings", "workView"]);
	const runtimeWorkEntry = workRole
		? and(
				eq(manifestEntry, APP_RUNTIME_ENTRY),
				eq(jsonRead(manifest, ["navigation", "work"]), workRole),
				eq(workView, workRole),
			)
		: undefined;
	const projectDashboard = filter.projectDashboards
		? and(
				eq(manifestEntry, APP_RUNTIME_ENTRY),
				eq(workView, "dashboard"),
				eq(
					jsonRead(manifest, ["config", "settings", "scope", "kind"]),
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
				sql`${osGadgetRevisions.organizationId} = ${organizationId}`,
				sql`${osGadgetRevisions.gadgetId} = ${osGadgets.id}`,
				eq(osGadgets.organizationId, organizationId),
				eq(osGadgets.status, "active"),
				workspaceId ? eq(osGadgets.workspaceId, workspaceId) : undefined,
				eq(osWorkspaces.status, "active"),
				filter.organizationOnly
					? eq(osWorkspaces.visibility, "org")
					: undefined,
				osWorkspaceVisibleToPredicate(viewer),
				projectDashboard,
				entry ? or(eq(manifestEntry, entry), runtimeWorkEntry) : undefined,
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
	// Postgres paths are literals so the predicate matches the partial index
	// os_gadget_revisions_card_source_org_idx under any plan mode.
	const entry = sql`(${osGadgetRevisions.manifest}::jsonb #>> '{entry}')`;
	const workView = sql`(${osGadgetRevisions.manifest}::jsonb #>> '{config,settings,workView}')`;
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
					? containsText(osGadgetRevisions.manifest, '"weightUpdate"')
					: undefined,
			),
		)
		.orderBy(asc(osGadgets.createdAt), asc(osGadgets.id))
		.limit(Math.min(Math.max(params.limit, 1), 500));
}
