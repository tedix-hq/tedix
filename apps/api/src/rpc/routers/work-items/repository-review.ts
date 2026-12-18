import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs } from "./work-authorization";
import {
	readWorkRepositoryReview,
	RepositoryReviewUnavailable,
} from "../../../services/work-repository-review";

type ReviewArgs = Parameters<
	Parameters<typeof authOs.reviewAttemptRepository.handler>[0]
>[0];

export async function reviewAttemptRepository({ input, context }: ReviewArgs) {
	const work = await assertWorkItemAccess(context, input.id);
	await requireOwnerAdminWorkItemAuthor(
		context,
		work.orgId,
		"Raw repository review",
	);
	if (!userHoldsPermission(context, "secrets:manage"))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Raw repository review requires secrets management authority",
		);
	const attempt = await getRecordedWorkItemAttempt(context.db, {
		orgId: work.orgId,
		workItemId: work.id,
		attemptId: input.attemptId,
	});
	if (!attempt) throw createError(ErrorCodes.NOT_FOUND, "Attempt not found");
	try {
		return await readWorkRepositoryReview({
			artifacts: context.env.ARTIFACTS,
			attempt,
			input,
		});
	} catch (error) {
		if (error instanceof RepositoryReviewUnavailable)
			throw createError(ErrorCodes.CONFLICT, error.message);
		console.error("[work.repository_review] read failed", {
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Repository review is unavailable",
		);
	}
}

export const reviewAttemptRepositoryProcedure = authOs.reviewAttemptRepository
	.use(AUTHZ.osRead)
	.use(AUTHZ.objectiveRead)
	.handler(reviewAttemptRepository);
