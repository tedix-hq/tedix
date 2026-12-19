import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
} from "../schema/os-workspace-skill-drafts";

// Approver and link identities remain in core and must be checked there.
export const tenantShareSkillReadGrants = sqliteTable(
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
	],
);
