import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { appCatalog } from "./catalog";

// ============================================
// MCP Resources Table (Discovered Resources)
// ============================================

export const appCatalogMcpResources = sqliteTable(
	"app_catalog_mcp_resources",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		uri: text("uri").notNull(),
		name: text("name"),
		title: text("title"), // Human-readable name (MCP 2025-11-25)
		description: text("description"),
		mimeType: text("mime_type"),

		// Icons (MCP 2025-11-25)
		icons: text("icons", { mode: "json" }).$type<Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}> | null>(),

		annotations: text("annotations", { mode: "json" }).$type<{
			audience?: string[];
			priority?: number;
			lastModified?: string;
		}>(),

		// MCP _meta (vendor extensions: audience/priority/provenance, etc.)
		meta: text("meta", { mode: "json" }).$type<Record<
			string,
			JsonValue
		> | null>(),

		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(table) => [
		uniqueIndex("mcp_resources_app_uri_unique").on(
			table.catalogAppId,
			table.uri,
		),
	],
);

// ============================================
// MCP Resource Templates Table
// ============================================

export const appCatalogMcpResourceTemplates = sqliteTable(
	"app_catalog_mcp_resource_templates",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		name: text("name").notNull(),
		title: text("title"), // Human-readable name (MCP 2025-11-25)
		uriTemplate: text("uri_template").notNull(),
		description: text("description"),
		mimeType: text("mime_type"),

		// Icons (MCP 2025-11-25)
		icons: text("icons", { mode: "json" }).$type<Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}> | null>(),

		annotations: text("annotations", { mode: "json" }).$type<{
			audience?: string[];
			priority?: number;
			lastModified?: string;
		}>(),

		// MCP _meta (vendor extensions: audience/priority/provenance, etc.)
		meta: text("meta", { mode: "json" }).$type<Record<
			string,
			JsonValue
		> | null>(),

		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(table) => [
		uniqueIndex("mcp_resource_tpl_app_name_unique").on(
			table.catalogAppId,
			table.name,
		),
	],
);

// ============================================
// MCP Prompts Table (Discovered Prompts)
// ============================================

export const appCatalogMcpPrompts = sqliteTable(
	"app_catalog_mcp_prompts",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		promptName: text("prompt_name").notNull(),
		title: text("title"),
		description: text("description"),

		arguments: text("arguments", { mode: "json" }).$type<
			Array<{ name: string; description?: string; required?: boolean }>
		>(),
		icons: text("icons", { mode: "json" }).$type<Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}> | null>(),
		annotations: text("annotations", { mode: "json" }).$type<{
			audience?: string[];
			priority?: number;
			lastModified?: string;
		} | null>(),
		meta: text("meta", { mode: "json" }).$type<Record<
			string,
			JsonValue
		> | null>(),

		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(table) => [
		uniqueIndex("mcp_prompts_app_name_unique").on(
			table.catalogAppId,
			table.promptName,
		),
	],
);

export type CatalogMcpSkillResource = {
	uri: string;
	digest: string;
	size: number;
};

export type CatalogMcpSkillResources = CatalogMcpSkillResource[] | "dynamic";

/** SEP-2640 skill manifests observed for a catalog MCP endpoint. */
export const appCatalogMcpSkills = sqliteTable(
	"app_catalog_mcp_skills",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),
		skillUri: text("skill_uri").notNull(),
		frontmatter: text("frontmatter", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull(),
		resources: text("resources", {
			mode: "json",
		})
			.$type<CatalogMcpSkillResources>()
			.notNull(),
		detectedAt: text("detected_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(table) => [
		uniqueIndex("mcp_skills_app_uri_unique").on(
			table.catalogAppId,
			table.skillUri,
		),
		index("mcp_skills_app_last_seen_idx").on(
			table.catalogAppId,
			table.lastSeenAt,
		),
	],
);

export type CatalogMcpResource = typeof appCatalogMcpResources.$inferSelect;
export type NewCatalogMcpResource = typeof appCatalogMcpResources.$inferInsert;

export type CatalogMcpResourceTemplate =
	typeof appCatalogMcpResourceTemplates.$inferSelect;
export type NewCatalogMcpResourceTemplate =
	typeof appCatalogMcpResourceTemplates.$inferInsert;

export type CatalogMcpPrompt = typeof appCatalogMcpPrompts.$inferSelect;
export type NewCatalogMcpPrompt = typeof appCatalogMcpPrompts.$inferInsert;

export type CatalogMcpSkill = typeof appCatalogMcpSkills.$inferSelect;
export type NewCatalogMcpSkill = typeof appCatalogMcpSkills.$inferInsert;
