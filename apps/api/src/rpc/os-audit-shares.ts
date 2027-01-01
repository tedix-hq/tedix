import { osSharesContract } from "@tedix/api-contract/contracts/os-shares";
import { fields, nestedId } from "./os-audit-extract";
import { osAuditContract, type OsAuditRegistry } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

export const OS_SHARES_AUDIT: OsAuditRegistry = {
	[osAuditContract]: osSharesContract,
	"reviews.create": {
		action: "os.review_batch.created",
		resourceType: "os_review_batch",
		resourceId: ({ output }) => nestedId(output, "batch"),
		metadata: ({ input }) => ({
			shareId: input.shareId,
			sourceOutputId: input.sourceOutputId,
			sourceRevisionId: input.sourceRevisionId,
		}),
	},
	"reviews.saveFeedback": {
		action: "os.review_feedback.saved",
		resourceType: "os_review_batch",
		resourceId: ({ input }) => optionalString(input.batchId),
		metadata: ({ input, output }) => ({
			cardId: input.cardId,
			revision: fields(output.feedback).revision,
			decision: input.decision,
		}),
	},
	"reviews.saveGadgetFeedback": {
		action: "os.review_feedback.saved",
		resourceType: "os_review_batch",
		resourceId: ({ input }) => optionalString(input.batchId),
		metadata: ({ input, output }) => ({
			cardId: input.cardId,
			revision: fields(output.feedback).revision,
			decision: input.decision,
			gadgetId: input.gadgetId,
			via: "workspace",
		}),
	},

	// `output.token` is the link's plaintext share secret and is
	// deliberately NOT in metadata — an audit table is readable by every
	// analytics:read principal.
	// Never the link secret or what a guest wrote.
	"shares.chats.create": {
		action: "os.share_link.created",
		resourceType: "os_share_link",
		resourceId: ({ output }) => optionalString(output.shareId),
		metadata: ({ input, output }) => ({
			sharedResourceType: "chat",
			workspaceId: input.workspaceId,
			conversationId: input.conversationId,
			expiresAt: output.expiresAt,
		}),
	},
	"shares.chats.stop": {
		action: "os.share_link.revoked",
		resourceType: "os_share_link",
		resourceId: ({ output }) => optionalString(output.shareId),
		metadata: ({ input }) => ({
			sharedResourceType: "chat",
			workspaceId: input.workspaceId,
			conversationId: input.conversationId,
		}),
	},
	"shares.chats.decide": {
		action: "os.share_link.guest_message_decided",
		resourceType: "os_share_link",
		resourceId: ({ output }) => optionalString(output.shareId),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			conversationId: input.conversationId,
			decision: input.decision,
		}),
	},
	"shares.create": {
		action: "os.share_link.created",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ output }) => ({
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			role: fields(output.share).role,
			revisionMode: fields(output.share).revisionMode,
			expiresAt: fields(output.share).expiresAt ?? null,
		}),
	},
	// The password is never in metadata.
	"shares.createProtected": {
		action: "os.share_link.created",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ output }) => ({
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			expiresAt: fields(output.share).expiresAt ?? null,
			hasPassword: true,
		}),
	},
	"shares.setPassword": {
		action: "os.share_link.updated",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ input, output }) => ({
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			passwordRemoved: input.password === null,
			revokedSessionCount: output.revokedSessionCount ?? null,
		}),
	},
	"shares.client.create": {
		action: "os.share_link.created",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ input }) => ({
			sharedResourceType: "selection",
			sharedResourceId: input.workspaceId,
		}),
	},
	"shares.revoke": {
		action: "os.share_link.revoked",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ output }) => ({
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			revokedSessionCount: output.revokedSessionCount ?? null,
		}),
	},
	"shares.update": {
		action: "os.share_link.updated",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ input, output }) => ({
			...(input.guestSkillReadSlots === undefined
				? {}
				: { guestSkillReadSlots: input.guestSkillReadSlots }),
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			role: fields(output.share).role,
			expiresAt: fields(output.share).expiresAt ?? null,
			revokedSessionCount: output.revokedSessionCount ?? null,
		}),
	},
	"shares.restrict": {
		action: "os.share_link.restricted",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ output }) => ({
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			policyMaxRole: fields(output.share).policyMaxRole ?? null,
			policyReason: fields(output.share).policyReason ?? null,
			revokedSessionCount: output.revokedSessionCount ?? null,
		}),
	},
	"shares.setDisabled": {
		action: "os.share_link.disabled_changed",
		resourceType: "os_share_link",
		resourceId: ({ output }) => nestedId(output, "share"),
		metadata: ({ input, output }) => ({
			disabled: input.disabled ?? null,
			sharedResourceType: fields(output.share).resourceType,
			sharedResourceId: fields(output.share).resourceId,
			revokedSessionCount: output.revokedSessionCount ?? null,
		}),
	},
	"shares.delete": {
		action: "os.share_link.deleted",
		resourceType: "os_share_link",
		resourceId: ({ input }) => optionalString(input.shareId),
	},
	"shares.invitees.add": {
		action: "os.share_link.invitee_added",
		resourceType: "os_share_link",
		resourceId: ({ input }) => optionalString(input.shareId),
		metadata: ({ output }) => ({
			inviteeId: fields(output.invitee).id,
			email: fields(output.invitee).email ?? null,
			userId: fields(output.invitee).userId ?? null,
			fileRole: fields(output.invitee).fileRole ?? null,
		}),
	},
	"shares.invitees.remove": {
		action: "os.share_link.invitee_removed",
		resourceType: "os_share_link",
		resourceId: ({ input }) => optionalString(input.shareId),
		metadata: ({ input, output }) => ({
			inviteeId: optionalString(input.inviteeId),
			removed: output.removed ?? null,
		}),
	},
};
