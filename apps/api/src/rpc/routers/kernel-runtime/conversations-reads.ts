import { findAskedConversation } from "../../../services/asked-chat";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { auditActor } from "../../audit-helpers";
import { nowIso, resolveOrganizationId } from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	attachConversationCapability,
	ConversationCapabilityConflictError,
	detachConversationCapability,
	listConversationCapabilities,
} from "@tedix/db/queries/conversation-capabilities";
import { getCapabilityByIdForOrganization } from "@tedix/db/queries/capabilities";
import {
	ConversationArtifactPinConflictError,
	detachConversationArtifactPin,
} from "@tedix/db/queries/conversation-artifact-pins";
import {
	pinConversationArtifactRevision,
	readConversationArtifactPins,
} from "../../../lib/conversation-artifact-pins";
import { authed } from "./procedures";
import { approveHomePlanAssignmentsCore } from "./home-plan-approval";

const capabilityView = (
	reference: Awaited<ReturnType<typeof listConversationCapabilities>>[number],
	capability: { name: string; slug: string },
) => ({
	id: reference.id,
	conversationId: reference.conversationId,
	capabilityId: reference.capabilityId,
	replayName: reference.replayName,
	name: capability.name,
	slug: capability.slug,
	whyPresent: {
		type: reference.attachedByType,
		actorId: reference.attachedById,
		attachedAt: reference.createdAt,
	},
	authority: "context_only" as const,
});

export const listConversationCapabilitiesRoute =
	authed.listConversationCapabilities
		.use(AUTHZ.tedisRead)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "read",
			});
			const references = await listConversationCapabilities(context.db, {
				organizationId,
				conversationId,
			});
			const capabilities = await Promise.all(
				references.map(async (reference) => {
					const capability = await getCapabilityByIdForOrganization(
						context.db,
						organizationId,
						reference.capabilityId,
					);
					if (!capability || capability.status !== "active") {
						return null;
					}
					return capabilityView(reference, capability);
				}),
			);
			return { capabilities: capabilities.filter((value) => value !== null) };
		});

export const attachConversationCapabilityRoute =
	authed.attachConversationCapability
		.use(AUTHZ.tedisWrite)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "edit",
			});
			const capability = await getCapabilityByIdForOrganization(
				context.db,
				organizationId,
				input.capabilityId,
			);
			if (!capability || capability.status !== "active") {
				throw createError(ErrorCodes.NOT_FOUND, "Active capability not found");
			}
			const actor = auditActor(context);
			let reference;
			try {
				reference = await attachConversationCapability(context.db, {
					id: crypto.randomUUID(),
					organizationId,
					conversationId,
					capabilityId: input.capabilityId,
					replayName: input.replayName,
					attachedByType: actor.actorType,
					attachedById: actor.actorId,
					createdAt: nowIso(),
				});
			} catch (error) {
				if (error instanceof ConversationCapabilityConflictError) {
					throw createError(ErrorCodes.CONFLICT, error.message);
				}
				throw error;
			}
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "kernel.conversation.capability_attached",
				resourceType: "kernel_conversation",
				resourceId: conversationId,
				metadata: toJsonRecord({
					...actor.actorMetadata,
					capabilityId: capability.id,
					replayName: input.replayName,
					authority: "context_only",
				}),
			});
			return { capability: capabilityView(reference, capability) };
		});

export const detachConversationCapabilityRoute =
	authed.detachConversationCapability
		.use(AUTHZ.tedisWrite)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "edit",
			});
			const detached = await detachConversationCapability(context.db, {
				organizationId,
				conversationId,
				referenceId: input.referenceId,
			});
			if (!detached) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Conversation capability not found",
				);
			}
			const actor = auditActor(context);
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "kernel.conversation.capability_detached",
				resourceType: "kernel_conversation",
				resourceId: conversationId,
				metadata: toJsonRecord({
					...actor.actorMetadata,
					capabilityId: detached.capabilityId,
					replayName: detached.replayName,
				}),
			});
			return { detached: true as const, referenceId: detached.id };
		});

export const listConversationArtifactPinsRoute =
	authed.listConversationArtifactPins
		.use(AUTHZ.tedisRead)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "read",
			});
			return {
				pins: await readConversationArtifactPins(context.db, {
					organizationId,
					conversationId,
				}),
			};
		});

export const attachConversationArtifactPinRoute =
	authed.attachConversationArtifactPin
		.use(AUTHZ.tedisWrite)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "edit",
			});
			const actor = auditActor(context);
			let pin;
			try {
				pin = await pinConversationArtifactRevision(context.db, {
					id: crypto.randomUUID(),
					organizationId,
					conversationId,
					artifactId: input.artifactId,
					replayName: input.replayName,
					attachedByType: actor.actorType,
					attachedById: actor.actorId,
					createdAt: nowIso(),
				});
			} catch (error) {
				if (error instanceof ConversationArtifactPinConflictError) {
					throw createError(ErrorCodes.CONFLICT, error.message);
				}
				throw error;
			}
			if (!pin) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Pinnable immutable artifact revision not found",
				);
			}
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "kernel.conversation.artifact_pinned",
				resourceType: "kernel_conversation",
				resourceId: conversationId,
				metadata: toJsonRecord({
					...actor.actorMetadata,
					artifactId: pin.artifactId,
					replayName: pin.replayName,
					revisionDigest: pin.revision.digest,
					authority: "context_only",
				}),
			});
			return { pin };
		});

export const detachConversationArtifactPinRoute =
	authed.detachConversationArtifactPin
		.use(AUTHZ.tedisWrite)
		.handler(async ({ context, input }) => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const conversationId = await findAskedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			await ensureHomeConversationAccess(context, {
				conversationId,
				organizationId,
				required: "edit",
			});
			const detached = await detachConversationArtifactPin(context.db, {
				organizationId,
				conversationId,
				pinId: input.pinId,
			});
			if (!detached) {
				throw createError(ErrorCodes.NOT_FOUND, "Artifact pin not found");
			}
			const actor = auditActor(context);
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "kernel.conversation.artifact_unpinned",
				resourceType: "kernel_conversation",
				resourceId: conversationId,
				metadata: toJsonRecord({
					...actor.actorMetadata,
					artifactId: detached.artifactId,
					replayName: detached.replayName,
					revisionDigest: detached.revisionDigest,
				}),
			});
			return { detached: true as const, pinId: detached.id };
		});

export const approvePlanAssignmentsRoute = authed.approvePlanAssignments
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		return approveHomePlanAssignmentsCore(context, {
			organizationId,
			homeRunId: input.runId,
			assignmentIds: input.assignmentIds,
			dispatch: input.dispatch,
			approvalNote: input.approvalNote,
		});
	});
