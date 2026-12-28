import { getArtifactContributionReceiptForRelease } from "@tedix/db/queries/artifact-policy/releases";
import type { getTediArtifact } from "@tedix/db/queries/cognitive-runtime";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { isTediConversationDeleted } from "@tedix/db/queries/tedi-conversations";
import { getTediRuntimeEventById } from "@tedix/db/queries/tedi-runtime-event-writes";
import { resolveKernelConversationAccess } from "../kernel/conversation-access";
import type { BaseContext } from "../rpc/orpc";

export class ArtifactReleaseReviewError extends Error {
	constructor(
		readonly reason: "forbidden" | "not_found" | "conflict" | "unavailable",
		message: string,
	) {
		super(message);
		this.name = "ArtifactReleaseReviewError";
	}
}

export async function requireCanonicalHumanOwner(context: BaseContext) {
	if (
		context.authType !== "user" ||
		!context.user ||
		!context.user.sub ||
		!context.userId ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.serviceAccount ||
		context.apiKey
	)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Artifact release review requires an interactive human owner",
		);
	const organizationId = context.organizationId;
	if (!organizationId)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Organization context is required",
		);
	const member = await getMemberByUserId(
		context.db,
		organizationId,
		context.user.sub,
	);
	if (
		!member ||
		member.status !== "active" ||
		member.role !== "owner" ||
		!member.userId ||
		!member.descopeUserId ||
		member.userId !== context.userId
	)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Artifact release review requires the current active organization owner",
		);
	return {
		organizationId,
		member: { ...member, descopeUserId: member.descopeUserId },
	};
}

export async function requireArtifactConversationAccess(
	context: BaseContext,
	artifact: NonNullable<Awaited<ReturnType<typeof getTediArtifact>>>,
) {
	if (!artifact.conversationId)
		throw new ArtifactReleaseReviewError(
			"unavailable",
			"Artifact is not bound to an accessible conversation",
		);
	const home = await getKernelConversation(context.db, {
		organizationId: artifact.organizationId,
		conversationId: artifact.conversationId,
	});
	if (!home) {
		if (
			await isTediConversationDeleted(context.db, {
				organizationId: artifact.organizationId,
				tediId: artifact.tediId,
				conversationId: artifact.conversationId,
			})
		)
			throw new ArtifactReleaseReviewError(
				"forbidden",
				"Artifact conversation is deleted",
			);
		const receipt = await getArtifactContributionReceiptForRelease(context.db, {
			organizationId: artifact.organizationId,
			artifactId: artifact.id,
		});
		const event = receipt
			? await getTediRuntimeEventById(
					context.db,
					{ organizationId: artifact.organizationId },
					receipt.producerRuntimeEventId,
				)
			: null;
		if (
			!receipt ||
			!event ||
			event.organizationId !== artifact.organizationId ||
			event.tediId !== artifact.tediId ||
			event.conversationId !== artifact.conversationId ||
			event.runId !== artifact.runId ||
			!(event.kind === "tool.completed" || event.kind === "tool.failed")
		)
			throw new ArtifactReleaseReviewError(
				"unavailable",
				"Artifact conversation has no canonical runtime record",
			);
		return;
	}
	const decision = await resolveKernelConversationAccess(context.db, {
		conversationId: artifact.conversationId,
		organizationId: artifact.organizationId,
		descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
		required: "read",
	});
	if (!decision.allowed)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Artifact conversation access is required",
		);
}
