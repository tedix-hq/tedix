import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { WorkItemCommentMention } from "@tedix/api-contract/schemas/work-item-comments";
import { mentionedIds } from "@tedix/api-contract/utils/mentioned-people";
import {
	buildRuntimeRunId,
	buildTediConversationId,
	TURN_START_FAILED_PREFIX,
} from "@tedix/api-contract/utils/runtime-identity";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import {
	isSameCanonicalParty,
	resolveCanonicalWorkParties,
} from "@tedix/db/queries/external-agent-identity/canonical-party";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { shareOwnerEvidenceWithParkedChecks } from "@tedix/db/queries/work-items/check-statements";
import {
	addWorkItemCommentIfAbsent,
	getWorkItemCommentById,
} from "@tedix/db/queries/work-items/comments";
import { workRoutingCommentId } from "@tedix/db/queries/work-items/work-routing";
import { recordWorkConfirmation } from "@tedix/db/queries/work-items/observation-ledger";
import {
	buildWorkMentionRequest,
	deliverTediContextWake,
	workMentionRequestId,
} from "../../../jobs/tedi-context-wake";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { workObservationPrincipal } from "../work-items-principal";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import type { assertWorkItemAccess } from "./access-guards";
import { rethrowWorkControlError } from "./work-item-errors";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export async function recordCommentObservation(
	context: Parameters<typeof workObservationPrincipal>[0],
	workItem: Awaited<ReturnType<typeof assertWorkItemAccess>>,
	input: {
		body: string;
		evidenceRef: string;
		stance: "corroborates" | "contradicts";
	},
) {
	const principal = await workObservationPrincipal(context, workItem.orgId);
	const attempts = await listWorkItemAttempts(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
	});
	const activeAttempt = attempts.data.find((attempt) =>
		["queued", "running", "waiting", "retrying"].includes(attempt.runtimeState),
	);
	// Owners and their owner-host agents are one party. Agreement adds no
	// independent credit; contradiction remains available to correct a claim.
	const externalExecutors = [
		...new Set(
			attempts.data
				.filter((attempt) => attempt.executorType === "external_agent")
				.map((attempt) => attempt.executorId),
		),
	]
		.slice(0, 49)
		.map((id) => ({ type: "external_agent", id }));
	const parties = await resolveCanonicalWorkParties(context.db, {
		organizationId: workItem.orgId,
		parties: [principal, ...externalExecutors],
	});
	const executorRef = (attempt: (typeof attempts.data)[number]) => ({
		type: attempt.executorType,
		id: attempt.executorId,
	});
	const selfCorroboration =
		(activeAttempt &&
			isSameCanonicalParty(parties, executorRef(activeAttempt), principal)) ||
		attempts.data.some(
			(attempt) =>
				parties.has(`external_agent:${attempt.executorId}`) &&
				attempt.executorType === "external_agent" &&
				isSameCanonicalParty(parties, executorRef(attempt), principal),
		);
	if (input.stance === "corroborates" && selfCorroboration) {
		throw createError(
			ErrorCodes.CONFLICT,
			"The active executor cannot corroborate its own Work Item; it may contradict it",
		);
	}
	try {
		const result = await recordWorkConfirmation(context.db, {
			id: crypto.randomUUID(),
			workItemId: workItem.id,
			orgId: workItem.orgId,
			principalType: principal.type,
			principalId: principal.id,
			sessionId: principal.sessionId,
			evidenceRef: input.evidenceRef,
			stance: input.stance,
			body: input.body,
			occurredAt: new Date().toISOString(),
		});
		return result.confirmation;
	} catch (error) {
		rethrowWorkControlError(error);
	}
}

