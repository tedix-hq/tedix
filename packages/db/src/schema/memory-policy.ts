import type { MemoryPolicyOverrides } from "@tedix/api-contract/schemas/memory-policy";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const MEMORY_POLICY_SCOPE_KINDS = [
	"organization",
	"workspace",
	"tedi",
] as const;

/**
 * Workspace memory policy, one appended row per change of a layer's
 * overrides. The highest revision of an (organization, scope) pair is its
 * current setting; earlier rows are its history and rollback targets.
 * Consumer: packages/db/src/queries/memory-policy.ts.
 */
export const memoryPolicyRevisions = sqliteTable(
	"memory_policy_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		scopeKind: text("scope_kind", {
			enum: MEMORY_POLICY_SCOPE_KINDS,
		}).notNull(),
		/** The organization, workspace or tedi id. */
		scopeId: text("scope_id").notNull(),
		revision: integer("revision").notNull(),
		overrides: text("overrides", { mode: "json" })
			.$type<MemoryPolicyOverrides>()
			.notNull(),
		changeSummary: text("change_summary"),
		/** The earlier revision whose overrides this one restored. */
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("memory_policy_revisions_scope_revision_unique").on(
			table.organizationId,
			table.scopeKind,
			table.scopeId,
			table.revision,
		),
		index("memory_policy_revisions_org_idx").on(table.organizationId),
	],
);

export type MemoryPolicyRevisionRow = typeof memoryPolicyRevisions.$inferSelect;
