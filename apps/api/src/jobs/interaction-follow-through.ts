import { coreDb } from "@tedix/db/core-store/scope";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	latestCardChangeRequest,
	listCardRevisions,
} from "@tedix/db/queries/work-items/card-revisions";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	listDueWorkInteractionReviews,
	listUnreviewableInteractionIds,
	recordWorkInteractionReviewWake,
} from "@tedix/db/queries/work-items/interaction-reviews";
import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "./tedi-context-wake";
import { PlatformCronPathError } from "./platform-cron-receipts";
import { cardOwningTedi } from "../services/card-revisions";
import { recheckDecisionAction } from "../services/decision-action-recheck";

function interactionReviewPrompt(requestId: string, version: number): string {
	return `You own an unanswered Needs-you ask. Read Interaction ${requestId} (observed version ${version}) and its current Work/source now. If already answered, act on the exact answer within existing authority and post a review_work_interaction continued receipt naming its responseId and an owner tool.completed event evidenceId. Otherwise re-check whether the ask is still needed: use review_work_interaction to close it with a note or reask once with a note. A second unanswered review may close, never nudge again. Do not create another ask or send a separate channel nudge. No new authority is granted.`;
}

function withdrawnQuestionPrompt(row: {
	id: string;
	workItemId: string | null;
}) {
	return `Your question ${row.id} to a person was withdrawn before they answered, so no answer will come. Stop waiting for it.${row.workItemId ? ` The note on Work Item ${row.workItemId} says why.` : ""} Read the current Work and sources. If the decision is still needed, create a new question whose metadata.decisionSources records the versions you read. This wake grants no new authority.`;
}

/**
 * Runs on the two-minute platform tick under its own
 * `interaction-review-dispatch` receipt, separate from the pure-D1 lease sweep
 * it used to share. Remote wakes are isolated per due interaction: a failed
 * tedi wake or recheck is counted and skipped — the row stays due and keeps
 * the same idempotency key for the next tick — so one wedged owner can no
 * longer starve the rest of the page or take down the lease receipt. The
 * failures then surface in one `PlatformCronPathError` so this path's receipt
 * records both the partial counts and the per-candidate diagnostics.
 *
 * `retire` receives claimed ids that are done: a withdrawn question whose asker
 * was told, or one that can never be reviewed as it stands (closed, expired,
 * finished Work, inactive owner). Releasing those for the
 * next tick kept hundreds of timers due forever.
 */