export async function mentionedTedisIn(
	context: BaseContext,
	orgId: string,
	body: string,
	pickedMentions: WorkItemCommentMention[] = [],
) {
	const tedis = (await getTedisByOrganization(context.db, orgId)).filter(
		(tedi) => mayPickWorkspaceTedi(tedi, context.user?.sub),
	);
	const byId = new Map(tedis.map((tedi) => [tedi.id, tedi]));
	const pickedIds = new Set<string>();
	const unpickedText = [];
	let offset = 0;
	for (const { start, end, tediId } of pickedMentions) {
		unpickedText.push(body.slice(offset, start));
		offset = end;
		if (tediId && byId.has(tediId)) pickedIds.add(tediId);
	}
	unpickedText.push(body.slice(offset));
	// Separate the remaining fragments so a name cannot match across a selection.
	const typedIds = mentionedIds(
		unpickedText.join("\uFFFC"),
		tedis
			.filter((tedi) => !pickedIds.has(tedi.id))
			.flatMap((tedi) =>
				[tedi.displayName, tedi.name, tedi.slug]
					.filter((name): name is string => Boolean(name))
					.map((name) => [tedi.id, name] as const),
			),
	);
	return [...pickedIds, ...typedIds].slice(0, 3).map((id) => byId.get(id)!);
}

/** Best effort: the comment is saved either way and the tedi finds it on the item. */
export function wakeMentionedTedi(
	context: BaseContext,
	workItem: { id: string; orgId: string; title: string },
	comment: { id: string; body: string },
	tedi: { id: string; slug: string; name: string },
) {
	if (!context.env.TEDI_SERVICE) return;
	const wake = deliverTediContextWake(context.db, {
		orgId: workItem.orgId,
		tediId: tedi.id,
		request: buildWorkMentionRequest(workItem, comment, tedi, context.env),
		send: (request) => context.env.TEDI_SERVICE!.fetch(request),
	}).catch((error) => {
		console.warn("work comment mention wake failed", {
			workItemId: workItem.id,
			error: error instanceof Error ? error.name : "unknown",
		});
	});
	if (context.waitUntil) context.waitUntil(wake);
}

export function mentionFailureExplanation(
	payload: TediRuntimeEvent["payload"],
) {
	// Runtime diagnostics can include provider data or billing figures. Only
	// publish known explanations on Work and files, where a wider audience can read them.
	const error = typeof payload?.error === "string" ? payload.error : "";
	if (/\bmonthly_credit_limit_reached\b/.test(error))
		return "the organization doesn’t have enough Tedix credits. Ask an owner to add credits in Billing, then mention the tedi again.";
	if (/\btedi_monthly_credit_cap_reached\b/.test(error))
		return "it reached its monthly credit cap. Ask an owner or admin to raise the cap in Billing, then mention the tedi again.";
	if (error.includes(TURN_START_FAILED_PREFIX))
		return "its run couldn’t start. Mention the tedi again to retry.";
	if (payload?.reason === "empty_message")
		return "the model returned no answer. Mention the tedi again to retry.";
	if (payload?.reason === "llm_error")
		return "the model request failed. Mention the tedi again to retry.";
	if (
		payload?.reason === "dispatch_failed" ||
		payload?.reason === "runtime_unavailable"
	)
		return "its run couldn’t start. Mention the tedi again to retry.";
	return "its run stopped early. Mention the tedi again to retry.";
}

/** The turn's answer, or its failure. */
export function isMentionOutcome({ kind, payload }: TediRuntimeEvent) {
	if (kind === "run.failed") return true;
	return (
		kind === "message.completed" &&
		payload?.role === "assistant" &&
		// A failed turn also completes a message; its failure is posted instead.
		payload.status !== "failed" &&
		typeof payload.content === "string" &&
		Boolean(payload.content.trim())
	);
}

