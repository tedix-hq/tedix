import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export type CuriositySource =
	| "gap_detection"
	| "adjacent_domain"
	| "cross_tedi"
	| "human_request"
	| "self_test"
	| "reflection";

export const CURIOSITY_SOURCES = [
	"gap_detection",
	"adjacent_domain",
	"cross_tedi",
	"human_request",
	"self_test",
	"reflection",
] as const;

export type CuriosityStatus = "queued" | "exploring" | "completed" | "deferred";

export const CURIOSITY_STATUSES = [
	"queued",
	"exploring",
	"completed",
	"deferred",
] as const;

export const tediCuriosityQueue = sqliteTable(
	"tedi_curiosity_queue",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),

		// What to explore
		topic: text("topic").notNull(),
		domain: text("domain").notNull(),
		reason: text("reason").notNull(),

		// Priority (0-1)
		priority: real("priority").notNull().default(0.5),
		source: text("source", {
			enum: [
				"gap_detection",
				"adjacent_domain",
				"cross_tedi",
				"human_request",
				"self_test",
				"reflection",
			],
		}).notNull(),

		// Lifecycle
		status: text("status", {
			enum: ["queued", "exploring", "completed", "deferred"],
		})
			.notNull()
			.default("queued"),

		// Results
		factsLearned: integer("facts_learned").notNull().default(0),
		gapsFound: integer("gaps_found").notNull().default(0),
		completedAt: text("completed_at"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_curiosity_queue_tedi").on(table.tediId),
		index("idx_curiosity_queue_org").on(table.organizationId),
		index("idx_curiosity_queue_status").on(table.status),
		index("idx_curiosity_queue_priority").on(table.priority),
	],
);

export type TediCuriosityItem = typeof tediCuriosityQueue.$inferSelect;
export type NewTediCuriosityItem = typeof tediCuriosityQueue.$inferInsert;
