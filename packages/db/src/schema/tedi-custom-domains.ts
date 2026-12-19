import { sql } from "drizzle-orm";
import { index, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { tedis } from "./tedis";

export const CUSTOM_DOMAIN_STATUS_VALUES = [
	"pending",
	"active",
	"error",
] as const;
export type CustomDomainStatus = (typeof CUSTOM_DOMAIN_STATUS_VALUES)[number];

export const tediCustomDomains = sqliteTable(
	"tedi_custom_domains",
	{
		id: text("id").primaryKey(),

		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),

		hostname: text("hostname").notNull(), // e.g. "ai.acme.com"
		status: text("status", {
			enum: [...CUSTOM_DOMAIN_STATUS_VALUES],
		}).default("pending"),
		sslStatus: text("ssl_status", {
			enum: [...CUSTOM_DOMAIN_STATUS_VALUES],
		}).default("pending"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_custom_domain_hostname").on(table.hostname),
		index("idx_custom_domains_tedi").on(table.tediId),
	],
);

export type TediCustomDomain = typeof tediCustomDomains.$inferSelect;
export type NewTediCustomDomain = typeof tediCustomDomains.$inferInsert;
