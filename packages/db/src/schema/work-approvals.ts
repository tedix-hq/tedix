import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { workItems } from "./work-items";

export const WORK_APPROVAL_PROPOSAL_STATUS_VALUES = [
	"pending",
	"approved",
	"rejected",
	"cancelled",
	"expired",
] as const;
export type WorkApprovalProposalStatus =
	(typeof WORK_APPROVAL_PROPOSAL_STATUS_VALUES)[number];

export const workApprovalProposals = sqliteTable(
	"work_approval_proposals",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: integer("work_item_version").notNull(),
		authorityKey: text("authority_key").notNull(),
		action: text("action").notNull(),
		proposal: text("proposal", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull(),
		requesterType: text("requester_type", {
			enum: ["user", "tedi", "external_agent", "system"] as const,
		}).notNull(),
		requesterId: text("requester_id").notNull(),
		requesterSessionId: text("requester_session_id"),
		requesterExternalSessionKey: text("requester_external_session_key"),
		approverType: text("approver_type", {
			enum: ["user", "tedi"] as const,
		}).notNull(),
		approverId: text("approver_id").notNull(),
		status: text("status", { enum: WORK_APPROVAL_PROPOSAL_STATUS_VALUES })
			.notNull()
			.default("pending"),
		rationale: text("rationale").notNull(),
		expiresAt: text("expires_at").notNull(),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		foreignKey({
			name: "fk_work_approval_proposal_item",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		uniqueIndex("uniq_work_approval_pending_scope")
			.on(
				table.orgId,
				table.workItemId,
				table.workItemVersion,
				table.authorityKey,
				table.action,
				table.approverType,
				table.approverId,
			)
			.where(sql`${table.status} = 'pending'`),
		index("idx_work_approval_resolved").on(table.resolvedAt),
		index("idx_work_approval_approver_status").on(
			table.orgId,
			table.approverType,
			table.approverId,
			table.status,
		),
		// Per-item inbox reads (turn memory, task state) ran 225k times a day
		// over the tenant prefix of idx_work_approval_approver_status.
		index("idx_work_approval_item_created").on(
			table.orgId,
			table.workItemId,
			table.createdAt,
		),
	],
);

export const workApprovalDecisions = sqliteTable(
	"work_approval_decisions",
	{
		id: text("id").primaryKey(),
		proposalId: text("proposal_id")
			.notNull()
			.references(() => workApprovalProposals.id, { onDelete: "restrict" }),
		resolvedProposalVersion: integer("resolved_proposal_version").notNull(),
		decision: text("decision", {
			enum: ["approved", "rejected"] as const,
		}).notNull(),
		deciderType: text("decider_type", {
			enum: ["user", "tedi"] as const,
		}).notNull(),
		deciderId: text("decider_id").notNull(),
		rationale: text("rationale").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(table) => [
		uniqueIndex("uniq_work_approval_decision_proposal").on(table.proposalId),
		index("idx_work_approval_decisions_time").on(table.decidedAt),
	],
);

export type WorkApprovalProposal = typeof workApprovalProposals.$inferSelect;
export type WorkApprovalDecision = typeof workApprovalDecisions.$inferSelect;
