import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { createdByKinds } from "./os-actor-kinds";
import { osWorkspaces } from "./os-workspaces";

/**
 * Agent-authored collaboration proposals are durable review records, not live
 * collaborative room state and not canonical artifact revisions. A proposal is pinned to one
 * immutable gadget/output revision. Streaming replaces only its preview body
 * and advances `sequence`; an explicit merge appends the next canonical
 * revision and records the resulting revision here in one D1 batch.
 */
export const osCollaborationProposals = sqliteTable(
	"os_collaboration_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => osWorkspaces.id, { onDelete: "cascade" }),
		documentType: text("document_type", {
			enum: ["gadget", "output"],
		}).notNull(),
		/** Gadget/output id. Plain text because the target table depends on document_type. */
		documentId: text("document_id").notNull(),
		baseRevisionId: text("base_revision_id").notNull(),
		baseRevision: integer("base_revision").notNull(),
		status: text("status", {
			enum: ["open", "accepted", "rejected", "merged"],
		})
			.notNull()
			.default("open"),
		sourceKind: text("source_kind", {
			enum: ["chat", "run", "agent_session", "user"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		/** Null on legacy caller-asserted rows; 1 on server-attested producers. */
		sourceAttestationVersion: integer("source_attestation_version"),
		/** Latest full JSON preview. Never read as canonical artifact content. */
		content: text("content").notNull(),
		/** What the change does, in its author's words. New content clears it. */
		summary: text("summary"),
		sequence: integer("sequence").notNull().default(0),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		decisionRationale: text("decision_rationale"),
		decisionEvidenceRefs: text("decision_evidence_refs")
			.notNull()
			.default("[]"),
		decidedByKind: text("decided_by_kind", { enum: createdByKinds }),
		decidedById: text("decided_by_id"),
		decidedAt: text("decided_at"),
		mergeRationale: text("merge_rationale"),
		mergeEvidenceRefs: text("merge_evidence_refs").notNull().default("[]"),
		mergedByKind: text("merged_by_kind", { enum: createdByKinds }),
		mergedById: text("merged_by_id"),
		mergedAt: text("merged_at"),
		resultRevisionId: text("result_revision_id"),
		resultRevision: integer("result_revision"),
	},
	(table) => [
		index("os_collaboration_proposals_document_idx").on(
			table.organizationId,
			table.workspaceId,
			table.documentType,
			table.documentId,
			table.updatedAt,
		),
		index("os_collaboration_proposals_source_idx").on(
			table.organizationId,
			table.sourceKind,
			table.sourceId,
		),
		// Every proposal on one file, whichever workspace it was made in: a
		// file can move to another workspace and keep its proposals.
		index("os_collaboration_proposals_org_document_idx").on(
			table.organizationId,
			table.documentType,
			table.documentId,
		),
	],
);

export type OsCollaborationProposalRow =
	typeof osCollaborationProposals.$inferSelect;
export type NewOsCollaborationProposalRow =
	typeof osCollaborationProposals.$inferInsert;