/** Post the reply of a mentioned or stewarding tedi, or why there is none. */
export async function recordWorkMentionOutcome(
	context: BaseContext,
	tedi: {
		id: string;
		organizationId: string;
		slug: string | null;
		name: string;
		displayName?: string | null;
	},
	event: TediRuntimeEvent,
) {
	const reply = event.kind === "message.completed";
	const body = event.payload?.content;
	if (!isMentionOutcome(event)) return;
	const { runId, conversationId } = event;
	if (!runId) return;
	const isRun = (turnKey: string) =>
		runId === buildRuntimeRunId({ tediId: tedi.id, surface: "mcp", turnKey });
	const workItemId = conversationId?.match(/(?:^|:)work:([^:]+)$/)?.[1];
	if (!workItemId) return;
	const sessionKey = `work:${workItemId}`;
	if (
		conversationId !== sessionKey &&
		conversationId !==
			buildTediConversationId({
				tediRef: tedi.slug || tedi.id,
				sessionKey,
			})
	)
		return;
	const name = (tedi.displayName || tedi.name).replace(/\s+/g, " ").trim();

	const routingId = workRoutingCommentId(workItemId);
	if (isRun(routingId)) {
		const receipt = await getWorkItemCommentById(context.db, routingId, {
			orgId: tedi.organizationId,
			workItemId,
		});
		if (!receipt) return;
		await addWorkItemCommentIfAbsent(context.db, {
			id: await keyedCommentId(
				receipt.orgId,
				receipt.workItemId,
				`steward-${reply ? "reply" : "failure"}:${runId}`,
			),
			orgId: receipt.orgId,
			workItemId: receipt.workItemId,
			authorType: reply ? "tedi" : "system",
			authorId: reply ? tedi.id : "work-routing",
			recordActivity: true,
			body: reply
				? publicWorkText(String(body)).slice(0, 10000)
				: `${name} couldn’t finish this because ${mentionFailureExplanation(event.payload)}`,
			metadata: {
				source: reply ? "work_steward_reply" : "work_steward_failure",
				tediId: tedi.id,
				runId,
			},
			createdAt: event.createdAt,
		});
		return;
	}
	const commentId = runId
		.split(":")[2]
		?.match(/^work-comment-mention_([a-z0-9-]+)_/i)?.[1];
	if (!commentId || !isRun(workMentionRequestId(commentId, tedi.id))) return;

	const comment = await getWorkItemCommentById(context.db, commentId, {
		orgId: tedi.organizationId,
		workItemId,
	});
	const mentioned = comment?.metadata?.mentionedTediIds;
	if (
		comment?.authorType !== "user" ||
		!Array.isArray(mentioned) ||
		!mentioned.includes(tedi.id)
	)
		return;

	await addWorkItemCommentIfAbsent(context.db, {
		id: await keyedCommentId(
			comment.orgId,
			comment.workItemId,
			reply ? `mention-reply:${runId}` : `mention-failure:${comment.id}`,
		),
		orgId: comment.orgId,
		workItemId: comment.workItemId,
		authorType: reply ? "tedi" : "system",
		authorId: reply ? tedi.id : "work-comment-mention",
		recordActivity: true,
		body: reply
			? publicWorkText(String(body)).slice(0, 10000)
			: `${name} couldn’t answer because ${mentionFailureExplanation(event.payload)}`,
		metadata: {
			source: reply
				? "work_comment_mention_reply"
				: "work_comment_mention_failure",
			commentId,
			tediId: tedi.id,
			runId,
		},
		createdAt: event.createdAt,
	});
}

/** A key names one comment slot on one Work Item; the primary key enforces it. */
export async function keyedCommentId(
	orgId: string,
	workItemId: string,
	key: string,
) {
	const hex = await sha256Hex(
		JSON.stringify(["work-item-comment", orgId, workItemId, key]),
	);
	// Shaped as a version 8 UUID so readers that expect UUID ids accept it.
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * What the organization's owner, an admin or the accountable owner reports
 * on Work with a parked Check becomes evidence that Check judges.
 */
export async function shareOwnerReport(
	context: BaseContext,
	workItem: Awaited<ReturnType<typeof assertWorkItemAccess>>,
	comment: {
		id: string;
		body: string;
		authorId: string | null;
		metadata: Record<string, unknown> | null;
	},
) {
	// The dispatcher's routing notes can carry the owner's user id; they report nothing.
	if (comment.metadata?.source === "tedix-dispatcher") return;
	try {
		const accountable =
			workItem.accountableOwnerType === "user" &&
			workItem.accountableOwnerId === comment.authorId;
		if (!accountable) {
			const member = await verifiedActiveUserMembership(
				context,
				workItem.orgId,
			);
			if (
				member.userId !== comment.authorId ||
				(member.role !== "owner" && member.role !== "admin")
			)
				return;
		}
		await shareOwnerEvidenceWithParkedChecks(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			commentId: comment.id,
			body: publicWorkText(comment.body),
			at: new Date().toISOString(),
		});
	} catch (error) {
		// The comment is saved either way; the Check still reads it on its next run.
		console.warn("work_owner_evidence_share_failed", {
			workItemId: workItem.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
