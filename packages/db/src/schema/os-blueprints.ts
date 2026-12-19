import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { createdByKinds } from "./os-actor-kinds";

export const osBlueprints = sqliteTable(
	"os_blueprints",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["draft", "published", "archived"] })
			.notNull()
			.default("draft"),
		/**
		 * Catalog visibility: `org` keeps the blueprint private to its
		 * organization; `catalog` lists a published blueprint in the
		 * cross-organization gallery (name, description, gadget count, and the
		 * owning organization's display name are the only fields that cross the
		 * tenant boundary).
		 */
		visibility: text("visibility", { enum: ["org", "catalog"] })
			.notNull()
			.default("org"),
		archivedFrom: text("archived_from", { mode: "json" }).$type<{
			status: "draft" | "published";
			visibility: "org" | "catalog";
		}>(),
		/** Pointer to the serving `os_blueprint_revisions.id`; no FK (circular), queries maintain it. */
		currentRevisionId: text("current_revision_id"),
		/**
		 * JSON: the `OsBlueprintLineage` fork chain — nearest ancestor first —
		 * recorded by the platform when this blueprint was forked from another one
		 * (a gallery import or an export/import round trip). Null for hand-authored
		 * blueprints.
		 *
		 * Deliberately NOT part of `os_blueprint_revisions.definition`: a definition
		 * is caller-supplied on every `blueprints.revise`, so lineage living there
		 * would be forgeable. This column is only ever written by the fork paths.
		 */
		lineage: text("lineage"),
		/**
		 * When a platform admin added this catalog blueprint to the gallery's
		 * Featured set; null when it is not featured. Written only by the
		 * platform-admin curation verb, never by the owning organization.
		 */
		featuredAt: text("featured_at"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
	},
	(table) => [
		uniqueIndex("os_blueprints_org_name_unique").on(
			table.organizationId,
			table.name,
		),
	],
);

export const osBlueprintRevisions = sqliteTable(
	"os_blueprint_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		blueprintId: text("blueprint_id")
			.notNull()
			.references(() => osBlueprints.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull(),
		/** JSON string (`OsBlueprintDefinition`): declared gadgets plus the version-pinned `requirements` declaration. */
		definition: text("definition").notNull(),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		publishedAt: text("published_at"),
	},
	(table) => [
		uniqueIndex("os_blueprint_revisions_blueprint_revision_unique").on(
			table.blueprintId,
			table.revision,
		),
		index("os_blueprint_revisions_org_idx").on(table.organizationId),
	],
);

export type OsBlueprintRow = typeof osBlueprints.$inferSelect;
export type NewOsBlueprintRow = typeof osBlueprints.$inferInsert;
export type OsBlueprintRevisionRow = typeof osBlueprintRevisions.$inferSelect;
export type NewOsBlueprintRevisionRow =
	typeof osBlueprintRevisions.$inferInsert;
