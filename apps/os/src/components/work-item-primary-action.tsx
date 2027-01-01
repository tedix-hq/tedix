import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import {
	awaitsHumanTaskOperator,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import type { osApi } from "@/lib/api";
import { isLiveAttempt } from "@/lib/work-check-state";
import { WorkHumanHandIn } from "./work-human-hand-in";
import { WorkItemCompletion } from "./work-item-status";
import { StartReopenedTask } from "./work-start-reopened";

export function workItemPrimaryAction(
	workDetail: GetWorkItemResult,
	latestAttempt:
		| Awaited<ReturnType<typeof osApi.workItems.listAttempts>>["data"][number]
		| undefined,
	attemptsReady: boolean,
	mayDecide: boolean,
) {
	const item = workDetail.workItem;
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
	const awaitsApproval =
		(Boolean(item.handedInAt) && item.reviewPolicy === "approval") ||
		awaitsHumanTaskOperator(item);
	// Agents complete landed Work through its Check; a person completes a Check
	// only when no run is live. Work handed in for a person's approval always
	// offers that person the approval.
	const agentsComplete =
		!isCheckItem &&
		!awaitsApproval &&
		(latestAttempt?.outcome === "landed_unverified" ||
			workCompletionNeedsCheckNote(item));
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
				key={awaitsApproval ? `${item.id}:${item.version}` : item.id}
				itemId={item.id}
				requiresNote={workCompletionNeedsCheckNote(item)}
				handInVersion={awaitsApproval ? item.version : undefined}
				earlierAnswer={earlierAnswer}
			/>
		) : null;
	return { primaryAction, earlierAnswer };
}
