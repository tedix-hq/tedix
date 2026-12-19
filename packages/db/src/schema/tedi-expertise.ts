import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
	unique,
} from "drizzle-orm/sqlite-core";
import { memoryDomains } from "./memory-facts";
import { tedis } from "./tedis";

export type ExpertiseLevel = "novice" | "familiar" | "proficient" | "expert";

export const EXPERTISE_LEVELS = [
	"novice",
	"familiar",
	"proficient",
	"expert",
] as const;

export const tediExpertise = sqliteTable(
	"tedi_expertise",
	{
		id: text("id").primaryKey(),

		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),

		domainId: text("domain_id")
			.notNull()
			.references(() => memoryDomains.id),

		factCount: integer("fact_count").notNull().default(0),
		avgConfidence: real("avg_confidence").notNull().default(0),
		expertiseLevel: text("expertise_level", {
			enum: ["novice", "familiar", "proficient", "expert"],
		})
			.notNull()
			.default("novice"),

		lastActivityAt: text("last_activity_at"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_tedi_domain").on(table.tediId, table.domainId),
		index("idx_tedi_expertise_domain").on(table.domainId),
	],
);

export type TediExpertise = typeof tediExpertise.$inferSelect;
export type NewTediExpertise = typeof tediExpertise.$inferInsert;
