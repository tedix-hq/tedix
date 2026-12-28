import { sql } from "drizzle-orm";
import {
	index,
	real,
	sqliteTable,
	text,
	unique,
} from "drizzle-orm/sqlite-core";
import { memoryFacts } from "./memory-facts";

/**
 * Relation types:
 * - caused_by: fact A was caused by fact B
 * - contradicts: fact A contradicts fact B (newer should supersede)
 * - supersedes: fact A replaces fact B (version evolution)
 * - applies_to: fact A is relevant when fact B's context is active
 * - learned_from: fact A was derived from fact B (pattern from bug)
 * - requires: fact A depends on fact B being true
 * - related_to: general relationship without specific direction
 */
export type RelationType =
	| "caused_by"
	| "contradicts"
	| "supersedes"
	| "applies_to"
	| "learned_from"
	| "requires"
	| "related_to"
	| "promoted_from";

export const RELATION_TYPES = [
	"caused_by",
	"contradicts",
	"supersedes",
	"applies_to",
	"learned_from",
	"requires",
	"related_to",
	"promoted_from",
] as const;

export const memoryEdges = sqliteTable(
	"memory_edges",
	{
		id: text("id").primaryKey(),

		sourceFactId: text("source_fact_id")
			.notNull()
			.references(() => memoryFacts.id, { onDelete: "cascade" }),

		targetFactId: text("target_fact_id")
			.notNull()
			.references(() => memoryFacts.id, { onDelete: "cascade" }),

		relationType: text("relation_type", {
			enum: [
				"caused_by",
				"contradicts",
				"supersedes",
				"applies_to",
				"learned_from",
				"requires",
				"related_to",
				"promoted_from",
			],
		}).notNull(),

		// Edge strength (0.0 to 1.0) — how strong the relationship is
		// Can be updated by reflection workflow
		strength: real("strength").notNull().default(0.5),

		// Optional context for why this relationship exists
		context: text("context"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_edge").on(
			table.sourceFactId,
			table.targetFactId,
			table.relationType,
		),
		index("idx_memory_edges_target").on(table.targetFactId),
		index("idx_memory_edges_type").on(table.relationType),
	],
);

export type MemoryEdge = typeof memoryEdges.$inferSelect;
export type NewMemoryEdge = typeof memoryEdges.$inferInsert;