export async function dispatchInteractionReviews(
	env: CloudflareEnv,
	scheduledTime: number,
	dueIds?: string[],
	retire?: (ids: string[]) => void,
) {
	const db = coreDb(env);
	const now = new Date(scheduledTime).toISOString();
	let reviews = 0;
	let deferred = 0;
	const failures: unknown[] = [];
	const due = await listDueWorkInteractionReviews(db, now, dueIds);
	if (dueIds && retire) {
		const listed = new Set(due.map((row) => row.id));
		const unreviewable = await listUnreviewableInteractionIds(
			db,
			now,
			dueIds.filter((id) => !listed.has(id)),
		);
		if (unreviewable.length) retire(unreviewable);
	}
	for (const row of due) {
		try {
			if (
				row.status === "resolved" &&
				(await recheckDecisionAction(db, row, now))
			) {
				await recordWorkInteractionReviewWake(db, row, now, null);
				continue;
			}
			const rawFollow = row.metadata.followThrough;
			const follow =
				rawFollow && typeof rawFollow === "object" && !Array.isArray(rawFollow)
					? rawFollow
					: {};
			const key =
				row.status === "resolved"
					? `interaction-continuation:${row.id}:${row.version}:${follow.continuationWakeAt ?? "first"}`
					: row.status === "expired"
						? `interaction-withdrawn:${row.id}`
						: `interaction-review:${row.id}:${row.version}`;
			const change =
				row.status === "open"
					? await latestCardChangeRequest(db, row.orgId, row.id)
					: null;
			const revisions = change
				? await listCardRevisions(db, row.orgId, row.id)
				: [];
			const pendingChange =
				change &&
				!revisions.some((revision) => revision.responseId === change.id);
			const prompt = pendingChange
				? `${change.body}\nChange request responseId=${change.id}. Read cardHistory and the current request version before calling workInteractions.reviseCard. Keep the same card; never approve or execute it.`
				: row.status === "resolved"
					? `Your Needs-you ask ${row.id} was answered, but has no verified continuation receipt. Read its exact latest answer and current Work/source; act within existing authority, then post review_work_interaction(action: continued, responseId, evidenceId, note). Use an owner tool.completed event or your exact-session succeeded Work Attempt after the answer as evidence. Do not re-ask the human or send another status message. This wake grants no new authority.`
					: row.status === "expired"
						? withdrawnQuestionPrompt(row)
						: interactionReviewPrompt(row.id, row.version);
			let runId: string | null = null;
			// A withdrawal is news for the agent that asked, whoever owns the Work.
			const ownerTediId =
				row.status !== "expired"
					? await cardOwningTedi({ db }, row)
					: row.creatorType === "tedi"
						? row.creatorId
						: null;
			if (ownerTediId) {
				const tedi = await getTediByIdForOrganization(
					db,
					ownerTediId,
					row.orgId,
				);
				if (!tedi || tedi.status !== "active") {
					retire?.([row.id]);
					continue;
				}
				if (!env.TEDI_SERVICE) {
					deferred++;
					continue;
				}
				const accepted = await deliverTediContextWake(db, {
					orgId: row.orgId,
					tediId: tedi.id,
					request: buildTediContextWakeRequest(tedi.slug, env, {
						session_key:
							typeof row.metadata.sessionId === "string"
								? row.metadata.sessionId
								: `interaction-review:${row.id}`,
						client_request_id: key,
						text: prompt,
						metadata: { source: "interaction_review", requestId: row.id },
					}),
					send: (request) => env.TEDI_SERVICE.fetch(request),
				});
				runId = accepted.runId;
			} else if (row.creatorType === "external_agent") {
				// Existing directed inbox + host hooks retain the exact owner session.
				// A read-only hook is not an idle-host wake or an executed continuation.
				// One reminder per answered ask: the id ignores the changing wake time,
				// so later ticks find it (open, answered or closed) and add nothing.
				const id = await reviewInboxId(
					row.status === "resolved"
						? `interaction-continuation:${row.id}`
						: key,
				);
				if (
					!(await getWorkInteraction(db, {
						orgId: row.orgId,
						interactionId: id,
					}))
				)
					await createWorkInteraction(db, {
						id,
						orgId: row.orgId,
						workItemId: row.workItemId,
						caseId: row.caseId,
						projectId: row.projectId,
						kind: "question",
						subject:
							row.status === "expired"
								? "Your question was withdrawn"
								: "Review your unanswered ask",
						prompt,
						creator: { type: "system", id: "tedix" },
						targetType: "external_agent",
						targetId: row.creatorId,
						metadata: {
							sessionId: row.creatorExternalSessionKey,
							reviewRequestId: row.id,
						},
						expiresAt: new Date(scheduledTime + 3 * 86_400_000).toISOString(),
						now,
					});
			}
			// An expired question takes no more writes; ending its timer is the receipt.
			if (row.status === "expired") retire?.([row.id]);
			else await recordWorkInteractionReviewWake(db, row, now, runId);
			reviews++;
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length)
		throw new PlatformCronPathError(
			failures,
			"Interaction review dispatch failed",
			{
				interactionReviews: reviews,
				interactionReviewFailures: failures.length,
				...(deferred ? { deferred } : {}),
			},
		);
	return { interactionReviews: reviews, ...(deferred ? { deferred } : {}) };
}

async function reviewInboxId(key: string): Promise<string> {
	const bytes = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`owner-inbox:${key}`),
		),
	);
	const hex = [...bytes.slice(0, 16)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
