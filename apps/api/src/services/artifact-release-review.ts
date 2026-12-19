import type { ArtifactReleaseReview } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import {
	appendArtifactReleaseReview,
	getActiveArtifactReleaseApproval,
	getArtifactRedactionCandidate,
	getArtifactReleaseReviewHead,
} from "@tedix/db/queries/artifact-policy/releases";
import { getTediArtifact } from "@tedix/db/queries/cognitive-runtime";
import type { BaseContext } from "../rpc/orpc";
import { readVerifiedPrivateTextArtifact } from "./artifact-immutable-publication";
import {
	ArtifactReleaseReviewError,
	requireArtifactConversationAccess,
	requireCanonicalHumanOwner,
} from "./artifact-release-access";
import { deterministicArtifactReleaseId } from "./artifact-release-id";
import { publishRedactedArtifactRevision } from "./artifact-release-redaction";
import {
	getArtifactReleaseSourcePreview,
	getArtifactReleaseSourceState,
} from "./artifact-release-source";

async function buildReview(
	context: BaseContext,
	candidateId: string,
	expectedTediId?: string,
	allowUnavailable = false,
): Promise<ArtifactReleaseReview> {
	const owner = await requireCanonicalHumanOwner(context);
	const candidate = await getArtifactRedactionCandidate(context.db, {
		organizationId: owner.organizationId,
		candidateId,
	});
	if (!candidate)
		throw new ArtifactReleaseReviewError(
			"not_found",
			"Artifact release candidate not found",
		);
	if (expectedTediId && candidate.tediId !== expectedTediId)
		throw new ArtifactReleaseReviewError(
			"not_found",
			"Artifact release candidate not found",
		);
	const [parent, child] = await Promise.all([
		getTediArtifact(context.db, {
			organizationId: owner.organizationId,
			artifactId: candidate.parentArtifactId,
		}),
		getTediArtifact(context.db, {
			organizationId: owner.organizationId,
			artifactId: candidate.childArtifactId,
		}),
	]);
	if (
		!parent ||
		!child ||
		parent.contentDigest !== candidate.parentContentDigest ||
		child.contentDigest !== candidate.childContentDigest ||
		child.accessClassification !== "runtime_private"
	)
		throw new ArtifactReleaseReviewError(
			"conflict",
			"Artifact release candidate no longer matches its immutable artifacts",
		);
	const head = await getArtifactReleaseReviewHead(context.db, {
		organizationId: owner.organizationId,
		candidateId,
	});
	const recordedApprovalId = head?.eventType === "approved" ? head.id : null;
	const effectiveApproval = recordedApprovalId
		? await getActiveArtifactReleaseApproval(context.db, {
				organizationId: owner.organizationId,
				childArtifactId: child.id,
				approvalId: recordedApprovalId,
				childContentDigest: candidate.childContentDigest,
			})
		: null;
	let source: Awaited<ReturnType<typeof getArtifactReleaseSourceState>> = {
		status: "unavailable",
		notice: "Private preview is unavailable.",
	};
	let parentBody: Awaited<
		ReturnType<typeof readVerifiedPrivateTextArtifact>
	> | null = null;
	let childBody: Awaited<
		ReturnType<typeof readVerifiedPrivateTextArtifact>
	> | null = null;
	try {
		await requireArtifactConversationAccess(context, parent);
		source = await getArtifactReleaseSourceState(context, parent);
		if (
			source.status === "known_unverifiable" ||
			source.status === "unavailable"
		)
			throw new ArtifactReleaseReviewError("unavailable", source.notice);
		const bucket = context.env.TEDI_R2_BUCKET;
		if (!bucket)
			throw new ArtifactReleaseReviewError(
				"unavailable",
				"Artifact storage is unavailable",
			);
		[parentBody, childBody] = await Promise.all([
			readVerifiedPrivateTextArtifact(bucket, parent),
			readVerifiedPrivateTextArtifact(bucket, child),
		]);
	} catch (error) {
		if (!allowUnavailable) {
			if (error instanceof ArtifactReleaseReviewError) throw error;
			throw new ArtifactReleaseReviewError(
				"unavailable",
				"Private preview is unavailable",
			);
		}
		source = {
			status: "unavailable",
			notice:
				error instanceof ArtifactReleaseReviewError
					? error.message
					: "Private preview is unavailable.",
		};
	}
	return {
		candidateId,
		parentArtifactId: parent.id,
		parentContentDigest: candidate.parentContentDigest,
		childArtifactId: child.id,
		childContentDigest: candidate.childContentDigest,
		sourceStatus: source.status,
		sourceNotice: source.notice,
		reviewability: parentBody && childBody ? "reviewable" : "unavailable",
		reviewHeadId: head?.id ?? candidate.id,
		activeApprovalId: effectiveApproval?.approval.id ?? null,
		recordedApprovalId,
		releaseActive: Boolean(effectiveApproval),
		createdAt: candidate.createdAt,
		parentPreview: parentBody
			? {
					artifactId: parent.id,
					digest: candidate.parentContentDigest,
					text: parentBody.text,
					mimeType: "text/plain; charset=utf-8",
				}
			: null,
		candidatePreview: childBody
			? {
					artifactId: child.id,
					digest: candidate.childContentDigest,
					text: childBody.text,
					mimeType: "text/plain; charset=utf-8",
				}
			: null,
	};
}

