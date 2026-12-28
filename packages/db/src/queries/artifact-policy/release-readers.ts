import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { artifactRedactionCandidates } from "../../schema-pg/tables/platform";
import { tediArtifactContributionReceipts } from "../../schema-pg/tables/tedis";
import type { ArtifactRedactionCandidateRow } from "../../schema/artifact-releases";

export async function getArtifactRedactionCandidate(
	db: DbQueryClient,
	input: {
		organizationId: string;
		candidateId?: string;
		childArtifactId?: string;
	},
): Promise<ArtifactRedactionCandidateRow | null> {
	const identity = input.candidateId
		? eq(artifactRedactionCandidates.id, input.candidateId)
		: input.childArtifactId
			? eq(artifactRedactionCandidates.childArtifactId, input.childArtifactId)
			: undefined;
	if (!identity) return null;
	const [row] = await db
		.select()
		.from(artifactRedactionCandidates)
		.where(
			and(
				eq(artifactRedactionCandidates.organizationId, input.organizationId),
				identity,
			),
		)
		.limit(1);
	return row ?? null;
}

export async function getArtifactContributionReceiptForRelease(
	db: DbQueryClient,
	input: { organizationId: string; artifactId: string },
) {
	const [row] = await db
		.select()
		.from(tediArtifactContributionReceipts)
		.where(
			and(
				eq(
					tediArtifactContributionReceipts.organizationId,
					input.organizationId,
				),
				eq(tediArtifactContributionReceipts.artifactId, input.artifactId),
			),
		)
		.limit(1);
	return row ?? null;
}
