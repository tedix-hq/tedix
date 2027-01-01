import type { DbClient } from "@tedix/db/client";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import {
	latestAttempt,
	type PublicationRequest,
	readRunnerHandoff,
} from "./authority";
import type { Publication } from "./publish";

/** The record every publication, and every refusal, leaves on the Work. */
export function publicationRecord(
	input: PublicationRequest,
	result: Publication,
	at: string,
): string {
	const checks = result.checks.length
		? result.checks.map((check) => `${check.name}: ${check.result}`).join("; ")
		: "none ran";
	return result.published
		? `Published from the cloud to main: ${result.commits.join(", ")} (saved as ${result.savedSha}). Checks: ${checks}. Attempt ${input.attemptId}, ${at}.`
		: `The cloud publisher did not publish: ${result.reason} Checks: ${checks}. Attempt ${input.attemptId}, ${at}. The saved commit stays on this Work Item for a Mac runner.`;
}

/** Safe to repeat: the comment has a fixed id and a settled Attempt is left alone. */
export async function settlePublication(
	db: DbClient,
	input: PublicationRequest,
	result: Publication,
	at: string,
): Promise<void> {
	await addWorkItemCommentIfAbsent(db, {
		id: `cloud-publication:${input.attemptId}`,
		workItemId: input.workItemId,
		orgId: input.organizationId,
		authorType: "system",
		authorId: "cloud-publisher",
		body: publicationRecord(input, result, at),
		metadata: {
			source: "cloud-publication",
			attemptId: input.attemptId,
			published: result.published,
			...(result.published && { commits: result.commits }),
			checks: result.checks.map((check) => ({ ...check })),
			at,
		},
		createdAt: at,
		recordActivity: true,
	});
	const attempt = await latestAttempt(db, input);
	if (!attempt) return;
	const settle = {
		orgId: input.organizationId,
		workItemId: input.workItemId,
		attemptId: input.attemptId,
		executor: { type: "tedi" as const, id: input.tediId },
		...(attempt.executorSessionId && {
			sessionId: attempt.executorSessionId,
		}),
		...(attempt.externalSessionKey && {
			externalSessionKey: attempt.externalSessionKey,
		}),
		settledAt: at,
	};
	if (result.published) {
		await settleWorkItemAttempt(db, {
			...settle,
			outcome: "succeeded",
			summary: publicationRecord(input, result, at),
			tediCommit: { state: "published", commits: result.commits },
			cloudPublished: true,
		});
		return;
	}
	const handoff = await readRunnerHandoff(db, input);
	await settleWorkItemAttempt(db, {
		...settle,
		...(handoff
			? {
					outcome: "cancelled" as const,
					summary: "Saved commit handed over to the Mac runner queue.",
					cloudPushHandoff: handoff,
				}
			: {
					outcome: "failed" as const,
					summary:
						"The commit is saved on this Work Item but is not on main, so the Work stays open.",
				}),
	});
}