export async function createRedactedArtifactRevision(
	context: BaseContext,
	input: Parameters<typeof publishRedactedArtifactRevision>[1],
) {
	const candidateId = await publishRedactedArtifactRevision(context, input);
	return buildReview(context, candidateId);
}

export async function getArtifactReleaseReview(
	context: BaseContext,
	input: { organizationId: string; tediId: string; candidateId: string },
) {
	const owner = await requireCanonicalHumanOwner(context);
	if (owner.organizationId !== input.organizationId)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Artifact release organization changed",
		);
	return buildReview(context, input.candidateId, input.tediId, true);
}

export async function getArtifactReleaseTarget(
	context: BaseContext,
	input: { organizationId: string; tediId: string; artifactId: string },
) {
	const owner = await requireCanonicalHumanOwner(context);
	if (owner.organizationId !== input.organizationId)
		throw new ArtifactReleaseReviewError(
			"forbidden",
			"Artifact release organization changed",
		);
	const candidate = await getArtifactRedactionCandidate(context.db, {
		organizationId: owner.organizationId,
		childArtifactId: input.artifactId,
	});
	if (candidate) {
		if (candidate.tediId !== input.tediId)
			throw new ArtifactReleaseReviewError(
				"not_found",
				"Artifact release target not found",
			);
		return {
			review: await buildReview(context, candidate.id, input.tediId, true),
			sourcePreview: null,
		};
	}
	return {
		review: null,
		sourcePreview: await getArtifactReleaseSourcePreview(context, {
			tediId: input.tediId,
			sourceArtifactId: input.artifactId,
		}),
	};
}

export async function decideArtifactRelease(
	context: BaseContext,
	input: {
		candidateId: string;
		tediId: string;
		expectedReviewHeadId: string;
		childContentDigest: string;
		eventType: "approved" | "revoked";
		attestation: string;
	},
) {
	const owner = await requireCanonicalHumanOwner(context);
	const candidate = await getArtifactRedactionCandidate(context.db, {
		organizationId: owner.organizationId,
		candidateId: input.candidateId,
	});
	if (
		!candidate ||
		candidate.tediId !== input.tediId ||
		candidate.childContentDigest !== input.childContentDigest
	)
		throw new ArtifactReleaseReviewError(
			"conflict",
			"Artifact release candidate changed",
		);
	const id = await deterministicArtifactReleaseId("artifact-release-review", [
		owner.organizationId,
		candidate.id,
		input.eventType,
		input.expectedReviewHeadId,
		input.childContentDigest,
		input.attestation,
		owner.member.id,
	]);
	const head = await getArtifactReleaseReviewHead(context.db, {
		organizationId: owner.organizationId,
		candidateId: candidate.id,
	});
	if (head?.id === id)
		return {
			review:
				input.eventType === "approved"
					? await buildReview(context, candidate.id)
					: null,
			decision: {
				reviewId: id,
				eventType: input.eventType,
				candidateId: candidate.id,
				childContentDigest: candidate.childContentDigest,
			},
		};
	const expectedHead = head?.id ?? candidate.id;
	if (
		expectedHead !== input.expectedReviewHeadId ||
		(input.eventType === "revoked" && head?.eventType !== "approved")
	)
		throw new ArtifactReleaseReviewError(
			"conflict",
			"Artifact release review changed",
		);
	if (input.eventType === "approved") await buildReview(context, candidate.id);
	await appendArtifactReleaseReview(context.db, {
		id,
		organizationId: owner.organizationId,
		tediId: input.tediId,
		candidateId: candidate.id,
		eventType: input.eventType,
		previousReviewId: expectedHead,
		targetApprovalId: input.eventType === "revoked" ? expectedHead : null,
		childContentDigest: candidate.childContentDigest,
		reviewerMemberId: owner.member.id,
		reviewerUserId: owner.member.userId!,
		reviewerDescopeUserId: owner.member.descopeUserId,
		attestation: input.attestation,
		createdAt: new Date().toISOString(),
	});
	return {
		review:
			input.eventType === "approved"
				? await buildReview(context, candidate.id)
				: null,
		decision: {
			reviewId: id,
			eventType: input.eventType,
			candidateId: candidate.id,
			childContentDigest: candidate.childContentDigest,
		},
	};
}
