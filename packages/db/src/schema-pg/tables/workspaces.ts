/** Workspaces, their resources, sharing, review and activity. */
import { createdByKinds } from "../../schema/os-actor-kinds";
import type { osCollaborationProposals as d1OsCollaborationProposals } from "../../schema/os-collaboration-proposals";
import type {
	osWorkspaceAccessEdges as d1OsWorkspaceAccessEdges,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
	osWorkspaceEvents as d1OsWorkspaceEvents,
	osWorkspaceShareLinks as d1OsWorkspaceShareLinks,
} from "../../schema/os-collaborators";
import type {
	osReviewFeedback as d1OsReviewFeedback,
	osShareLinkInvitees as d1OsShareLinkInvitees,
	osShareLinks as d1OsShareLinks,
} from "../../schema/os-shares";
import type { osWorkspaceSkillDraftProposals as d1OsWorkspaceSkillDraftProposals } from "../../schema/os-workspace-skill-drafts";
import type {
	osWorkspaceResources as d1OsWorkspaceResources,
	osWorkspaces as d1OsWorkspaces,
} from "../../schema/os-workspaces";
import type {
	CustomerMatchDecision,
	CustomerRecordKind,
} from "@tedix/api-contract/schemas/customer-page";
import { organizations } from "./access";
import { projects } from "./work";
import type {
	WorkspaceChangeActor,
	WorkspaceChangeKind,
	WorkspaceChangeSummary,
} from "@tedix/api-contract/schemas/workspace-feed";
import type { OsOutputCommentAnchor } from "@tedix/api-contract/schemas/os-output-comments";
import type { WorkItemCommentAuthorType } from "../../schema/work-item-enums";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	foreignKey,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const osCollaborationProposals = pgTable(
	"os_collaboration_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		documentType: text("document_type")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["documentType"]
				>
			>()
			.notNull(),
		documentId: text("document_id").notNull(),
		baseRevisionId: text("base_revision_id").notNull(),
		baseRevision: bigint("base_revision", { mode: "number" }).notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsCollaborationProposals.$inferSelect)["status"]>
			>()
			.notNull()
			.default("open"),
		sourceKind: text("source_kind")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["sourceKind"]
				>
			>()
			.notNull(),
		sourceId: text("source_id").notNull(),
		sourceAttestationVersion: bigint("source_attestation_version", {
			mode: "number",
		}),
		content: text("content").notNull(),
		summary: text("summary"),
		sequence: bigint("sequence", { mode: "number" }).notNull().default(0),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		decisionRationale: text("decision_rationale"),
		decisionEvidenceRefs: text("decision_evidence_refs")
			.notNull()
			.default("[]"),
		decidedByKind:
			text("decided_by_kind").$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["decidedByKind"]
				>
			>(),
		decidedById: text("decided_by_id"),
		decidedAt: text("decided_at"),
		mergeRationale: text("merge_rationale"),
		mergeEvidenceRefs: text("merge_evidence_refs").notNull().default("[]"),
		mergedByKind:
			text("merged_by_kind").$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["mergedByKind"]
				>
			>(),
		mergedById: text("merged_by_id"),
		mergedAt: text("merged_at"),
		resultRevisionId: text("result_revision_id"),
		resultRevision: bigint("result_revision", { mode: "number" }),
	},
	(t) => [
		index("os_collaboration_proposals_document_idx").on(
			t.organizationId,
			t.workspaceId,
			t.documentType,
			t.documentId,
			t.updatedAt,
		),
		index("os_collaboration_proposals_source_idx").on(
			t.organizationId,
			t.sourceKind,
			t.sourceId,
		),
		index("os_collaboration_proposals_org_document_idx").on(
			t.organizationId,
			t.documentType,
			t.documentId,
		),
		foreignKey({
			name: "os_collaboration_proposals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_collaboration_proposals_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osReviewBatches = pgTable(
	"os_review_batches",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		sourceOutputId: text("source_output_id").notNull(),
		sourceRevisionId: text("source_revision_id").notNull(),
		title: text("title").notNull(),
		cards: text("cards").notNull(),
		accessEnvelope: text("access_envelope").notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("os_review_batches_share_created_idx").on(t.shareLinkId, t.createdAt),
		index("os_review_batches_org_idx").on(t.organizationId),
		index("os_review_batches_org_source_revision_idx").on(
			t.organizationId,
			t.sourceRevisionId,
		),
		foreignKey({
			name: "os_review_batches_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_review_batches_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osReviewFeedback = pgTable(
	"os_review_feedback",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		batchId: text("batch_id").notNull(),
		cardId: text("card_id").notNull(),
		reviewerId: text("reviewer_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		decision: text("decision")
			.$type<
				NonNullable<(typeof d1OsReviewFeedback.$inferSelect)["decision"]>
			>()
			.notNull(),
		editedReply: text("edited_reply").notNull(),
		reason: text("reason").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("os_review_feedback_recipient_unique").on(
			t.batchId,
			t.cardId,
			t.reviewerId,
		),
		foreignKey({
			name: "os_review_feedback_batch_id_os_review_batches_id_fk",
			columns: [t.batchId],
			foreignColumns: [osReviewBatches.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareEmailCodes = pgTable(
	"os_share_email_codes",
	{
		id: text("id").primaryKey(),
		shareLinkId: text("share_link_id").notNull(),
		email: text("email").notNull(),
		codeHash: text("code_hash").notNull(),
		ipHash: text("ip_hash").notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("os_share_email_codes_link_email_created_idx").on(
			t.shareLinkId,
			t.email,
			t.createdAt,
		),
		index("os_share_email_codes_ip_created_idx").on(t.ipHash, t.createdAt),
		foreignKey({
			name: "os_share_email_codes_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/** Password tries on a public link that have not succeeded, for the limit. */
export const osSharePasswordAttempts = pgTable(
	"os_share_password_attempts",
	{
		id: text("id").primaryKey(),
		shareLinkId: text("share_link_id").notNull(),
		ipHash: text("ip_hash").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("os_share_password_attempts_link_created_idx").on(
			t.shareLinkId,
			t.createdAt,
		),
		foreignKey({
			name: "os_share_password_attempts_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareLinkInvitees = pgTable(
	"os_share_link_invitees",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		email: text("email"),
		userId: text("user_id"),
		name: text("name"),
		note: text("note"),
		addedByKind: text("added_by_kind")
			.$type<
				NonNullable<(typeof d1OsShareLinkInvitees.$inferSelect)["addedByKind"]>
			>()
			.notNull(),
		/** What a named colleague may do with a file besides reading it. */
		role: text("role").$type<"comment" | "edit">(),
		addedById: text("added_by_id").notNull(),
		addedAt: text("added_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		unread: boolean("unread").notNull().default(false),
	},
	(t) => [
		uniqueIndex("os_share_link_invitees_link_email_unique").on(
			t.shareLinkId,
			t.email,
		),
		index("os_share_link_invitees_link_user_idx").on(t.shareLinkId, t.userId),
		index("os_share_link_invitees_org_added_idx").on(
			t.organizationId,
			t.addedAt.desc(),
		),
		foreignKey({
			name: "os_share_link_invitees_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_share_link_invitees_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareLinks = pgTable(
	"os_share_links",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		resourceType: text("resource_type")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["resourceType"]>
			>()
			.notNull(),
		resourceId: text("resource_id").notNull(),
		folderPath: text("folder_path"),
		publicId: text("public_id"),
		tokenHash: text("token_hash").notNull(),
		access: text("access")
			.$type<NonNullable<(typeof d1OsShareLinks.$inferSelect)["access"]>>()
			.notNull()
			.default("anyone_with_link"),
		role: text("role")
			.$type<NonNullable<(typeof d1OsShareLinks.$inferSelect)["role"]>>()
			.notNull()
			.default("viewer"),
		revisionMode: text("revision_mode")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["revisionMode"]>
			>()
			.notNull()
			.default("living"),
		pinnedRevisionId: text("pinned_revision_id"),
		pinnedSnapshot: text("pinned_snapshot"),
		note: text("note"),
		policyMaxRole:
			text("policy_max_role").$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["policyMaxRole"]>
			>(),
		policyReason: text("policy_reason"),
		policyRestrictedAt: text("policy_restricted_at"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		expiresAt: text("expires_at"),
		revokedAt: text("revoked_at"),
		disabledAt: text("disabled_at"),
		standalone: boolean("standalone"),
		/** Salted password hash of a public file link; never the password. */
		passwordHash: text("password_hash"),
	},
	(t) => [
		index("os_share_links_org_resource_idx").on(t.organizationId, t.resourceId),
		uniqueIndex("os_share_links_token_hash_unique").on(t.tokenHash),
		uniqueIndex("os_share_links_public_id_unique").on(t.publicId),
		foreignKey({
			name: "os_share_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareSessions = pgTable(
	"os_share_sessions",
	{
		id: text("id").primaryKey(),
		shareLinkId: text("share_link_id").notNull(),
		sessionTokenHash: text("session_token_hash").notNull(),
		verifiedEmail: text("verified_email"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		lastSeenAt: text("last_seen_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		/** A manager previewing their own link: it does not count as an open. */
		preview: boolean("preview").notNull().default(false),
	},
	(t) => [
		index("os_share_sessions_link_idx").on(t.shareLinkId),
		uniqueIndex("os_share_sessions_token_hash_unique").on(t.sessionTokenHash),
		foreignKey({
			name: "os_share_sessions_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareSkillReadGrants = pgTable(
	"os_share_skill_read_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revisionId: text("revision_id").notNull(),
		resourceId: text("resource_id").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		slot: text("slot").notNull(),
		approvedByUserId: text("approved_by_user_id").notNull(),
		approvedAt: text("approved_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		uniqueIndex("os_share_skill_read_grants_slot_unique").on(
			t.organizationId,
			t.shareLinkId,
			t.revisionId,
			t.slot,
		),
		foreignKey({
			name: "os_share_skill_read_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_share_skill_read_grants_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceProjects = pgTable(
	"os_workspace_projects",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: ["active", "removed"] })
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		removedAt: text("removed_at"),
	},
	(t) => [
		uniqueIndex("os_workspace_projects_workspace_project_unique").on(
			t.workspaceId,
			t.projectId,
		),
		index("os_workspace_projects_org_project_status_idx").on(
			t.organizationId,
			t.projectId,
			t.status,
		),
		index("os_workspace_projects_org_workspace_status_idx").on(
			t.organizationId,
			t.workspaceId,
			t.status,
		),
		foreignKey({
			name: "os_workspace_projects_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_projects_workspace_fk",
			columns: [t.organizationId, t.workspaceId],
			foreignColumns: [osWorkspaces.organizationId, osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_projects_project_fk",
			columns: [t.organizationId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceResources = pgTable(
	"os_workspace_resources",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		slot: text("slot"),
		providerId: text("provider_id").notNull(),
		connectionScope: text("connection_scope")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["connectionScope"]
				>
			>()
			.notNull(),
		personalOwnerUserId: text("personal_owner_user_id"),
		connectionInstanceId: text("connection_instance_id"),
		providerAccess:
			jsonb("provider_access").$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["providerAccess"]
				>
			>(),
		requiredScopes: text("required_scopes").notNull().default("[]"),
		resourceType: text("resource_type").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		name: text("name").notNull(),
		metadata: text("metadata").notNull().default("{}"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsWorkspaceResources.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		removedAt: text("removed_at"),
	},
	(t) => [
		uniqueIndex("os_workspace_resources_workspace_slot_unique").on(
			t.workspaceId,
			t.slot,
		),
		index("os_workspace_resources_org_workspace_idx").on(
			t.organizationId,
			t.workspaceId,
			t.status,
		),
		index("os_workspace_resources_org_provider_object_status_idx").on(
			t.organizationId,
			t.providerId,
			t.resourceType,
			t.providerResourceId,
			t.status,
		),
		foreignKey({
			name: "os_workspace_resources_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_resources_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("os_workspace_resources_provider_object_unique").on(
			t.workspaceId,
			t.providerId,
			t.connectionScope,
			sql`COALESCE(personal_owner_user_id, ''::text)`,
			sql`COALESCE(connection_instance_id, ''::text)`,
			t.resourceType,
			t.providerResourceId,
		),
	],
);
export const osWorkspaceSkillDraftGrants = pgTable(
	"os_workspace_skill_draft_grants",
	{
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		enabled: boolean("enabled").notNull(),
		expiresAt: text("expires_at").notNull(),
		grantedBy: text("granted_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.memberId, t.workspaceId, t.resourceId],
		}),
	],
);
export const osWorkspaceSkillDraftProposals = pgTable(
	"os_workspace_skill_draft_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		sourceRevision: bigint("source_revision", { mode: "number" }).notNull(),
		baseContent: text("base_content").notNull(),
		baseFiles:
			jsonb("base_files").$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["baseFiles"]
				>
			>(),
		content: text("content").notNull(),
		files:
			jsonb("files").$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["files"]
				>
			>(),
		reason: text("reason").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["status"]
				>
			>()
			.notNull()
			.default("pending"),
		withdrawnAt: text("withdrawn_at"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("os_workspace_skill_draft_proposals_target_idx").on(
			t.organizationId,
			t.workspaceId,
			t.resourceId,
			t.createdAt,
		),
	],
);
export const osWorkspaceSummaries = pgTable(
	"os_workspace_summaries",
	{
		workspaceId: text("workspace_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		usage: text("usage").notNull().default("{}"),
		runStatus: text("run_status").notNull().default("{}"),
		workLinks: text("work_links").notNull().default("[]"),
		publishedAt: text("published_at").notNull(),
		appliedAt: text("applied_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_summaries_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_workspace_summaries_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_summaries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaces = pgTable(
	"os_workspaces",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsWorkspaces.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		sourceBlueprintId: text("source_blueprint_id"),
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		sourceBlueprintRevisionNumber: bigint("source_blueprint_revision_number", {
			mode: "number",
		}),
		instantiationPreflight: text("instantiation_preflight"),
		previousBlueprintRevisionId: text("previous_blueprint_revision_id"),
		previousBlueprintRevisionNumber: bigint(
			"previous_blueprint_revision_number",
			{ mode: "number" },
		),
		previousInstantiationPreflight: text("previous_instantiation_preflight"),
		blueprintDecision: text("blueprint_decision"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsWorkspaces.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		visibility: text("visibility")
			.$type<"org" | "private">()
			.notNull()
			.default("org"),
		ownerUserId: text("owner_user_id"),
		iconUrl: text("icon_url"),
		defaultTediId: text("default_tedi_id"),
		machineAccess: boolean("machine_access"),
		highestApprovalMode: text("highest_approval_mode").$type<
			NonNullable<(typeof d1OsWorkspaces.$inferSelect)["highestApprovalMode"]>
		>(),
	},
	(t) => [
		uniqueIndex("os_workspaces_org_id_unique").on(t.organizationId, t.id),
		uniqueIndex("os_workspaces_org_name_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "os_workspaces_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceActivity = pgTable(
	"workspace_activity",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		kind: text("kind").$type<WorkspaceChangeKind>().notNull(),
		entityId: text("entity_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		actorKind: text("actor_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		changeRecordId: text("change_record_id").notNull(),
		title: text("title"),
		summary: text("summary"),
		occurredAt: text("occurred_at").notNull(),
		appliedAt: text("applied_at").notNull(),
	},
	(t) => [
		index("workspace_activity_org_occurred_idx").on(
			t.organizationId,
			t.occurredAt,
			t.seq,
		),
		index("workspace_activity_workspace_seq_idx").on(t.workspaceId, t.seq),
		index("workspace_activity_entity_idx").on(t.entityId, t.revision),
		foreignKey({
			name: "workspace_activity_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceFeedCursors = pgTable(
	"workspace_feed_cursors",
	{
		workspaceId: text("workspace_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
		appliedAt: text("applied_at").notNull(),
		lastEventAt: text("last_event_at").notNull(),
	},
	(t) => [
		index("workspace_feed_cursors_org_idx").on(t.organizationId),
		foreignKey({
			name: "workspace_feed_cursors_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceFeedLedger = pgTable(
	"workspace_feed_ledger",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		kind: text("kind").$type<WorkspaceChangeKind>().notNull(),
		entityId: text("entity_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		actorKind: text("actor_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		changeRecordId: text("change_record_id").notNull(),
		summary: text("summary").notNull().default("{}"),
		at: text("at").notNull(),
	},
	(t) => [
		uniqueIndex("workspace_feed_ledger_workspace_seq_unique").on(
			t.workspaceId,
			t.seq,
		),
		index("workspace_feed_ledger_org_idx").on(t.organizationId),
		index("workspace_feed_ledger_workspace_change_idx").on(
			t.workspaceId,
			t.changeRecordId,
		),
		foreignKey({
			name: "workspace_feed_ledger_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceOutputIndex = pgTable(
	"workspace_output_index",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		outputId: text("output_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		revisionId: text("revision_id").notNull(),
		isCurrent: bigint("is_current", { mode: "number" }).notNull().default(0),
		outputKind: text("output_kind")
			.$type<NonNullable<WorkspaceChangeSummary["outputKind"]>>()
			.notNull(),
		title: text("title").notNull(),
		status: text("status")
			.$type<NonNullable<WorkspaceChangeSummary["status"]>>()
			.notNull(),
		searchText: text("search_text").notNull().default(""),
		bodySearchText: text("body_search_text"),
		/** First location of each distinct displayed value in this revision. */
		sheetCells:
			jsonb("sheet_cells").$type<
				[text: string, tab: number, row: number, column: number][]
			>(),
		sheetCellIndexVersion: integer("sheet_cell_index_version")
			.notNull()
			.default(0),
		note: text("note"),
		outputCreatedByKind: text("output_created_by_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		outputCreatedById: text("output_created_by_id").notNull(),
		outputCreatedAt: text("output_created_at").notNull(),
		revisionCreatedByKind: text("revision_created_by_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		revisionCreatedById: text("revision_created_by_id").notNull(),
		revisionCreatedAt: text("revision_created_at").notNull(),
		skillRunId: text("skill_run_id"),
		skillId: text("skill_id"),
		accessEnvelope: text("access_envelope"),
		contentSha256: text("content_sha256"),
		contentBytes: bigint("content_bytes", { mode: "number" }),
		bodyR2Key: text("body_r2_key"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("workspace_output_index_sequence_unique").on(t.sequence),
		uniqueIndex("workspace_output_index_output_revision_unique").on(
			t.outputId,
			t.revision,
		),
		index("workspace_output_index_org_current_idx").on(
			t.organizationId,
			t.isCurrent,
			t.updatedAt,
		),
		index("workspace_output_index_workspace_idx").on(t.workspaceId, t.outputId),
		index("workspace_output_index_org_output_current_idx").on(
			t.organizationId,
			t.outputId,
			t.isCurrent,
			t.revision,
		),
		index("workspace_output_index_org_workspace_current_idx").on(
			t.organizationId,
			t.workspaceId,
			t.isCurrent,
			t.updatedAt,
		),
		index("workspace_output_index_org_revision_idx").on(
			t.organizationId,
			t.revisionId,
		),
		foreignKey({
			name: "workspace_output_index_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export type WorkspaceActivityRow = typeof workspaceActivity.$inferSelect;
export type WorkspaceFeedLedgerRow = typeof workspaceFeedLedger.$inferSelect;
export type WorkspaceOutputIndexRow = typeof workspaceOutputIndex.$inferSelect;
/** Permanent file deletion is terminal across all workspace feed scopes. */
export const workspaceOutputDeletions = pgTable(
	"workspace_output_deletions",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		outputId: text("output_id").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.outputId] })],
);
/**
 * Comments on a passage of a file, for every kind of file. The first comment
 * of a thread carries what it is about (`anchor`) and whether it is resolved;
 * its answers name it in `threadId`.
 */
export const outputComments = pgTable(
	"output_comments",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		outputId: text("output_id").notNull(),
		threadId: text("thread_id").notNull(),
		authorType: text("author_type")
			.$type<WorkItemCommentAuthorType | "imported_word" | "imported_excel">()
			.notNull(),
		// For imported comments this is the source display name, never a principal ID.
		authorId: text("author_id").notNull(),
		throughAgent: boolean("through_agent").notNull().default(false),
		body: text("body").notNull(),
		createdAt: text("created_at").notNull(),
		anchor: jsonb("anchor").$type<OsOutputCommentAnchor>(),
		/** The saved revision `anchor` was last matched with. */
		anchorRevision: bigint("anchor_revision", { mode: "number" })
			.notNull()
			.default(0),
		/** False once the passage was deleted; `anchor` keeps its last text. */
		present: boolean("present").notNull().default(true),
		resolvedAt: text("resolved_at"),
		resolvedByType: text("resolved_by_type").$type<WorkItemCommentAuthorType>(),
		resolvedById: text("resolved_by_id"),
	},
	(t) => [
		index("output_comments_output_idx").on(
			t.organizationId,
			t.outputId,
			t.createdAt,
			t.id,
		),
	],
);
/** Who is told about a comment: people it mentions or whose thread it answers. */
export const outputCommentNotices = pgTable(
	"output_comment_notices",
	{
		commentId: text("comment_id")
			.notNull()
			.references(() => outputComments.id, { onDelete: "cascade" }),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		mentioned: boolean("mentioned").notNull(),
		createdAt: text("created_at").notNull(),
		readAt: text("read_at"),
	},
	(t) => [
		primaryKey({ columns: [t.commentId, t.userId] }),
		index("output_comment_notices_unread_idx")
			.on(t.organizationId, t.userId, t.createdAt.desc(), t.commentId.desc())
			.where(sql`${t.readAt} is null`),
	],
);
/** One person asking the one who decides for access, or for more access. */
export const osAccessRequests = pgTable(
	"os_access_requests",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** `share` is an invited-only link; it is asked for by a person not invited. */
		resourceType: text("resource_type", {
			enum: ["workspace", "share"],
		}).notNull(),
		resourceId: text("resource_id").notNull(),
		/** The access asked for; empty for a link that gives its own. */
		role: text("role", { enum: ["use", "build", "comment", "edit"] }),
		/** Both people by the id they sign in with. */
		requesterUserId: text("requester_user_id").notNull(),
		deciderUserId: text("decider_user_id").notNull(),
		status: text("status", { enum: ["open", "given", "declined"] })
			.notNull()
			.default("open"),
		createdAt: text("created_at").notNull(),
		answeredAt: text("answered_at"),
		/** The person who asked has not seen the answer yet. */
		unread: boolean("unread").notNull().default(false),
	},
	(t) => [
		uniqueIndex("os_access_requests_open_unique")
			.on(t.organizationId, t.resourceType, t.resourceId, t.requesterUserId)
			.where(sql`${t.status} = 'open'`),
		index("os_access_requests_open_idx")
			.on(t.organizationId, t.createdAt.desc())
			.where(sql`${t.status} = 'open'`),
		index("os_access_requests_unread_idx")
			.on(t.organizationId, t.requesterUserId)
			.where(sql`${t.unread}`),
	],
);
export const workspaceDeletionReceipts = pgTable(
	"workspace_deletion_receipts",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		operationId: text("operation_id").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.workspaceId] })],
);
export const osWorkspaceAccessEdges = pgTable(
	"os_workspace_access_edges",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		targetUserId: text("target_user_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1OsWorkspaceAccessEdges.$inferSelect)["kind"]>
			>()
			.notNull(),
		edgeKey: text("edge_key").notNull(),
		sharerUserId: text("sharer_user_id"),
		linkId: text("link_id"),
		role: text("role").$type<
			NonNullable<(typeof d1OsWorkspaceAccessEdges.$inferSelect)["role"]>
		>(),
		note: text("note"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_workspace_access_edges_unique").on(
			t.workspaceId,
			t.targetUserId,
			t.edgeKey,
		),
		foreignKey({
			name: "os_workspace_access_edges_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceCollaborators = pgTable(
	"os_workspace_collaborators",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		userId: text("user_id").notNull(),
		principalKind: text("principal_kind")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceCollaborators.$inferSelect)["principalKind"]
				>
			>()
			.notNull()
			.default("user"),
		email: text("email"),
		name: text("name"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		firstOpenedAt: text("first_opened_at"),
		lastOpenedAt: text("last_opened_at"),
		cachedTitle: text("cached_title"),
		cachedOwnerName: text("cached_owner_name"),
		dismissedAt: text("dismissed_at"),
		unread: boolean("unread").notNull().default(false),
	},
	(t) => [
		uniqueIndex("os_workspace_collaborators_workspace_user_unique").on(
			t.workspaceId,
			t.userId,
		),
		index("os_workspace_collaborators_user_idx").on(t.userId),
		foreignKey({
			name: "os_workspace_collaborators_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceEvents = pgTable(
	"os_workspace_events",
	{
		seq: bigint("seq", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		organizationId: text("organization_id"),
		workspaceId: text("workspace_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1OsWorkspaceEvents.$inferSelect)["kind"]>>()
			.notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_events_workspace_seq_idx").on(t.workspaceId, t.seq),
		index("os_workspace_events_org_workspace_seq_idx").on(
			t.organizationId,
			t.workspaceId,
			t.seq,
		),
		index("os_workspace_events_created_idx").on(t.createdAt),
	],
);
export const osWorkspaceShareKeys = pgTable(
	"os_workspace_share_keys",
	{
		keyHash: text("key_hash").primaryKey(),
		linkId: text("link_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_share_keys_link_idx").on(t.linkId),
		foreignKey({
			name: "os_workspace_share_keys_link_id_os_workspace_share_links_id_fk",
			columns: [t.linkId],
			foreignColumns: [osWorkspaceShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceShareLinks = pgTable(
	"os_workspace_share_links",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		creatorUserId: text("creator_user_id").notNull(),
		role: text("role")
			.$type<
				NonNullable<(typeof d1OsWorkspaceShareLinks.$inferSelect)["role"]>
			>()
			.notNull(),
		label: text("label"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("os_workspace_share_links_workspace_idx").on(t.workspaceId),
		foreignKey({
			name: "os_workspace_share_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);

/** Whether a name match on a customer page is about that customer. Decided once. */
export const osCustomerMatches = pgTable(
	"os_customer_matches",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		customerKey: text("customer_key").notNull(),
		recordKind: text("record_kind").$type<CustomerRecordKind>().notNull(),
		recordId: text("record_id").notNull(),
		decision: text("decision").$type<CustomerMatchDecision>().notNull(),
		decidedByKind: text("decided_by_kind").notNull(),
		decidedById: text("decided_by_id").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.organizationId,
				t.workspaceId,
				t.customerKey,
				t.recordKind,
				t.recordId,
			],
		}),
		foreignKey({
			name: "os_customer_matches_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_customer_matches_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
