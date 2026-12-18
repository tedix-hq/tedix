import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

/**
 * Organization approval rules for runtime actions and Work admission.
 * Standing approvals are runtime-only; an enabled one for Home writes names
 * an exact tool and verb. Named requirements
 * add approval gates; they never replace either subject's minimum gates.
 * Every mutation advances the organization revision in the same batch.
 */

const createdByKinds = ["user", "tedi", "external_agent", "service"] as const;

export const OS_APPROVAL_RULE_DECISION_VALUES = [
	"approve",
	"require_approval",
] as const;
export type OsApprovalRuleDecision =
	(typeof OS_APPROVAL_RULE_DECISION_VALUES)[number];

export const osApprovalRules = sqliteTable(
	"os_approval_rules",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** Matches `tedi_approval_requests.action_type` exactly. */
		actionKind: text("action_kind").notNull(),
		subject: text("subject", { enum: ["runtime", "work", "both"] })
			.notNull()
			.default("runtime"),
		riskLevel: text("risk_level", {
			enum: ["low", "medium", "high", "critical"],
		}),
		authorityKey: text("authority_key"),
		approverType: text("approver_type", { enum: ["user", "tedi"] }),
		approverId: text("approver_id"),
		toolSlug: text("tool_slug"),
		verb: text("verb"),
		decision: text("decision", { enum: OS_APPROVAL_RULE_DECISION_VALUES })
			.notNull()
			.default("approve"),
		/** Disabled rules stay listable for audit; the sweep ignores them. */
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		/** When the rule was last disabled (ISO 8601); null while enabled. */
		disabledAt: text("disabled_at"),
		/**
		 * ISO 8601 instant after which a standing approval stops approving;
		 * null never expires. Only `approve` rules carry one.
		 */
		expiresAt: text("expires_at"),
		/** When this rule last auto-approved a request (ISO 8601). */
		lastUsedAt: text("last_used_at"),
	},
	(table) => [
		index("os_approval_rules_org_kind_idx").on(
			table.organizationId,
			table.actionKind,
		),
	],
);

export type OsApprovalRuleRow = typeof osApprovalRules.$inferSelect;
export type NewOsApprovalRuleRow = typeof osApprovalRules.$inferInsert;

export const osApprovalPolicyRevisions = sqliteTable(
	"os_approval_policy_revisions",
	{
		organizationId: text("organization_id")
			.primaryKey()
			.references(() => organizations.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull().default(0),
	},
);

/** Runtime votes are separate from Work admission decisions. */
export const runtimeApprovalPolicyDecisions = sqliteTable(
	"runtime_approval_policy_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		approvalId: text("approval_id").notNull(),
		policyRevision: integer("policy_revision").notNull(),
		ruleId: text("rule_id").notNull(),
		deciderType: text("decider_type", { enum: ["user", "tedi"] }).notNull(),
		deciderId: text("decider_id").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(table) => [
		index("runtime_approval_policy_decisions_subject_idx").on(
			table.organizationId,
			table.approvalId,
			table.policyRevision,
		),
	],
);
