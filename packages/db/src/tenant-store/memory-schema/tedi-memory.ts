// An organization owner's tedi memory documents. Columns and indexes match
// the shared table; the object's owner binding replaces its organization and
// tedi foreign keys.

import type { MemoryRevision } from "@tedix/agent-governance/types";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const tediMemoryDocuments = sqliteTable(
	"tedi_memory_documents",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind", { enum: ["core", "note"] }).notNull(),
		name: text("name").notNull(),
		version: integer("version").notNull(),
		sections: text("sections", { mode: "json" }).$type<
			Record<string, string>
		>(),
		description: text("description"),
		content: text("content"),
		removed: integer("removed", { mode: "boolean" }).notNull().default(false),
		charCount: integer("char_count").notNull(),
		authorType: text("author_type", {
			enum: ["tedi", "reflection", "user"],
		}).notNull(),
		authorId: text("author_id").notNull(),
		changeSummary: text("change_summary").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		// Last, where the shared table added it.
		revision: text("revision", { mode: "json" }).$type<MemoryRevision>(),
	},
	(table) => [
		uniqueIndex("uq_tedi_memory_documents_version").on(
			table.organizationId,
			table.tediId,
			table.kind,
			table.name,
			table.version,
		),
		index("idx_tedi_memory_documents_tedi").on(table.tediId),
	],
);

/**
 * Whether this object serves its organization's tedi memory. Absent or
 * `importing`: nothing is served while documents are copied in. `released`:
 * reads only, while documents are copied back to the shared store.
 */
export const tediMemoryOwnerState = sqliteTable(
	"tedi_memory_owner_state",
	{
		slot: integer("slot").primaryKey(),
		state: text("state", {
			enum: ["importing", "owner", "released"],
		}).notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		check("tedi_memory_owner_state_single_row", sql`${table.slot} = 1`),
		check(
			"tedi_memory_owner_state_value",
			sql`${table.state} IN ('importing','owner','released')`,
		),
	],
);
