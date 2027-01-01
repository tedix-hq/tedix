import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import {
	awaitsHumanTaskOperator,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import type { osApi } from "@/lib/api";
import { isLiveAttempt } from "@/lib/work-check-state";
import { useWorkCompletion } from "@/lib/use-work-completion";
import { errorMessage } from "@/lib/orpc-error";
import { OS_COPY } from "@/shared/os-copy";
import { Text } from "@/components/kumo/text";
import { WorkHumanHandIn } from "./work-human-hand-in";
import { WorkItemCompletion } from "./work-item-status";
import { StartReopenedTask } from "./work-start-reopened";

export function useWorkItemPrimaryAction(
	workDetail: GetWorkItemResult | undefined,
	latestAttempt:
		| Awaited<ReturnType<typeof osApi.workItems.listAttempts>>["data"][number]
		| undefined,
	attemptsReady: boolean,
	mayDecide: boolean,
	enabled = true,
) {
	const item = workDetail?.workItem;
	const completion = useWorkCompletion(item, enabled);
	if (!workDetail || !item)
		return { primaryAction: null, earlierAnswer: false };
	const canComplete =
		item.disposition === "accepted" && workDetail.canComplete === true;
	const hasActiveAttempt = isLiveAttempt(latestAttempt);
	const earlierAnswer =
		item.disposition === "accepted" &&
		!item.handedInAt &&
		latestAttempt?.executorType === "tedi" &&
		(latestAttempt.metadata?.answerForEarlierTaskText === true ||
			workDetail.comments.some(
				(comment) =>
					comment.authorType === "tedi" &&
					comment.authorId === latestAttempt.executorId &&
					comment.metadata?.childRunId === latestAttempt.runId &&
					comment.metadata?.answerForEarlierTaskText === true,
			));
	const isCheckItem = item.metadata?.reviewStep === "check";
	const needsNote = workCompletionNeedsCheckNote(item);
	const awaitsApproval =
		(Boolean(item.handedInAt) && item.reviewPolicy === "approval") ||
		awaitsHumanTaskOperator(item);
	// Agents complete landed Work through its Check; a person completes a Check
	// only when no run is live. Work handed in for a person's approval always
	// offers that person the approval.
	const agentsComplete =
		!isCheckItem &&
		!awaitsApproval &&
		(latestAttempt?.outcome === "landed_unverified" || needsNote);
	const primaryAction =
		mayDecide && item.disposition === "accepted" && isReopenedHold(item) ? (
			<StartReopenedTask key={`${item.id}:${item.version}`} item={item} />
		) : workDetail.canHandIn && attemptsReady && !hasActiveAttempt ? (
			<WorkHumanHandIn
				key={`${item.id}:${item.version}`}
				id={item.id}
				version={item.version}
			/>
		) : canComplete &&
		  !hasActiveAttempt &&
		  (!agentsComplete || earlierAnswer) ? (
			<WorkItemCompletion
				key={`${item.id}:${item.version}`}
				itemId={item.id}
				requiresNote={needsNote}
				disabled={completion.waiting || completion.pending}
				handInVersion={awaitsApproval ? item.version : undefined}
				earlierAnswer={earlierAnswer}
				queue={
					!awaitsApproval && !earlierAnswer && !item.handedInAt && !needsNote
						? () => completion.queue(item.version)
						: undefined
				}
			/>
		) : null;
	return {
		earlierAnswer,
		primaryAction: (
			<>
				{completion.waiting && item.disposition !== "completed" ? (
					<Text as="p" role="caption" tone="secondary" aria-live="polite">
						{OS_COPY.work.completeQueued}
					</Text>
				) : completion.pending ? (
					<Text as="p" role="caption" tone="secondary" aria-live="polite">
						{OS_COPY.work.completing}
					</Text>
				) : null}
				{completion.error && item.disposition !== "completed" ? (
					<Text as="p" role="caption" tone="error">
						<span role="alert">{errorMessage(completion.error)}</span>
					</Text>
				) : null}
				{primaryAction}
			</>
		),
	};
}
