import { liveObservationSha } from "@tedix/api-contract/utils/live-observation";
import { reviewVerdictOf } from "@tedix/db/queries/work-items/check-statements";
import {
	liveReviewOpening,
	liveReviewReceiptOf,
	liveReviewRepository,
	recordLiveReviewRevision,
} from "@tedix/db/queries/work-items/deploy-blocks";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../rpc/orpc";
import { readTedixDeployment } from "./deployed-revisions";
import { containedBlockerCommits } from "./repository-observer-deploy";

/**
 * A Check can finish before Ship reports the release it looked at. When no
 * receipt covers the revision it names, read the surface once and record that
 * revision only if it is what the surface serves. The hand-in then judges the
 * recorded history, never the SHA in the verdict.
 */
export async function recordRevisionServedAtHandIn(
	context: BaseContext,
	check: WorkItem,
	startedAt: string,
	laneResult: unknown,
) {
	const surface = check.metadata?.liveReviewSurface;
	const version = check.metadata?.liveReviewVersion;
	if (typeof surface !== "string" || typeof version !== "string") return;
	const verdict = reviewVerdictOf(laneResult, version);
	const sha = verdict && liveObservationSha(verdict.evidence);
	const repository = liveReviewRepository(check.metadata, surface);
	if (
		!sha ||
		!repository ||
		!liveReviewOpening(check.metadata, surface, startedAt) ||
		liveReviewReceiptOf(check.metadata, { surface, sha, startedAt })
	)
		return;
	const deployment = await readTedixDeployment(context.env);
	if (deployment.surfaces.find((row) => row.surface === surface)?.sha !== sha)
		return;
	await recordLiveReviewRevision(context.db, {
		orgId: check.orgId,
		workItemId: check.id,
		surface,
		repository,
		sha,
		at: deployment.readAt,
		liveCommits: await containedBlockerCommits(
			context,
			check.orgId,
			{ repository },
			sha,
			version.match(/\b[a-f0-9]{40}\b/g) ?? [],
		),
	});
}
