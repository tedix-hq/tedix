import { getArtifactContributionReceiptForRelease } from "@tedix/db/queries/artifact-policy/releases";
import { getTediArtifact } from "@tedix/db/queries/cognitive-runtime";
import { getTediRuntimeEventById } from "@tedix/db/queries/tedi-runtime-event-writes";
import { parseOwnedReadObservations } from "@tedix/mcp-shared/read-observation-receipt";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { BaseContext } from "../rpc/orpc";
import { readVerifiedPrivateTextArtifact } from "./artifact-immutable-publication";
import {
	ArtifactReleaseReviewError,
	requireArtifactConversationAccess,
	requireCanonicalHumanOwner,
} from "./artifact-release-access";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "./os-derived-resource-access";

function canonicalContributionClaim(
	payload: unknown,
	artifactId: string,
	completeness: string,
	observations: unknown,
) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload))
		return false;
	const claim = (payload as Record<string, unknown>)
		.artifactContributionReceipt;
	if (!claim || typeof claim !== "object" || Array.isArray(claim)) return false;
	const value = claim as Record<string, unknown>;
	return (
		value.version === 1 &&
		Array.isArray(value.artifactIds) &&
		value.artifactIds.includes(artifactId) &&
		value.completeness === completeness &&
		JSON.stringify(value.observations) === JSON.stringify(observations)
	);
}

export async function getArtifactReleaseSourceState(
	context: BaseContext,
	parent: NonNullable<Awaited<ReturnType<typeof getTediArtifact>>>,
) {
	if (parent.accessClassification !== "runtime_private")
		return {
			status: "unavailable" as const,
			notice: "Only runtime-private artifacts can enter this review.",
		};
	if (parent.accessEnvelope || parent.producerExecutionId) {
		const envelope = parseDerivedAccessEnvelope(parent.accessEnvelope);
		if (!envelope || !parent.producerExecutionId)
			return {
				status: "known_unverifiable" as const,
				notice: "The artifact has an incomplete governed-source binding.",
			};
		const allowed = await authorizeDerivedOutputSources(context, {
			organizationId: parent.organizationId,
			accessEnvelope: envelope,
		});
		if (!allowed)
			return {
				status: "unavailable" as const,
				notice: "A known governed source is not currently available.",
			};
	}
	const receipt = await getArtifactContributionReceiptForRelease(context.db, {
		organizationId: parent.organizationId,
		artifactId: parent.id,
	});
	if (!receipt)
		return {
			status: "known_unverifiable" as const,
			notice: "The artifact has no canonical runtime contribution receipt.",
		};
	if (
		receipt.tediId !== parent.tediId ||
		receipt.conversationId !== parent.conversationId ||
		receipt.runId !== parent.runId ||
		receipt.contentDigest !== parent.contentDigest
	)
		return {
			status: "known_unverifiable" as const,
			notice: "The contribution receipt does not match the immutable artifact.",
		};
	if (receipt.completeness === "unavailable")
		return {
			status: "unavailable" as const,
			notice: "The runtime marked contribution evidence unavailable.",
		};
	if (
		receipt.completeness !== "observed_prefix" ||
		!Array.isArray(receipt.observations)
	)
		return {
			status: "known_unverifiable" as const,
			notice: "Stored contribution evidence is malformed.",
		};
	const parsed = parseOwnedReadObservations(receipt.observations);
	if (parsed.length !== receipt.observations.length)
		return {
			status: "known_unverifiable" as const,
			notice: "Stored contribution evidence is malformed.",
		};
	if (
		(await sha256Hex(new TextEncoder().encode(JSON.stringify(parsed)))) !==
		receipt.observationDigest
	)
		return {
			status: "known_unverifiable" as const,
			notice: "Stored contribution evidence failed its digest check.",
		};
	const producer = await getTediRuntimeEventById(
		context.db,
		{ organizationId: parent.organizationId },
		receipt.producerRuntimeEventId,
	);
	if (
		!producer ||
		producer.organizationId !== parent.organizationId ||
		producer.tediId !== parent.tediId ||
		producer.conversationId !== parent.conversationId ||
		producer.runId !== parent.runId ||
		!(producer.kind === "tool.completed" || producer.kind === "tool.failed") ||
		!canonicalContributionClaim(
			producer.payload,
			parent.id,
			receipt.completeness,
			parsed,
		)
	)
		return {
			status: "known_unverifiable" as const,
			notice:
				"Stored contribution evidence is not bound to its canonical runtime event.",
		};
	if (parsed.length > 0)
		return {
			status: "known_unverifiable" as const,
			notice:
				"Known Docs observations cannot yet be revalidated against an immutable site-source configuration.",
		};
	return {
		status: "unknown_history" as const,
		notice:
			"The observed prefix contains no read receipt, but it is not proof of source-free history.",
	};
}

export async function getArtifactReleaseSourcePreview(
	context: BaseContext,
	input: { tediId: string; sourceArtifactId: string },
) {
	const owner = await requireCanonicalHumanOwner(context);
	const parent = await getTediArtifact(context.db, {
		organizationId: owner.organizationId,
		artifactId: input.sourceArtifactId,
	});
	if (
		!parent ||
		parent.tediId !== input.tediId ||
		!parent.contentDigest ||
		parent.publicationState !== "ready"
	)
		throw new ArtifactReleaseReviewError(
			"not_found",
			"Reviewable source artifact not found",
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
	const body = await readVerifiedPrivateTextArtifact(bucket, parent);
	return {
		parentArtifactId: parent.id,
		parentContentDigest: parent.contentDigest,
		sourceStatus: source.status,
		sourceNotice: source.notice,
		parentPreview: {
			artifactId: parent.id,
			digest: parent.contentDigest,
			text: body.text,
			mimeType: "text/plain; charset=utf-8" as const,
		},
	};
}
