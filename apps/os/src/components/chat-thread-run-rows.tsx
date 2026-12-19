import { isHomeRouteRetryable } from "@tedix/api-contract/utils/home-route-retry";
import { Button } from "@/components/kumo/button";
import { ApprovalCard } from "@/components/chat-approval-card";
import {
	type offeredWorkflowFromRuns,
	WorkflowOfferCard,
	RunControls,
} from "@/components/chat-cards";
import { plainRuntimeLabel } from "@/lib/delegation-activity-labels";
import { RunningIndicator } from "@/components/chat-message-parts";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";
import { shouldShowRunningIndicator } from "@/components/chat-polling";
import type { useChatApprovals } from "./use-chat-approvals";
import type { useChatRunControls } from "./use-chat-run-controls";

/** Rows that ask the person to act on the current run: approvals, the
 * workflow offer, the running line, retry, and queued steering messages. */
export function ChatThreadRunRows({
	approvals,
	runControls,
	offeredWorkflow,
	canStartWorkflow,
	showRunning,
	overlayCount,
	sendPending,
	startSend,
}: {
	approvals: ReturnType<typeof useChatApprovals>;
	runControls: ReturnType<typeof useChatRunControls>;
	offeredWorkflow: ReturnType<typeof offeredWorkflowFromRuns>;
	canStartWorkflow: boolean;
	showRunning: boolean;
	overlayCount: number;
	sendPending: boolean;
	startSend: (content: string, offeredWorkflowSlug?: string) => Promise<void>;
}) {
	const { approvalCards, respondApproval, alwaysApprove, approvalError } =
		approvals;
	const {
		pendingRun,
		cancelRun,
		retryRun,
		queuedSteering,
		steeringRunId,
		steeringTargetId,
		withdrawSteering,
	} = runControls;
	return (
		<>
			{approvalCards.map((card) => (
				<ApprovalCard
					key={card.approvalId}
					approval={card}
					resolving={
						respondApproval.isPending &&
						respondApproval.variables?.runId === card.runId
					}
					onResolve={(_, decision, delegateRecommendation) =>
						respondApproval.mutate({
							runId: card.runId,
							decision,
							delegateRecommendation,
						})
					}
					onAlwaysApprove={alwaysApprove}
				/>
			))}
			{approvalError ? (
				<li>
					<ChatErrorLine
						message="Couldn't record your decision. The request is still waiting; try again."
						category={chatErrorCategory(approvalError)}
						referenceId={chatErrorReference(approvalError)}
					/>
				</li>
			) : null}
			{offeredWorkflow && !showRunning ? (
				<WorkflowOfferCard
					key={offeredWorkflow.runId}
					slug={offeredWorkflow.slug}
					canStart={canStartWorkflow}
					starting={sendPending}
					onStart={() =>
						void startSend(
							`Start the ${offeredWorkflow.slug} workflow`,
							offeredWorkflow.slug,
						)
					}
				/>
			) : null}
			{shouldShowRunningIndicator({ showRunning, overlayCount }) ? (
				<RunningIndicator
					label={
						plainRuntimeLabel(pendingRun?.progress?.label) ??
						plainRuntimeLabel(pendingRun?.progress?.detail)
					}
				/>
			) : null}
			{/* Retry sits under the line it acts on; Stop is the
			    composer's send slot. */}
			{pendingRun?.status === "failed" ? (
				<li className="flex w-full justify-start">
					<RunControls
						status={pendingRun.status}
						delegated={pendingRun.delegatedTediId != null}
						routeRetryable={isHomeRouteRetryable(pendingRun)}
						pending={cancelRun.isPending || retryRun.isPending}
						onRetry={() => retryRun.mutate({ runId: pendingRun.id })}
					/>
				</li>
			) : null}
			{queuedSteering.map((message) => (
				<li
					key={`steering:${message.id}`}
					className="ml-auto max-w-full whitespace-pre-wrap break-words rounded-lg bg-kumo-tint p-3 type-tedix-body"
					data-steering-status="queued"
				>
					{message.content}
					<div className="mt-1 text-kumo-subtle type-tedix-caption">
						Queued · waiting for the run
					</div>
				</li>
			))}
			{queuedSteering.length > 0 && !steeringRunId && steeringTargetId ? (
				<li>
					<Button
						variant="secondary"
						size="sm"
						loading={withdrawSteering.isPending}
						onClick={() => withdrawSteering.mutate({ runId: steeringTargetId })}
					>
						Return queued messages to draft
					</Button>
				</li>
			) : null}
			{retryRun.error ? (
				<li>
					<ChatErrorLine
						message="Couldn't start the retry."
						category={chatErrorCategory(retryRun.error)}
						referenceId={chatErrorReference(retryRun.error)}
					/>
				</li>
			) : null}
		</>
	);
}
