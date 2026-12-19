import { createArtifactRedactionCandidate } from "@tedix/db/queries/artifact-policy/releases";
import { getTediArtifact } from "@tedix/db/queries/cognitive-runtime";
import type { BaseContext } from "../rpc/orpc";
import {
	publishImmutablePrivateTextArtifact,
	readVerifiedPrivateTextArtifact,
} from "./artifact-immutable-publication";
import {
	ArtifactReleaseReviewError,
	requireArtifactConversationAccess,
	requireCanonicalHumanOwner,
} from "./artifact-release-access";
import { deterministicArtifactReleaseId } from "./artifact-release-id";
import { getArtifactReleaseSourceState } from "./artifact-release-source";

export async function publishRedactedArtifactRevision(
	context: BaseContext,
	input: {
		tediId: string;
		parentArtifactId: string;
		expectedParentDigest: string;
		content: string;
		idempotencyKey: string;
	},
) {
	const owner = await requireCanonicalHumanOwner(context);
	const parent = await getTediArtifact(context.db, {
		organizationId: owner.organizationId,
		artifactId: input.parentArtifactId,
	});
	if (
		!parent ||
		parent.tediId !== input.tediId ||
		parent.contentDigest !== input.expectedParentDigest ||
		parent.publicationState !== "ready"
	)
		throw new ArtifactReleaseReviewError(
			"conflict",
			"Reviewable parent artifact changed or is unavailable",
		);
	await requireArtifactConversationAccess(context, parent);
	const source = await getArtifactReleaseSourceState(context, parent);
	if (source.status === "known_unverifiable" || source.status === "unavailable")
		throw new ArtifactReleaseReviewError("unavailable", source.notice);
	const bucket = context.env.TEDI_R2_BUCKET;
	if (!bucket)
		throw new ArtifactReleaseReviewError(
			"unavailable",
			"Artifact storage is unavailable",
		);
	await readVerifiedPrivateTextArtifact(bucket, parent);
	const candidateId = await deterministicArtifactReleaseId(
		"artifact-release-candidate",
		[owner.organizationId, parent.id, input.idempotencyKey],
	);
	const childId = await deterministicArtifactReleaseId("artifact-redaction", [
		owner.organizationId,
		parent.id,
		input.idempotencyKey,
	]);
	const child = await publishImmutablePrivateTextArtifact({
		db: context.db,
		bucket,
		id: childId,
		organizationId: owner.organizationId,
		tediId: input.tediId,
		conversationId: parent.conversationId,
		runId: parent.runId,
		messageId: parent.messageId,
		kind: parent.kind,
		name: `${parent.name}.redacted.txt`,
		content: input.content,
		createdAt: new Date().toISOString(),
	});
	await createArtifactRedactionCandidate(context.db, {
		id: candidateId,
		organizationId: owner.organizationId,
		tediId: input.tediId,
		parentArtifactId: parent.id,
		parentContentDigest: parent.contentDigest,
		childArtifactId: child.id,
		childContentDigest: child.contentDigest!,
		idempotencyKey: input.idempotencyKey,
		createdByMemberId: owner.member.id,
		createdByUserId: owner.member.userId!,
		createdAt: child.createdAt,
	});
	return candidateId;
}
