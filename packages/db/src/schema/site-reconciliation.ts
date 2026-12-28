import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const siteReconciliationRuns = sqliteTable(
	"site_reconciliation_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		source: text("source", { enum: ["manual", "scheduled"] }).notNull(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at").notNull(),
		sitesChecked: integer("sites_checked").notNull(),
		issueCount: integer("issue_count").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_site_reconciliation_runs_org_completed").on(
			table.organizationId,
			table.completedAt,
		),
		index("idx_site_reconciliation_runs_completed").on(table.completedAt),
	],
);

export type SiteReconciliationRun = typeof siteReconciliationRuns.$inferSelect;
