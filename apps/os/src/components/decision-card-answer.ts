import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { useQueryClient } from "@tanstack/react-query";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	workAttentionQueryFilter,
	workSchedulerQueryOptions,
} from "@/lib/query-options/work-operations";
import { connectorApproval } from "@/lib/interaction-card-kind";
import { decisionEnvelope } from "@/lib/decision-deck";
import type { DecisionCardFeedback } from "@/components/decision-card-types";
import {
	draftAnswerMetadata,
	type InteractionReplyDraft,
} from "@/components/work-interaction-draft";
import { offeredChoices } from "@/components/decision-card-choices";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import type * as z from "zod";

type InteractionRequest = z.infer<
	typeof WorkInteractionInboxRowSchema
>["request"];

export function decisionAnswerInput({
	request,
	draft,
	requestId,
	feedback,
	shownAt,
}: {
	request: InteractionRequest;
	draft: InteractionReplyDraft | null;
	requestId: string;
	feedback: DecisionCardFeedback;
	shownAt: number;
}) {
	if (request.metadata.recommendationWorkspaceId !== undefined)
		return {
			requestId,
			expectedRequestVersion: request.version,
			responseKind: "answer" as const,
			body: feedback.body.trim(),
			resolvesRequest: true,
			metadata: {
				cardAction: feedback.action,
				decisionChoice: feedback.action === "yes" ? "approve" : "reject",
			},
		};
	if (request.kind === "coordination" && feedback.action === "received")
		return {
			requestId,
			expectedRequestVersion: request.version,
			responseKind: "coordination_update" as const,
			body: feedback.body,
			resolvesRequest: true,
			metadata: { delivery: "none" },
		};
	const proposal = request.kind === "handoff";
	const replyHandoff =
		proposal && !WorkProposalMetadataSchema.safeParse(request.metadata).success;
	const deferred = proposal && feedback.action === "not-now";
	const offered = offeredChoices.parse(request.metadata ?? {});
	const lane =
		request.kind === "question" &&
		Boolean(offered.laneHandoff ?? offered.followThrough?.laneHandoff);
	const option = offered.decisionCard?.options.find(
		(choice) => choice.id === feedback.action,
	);
	const approval = connectorApproval(request.metadata);
	const body = approval
		? `${feedback.action === "approve" ? "Approve" : "Do not approve"} ${approval.operation} for ${approval.target}.`
		: lane
			? feedback.action === "done"
				? "Done."
				: "Snoozed for one day."
			: proposal
				? feedback.action === "start"
					? replyHandoff
						? "Yes."
						: "Yes, start."
					: deferred
						? "Not now."
						: replyHandoff
							? "No."
							: "Never suggest this again."
				: feedback.signal === "rejected"
					? "No / Not needed."
					: (option?.body ?? option?.label ?? feedback.body);
	return {
		requestId,
		expectedRequestVersion: request.version,
		responseKind: proposal
			? feedback.action === "start"
				? ("handoff_accepted" as const)
				: ("handoff_declined" as const)
			: request.kind === "input"
				? ("input_provided" as const)
				: request.kind === "coordination"
					? ("coordination_update" as const)
					: ("answer" as const),
		body,
		resolvesRequest: !deferred && !(lane && feedback.action === "snooze"),
		...(feedback.reviewedChangesThrough
			? { reviewedChangesThrough: feedback.reviewedChangesThrough }
			: {}),
		metadata: {
			elapsedMs: Date.now() - shownAt,
			cardAction: feedback.action,
			decisionClass:
				decisionEnvelope(request.metadata)?.classId ??
				(typeof request.metadata?.decisionClass === "string"
					? request.metadata.decisionClass
					: request.kind),
			decisionChoice:
				deferred || feedback.action === "snooze"
					? "later"
					: feedback.signal === "rejected"
						? "reject"
						: feedback.signal === "edited"
							? "change"
							: "approve",
			...(feedback.signal === "edited" ? { editedBody: body } : {}),
			...(lane ? { laneAction: feedback.action } : {}),
			feedbackSignal:
				feedback.signal === "rejected"
					? "rejected"
					: draft
						? body === draft.body
							? "approve-as-is"
							: "edited"
						: feedback.signal,
			...(feedback.reason ? { feedbackReason: feedback.reason } : {}),
			...(feedback.feedback ? { feedbackText: feedback.feedback } : {}),
			...(feedback.originalBody ? { originalBody: feedback.originalBody } : {}),
			...(draft && feedback.signal !== "rejected"
				? draftAnswerMetadata(draft, body)
				: {}),
			source: "os-decision-card",
		},
	};
}

export function useRefreshDecisionLists() {
	const client = useQueryClient();
	return () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: osQuery.workInteractions.key({ type: "query" }),
			}),
			client.invalidateQueries({ queryKey: osQuery.learningFeedback.key() }),
			client.invalidateQueries({
				queryKey: workSchedulerQueryOptions().queryKey,
			}),
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
			client.invalidateQueries(workAttentionQueryFilter(), {
				cancelRefetch: false,
			}),
			client.invalidateQueries({
				queryKey: osQueryKeys.agentSessionRequests(),
			}),
		]);
}
