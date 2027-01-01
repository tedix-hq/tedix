import { germanCopy } from "@/shared/os-copy-de";
import type { UseQueryResult } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import {
	workCreditStop,
	workPlanStop,
	isWorkDispatchFailure,
} from "@tedix/api-contract/utils/work-credit-stop";
import {
	WorkCreditStop,
	WorkDispatchRetry,
	WorkPlanStop,
} from "./work-credit-stop";
import { tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import { chatTaskResultOutputId } from "@tedix/api-contract/schemas/work-item-detail";
import type {
	GetWorkItemResult,
	ListWorkItemAttemptsResult,
} from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkProposalVerdictState } from "@tedix/api-contract/schemas/work-proposal-triage";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	LocalTaskApproval,
	useLocalTaskChat,
} from "@/components/local-task-chat";
import { isLocalSession } from "@/lib/local-inference";
import { workExecutorAgents } from "@tedix/api-contract/utils/work-executor-label";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { skillRunFailureAlert } from "@/lib/skill-run-failure-alert";
import { plainWorkText, type WorkChecklistUpdate } from "@/lib/work-detail";
import { isLiveAttempt } from "@/lib/work-check-state";
import {
	nobodyChosen,
	type PrincipalNames,
	workDoerName,
} from "@/lib/work-display";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { OS_COPY } from "@/shared/os-copy";
import { WorkExecutorChoice } from "./work-executor-choice";
import { WorkRecordedOutcome } from "./work-item-attempts";
import { WorkItemDescription } from "./work-item-description";
import { WorkItemEscalatedReviewDecision } from "./work-item-escalated-review";
import { WorkItemRulesSection } from "./work-item-rules-section";
import { TaskFilesSection } from "./task-files";
import { WorkItemSources } from "./work-item-sources";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { WorkItemSpecificationEditor } from "./work-item-specification-editor";
import {
	WorkItemApprovalRequest,
	WorkItemCheckLine,
	WorkItemLaneRetry,
	WorkItemRunLimit,
	WorkItemStatusSummary,
} from "./work-item-status";
import {
	ReverseWorkProposalVerdict,
	WorkProposalVerdictDetails,
} from "./work-proposal-verdict";
import { WorkRequestCheck } from "./work-request-check";
import { RepeatRuns } from "./repeat-runs";
import { RepeatTaskDialog } from "./repeat-task-dialog";
import { notReadyReason } from "./work-wait-reasons";

const NewTaskDialog = lazy(() =>
	import("./new-task-dialog").then((module) => ({
		default: module.NewTaskDialog,
	})),
);

/**
 * Why the tedi doing this task could not answer the newest comment. The same
 * line stands under Activity; here it replaces "Waiting for … to start". A
 * later comment from anyone but Tedix itself means someone has moved on.
 */
export function unansweredMention(
	item: Pick<GetWorkItemResult["workItem"], "executorType" | "executorId">,
	comments: GetWorkItemResult["comments"],
): string | undefined {
	const last = comments.findLast(
		(comment) =>
			comment.authorType !== "system" ||
			comment.metadata?.source === "work_comment_mention_failure",
	);
	return last?.authorType === "system" &&
		item.executorType === "tedi" &&
		last.metadata?.tediId === item.executorId
		? last.body
		: undefined;
}

/** A finished task stays finished; what is still missing becomes a new one. */
function FollowUpTask({ item }: { item: GetWorkItemResult["workItem"] }) {
	const [open, setOpen] = useState(false);
	const title = plainWorkText(item.title);
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
			<Text as="p" tone="secondary">
				Is something missing or wrong?
			</Text>
			<Button size="sm" variant="outline" onClick={() => setOpen(true)}>
				Make a follow-up task
			</Button>
			{open ? (
				<Suspense fallback={null}>
					<NewTaskDialog
						projectId={item.projectId ?? undefined}
						initialTitle={`Follow-up: ${title}`.slice(0, 500)}
						initialDescription={`\n\nThis follows [an earlier task](/work/items/${item.id}), which is finished.`}
						followsTaskId={item.id}
						onClose={() => setOpen(false)}
					/>
				</Suspense>
			) : null}
		</div>
	);
}

export function WorkItemOverview({
	humanStepShown,
	changes,
	handIn,
	detail,
	principalNames,
	readiness,
	proposalVerdict,
	latestAttempts,
	earlierAnswer,
	checklistUpdates,
}: {
	humanStepShown: boolean;
	/** The remark a reviewer left when sending the task back. */
	changes?: string;
	/** What a person handed in. */
	handIn?: { by: string; note?: string };
	detail: GetWorkItemResult;
	principalNames: PrincipalNames;
	readiness:
		| Awaited<ReturnType<typeof osApi.workItems.getReadiness>>
		| undefined;
	proposalVerdict: WorkProposalVerdictState | null | undefined;
	latestAttempts: UseQueryResult<ListWorkItemAttemptsResult>;
	earlierAnswer?: boolean;
	checklistUpdates: readonly WorkChecklistUpdate[];
}) {
	const role = useOsOperationalContext().data?.authority?.role;
	const item = detail.workItem;
	const resultOutputId = chatTaskResultOutputId(item);
	const failure = skillRunFailureAlert(item);
	const unanswered = unansweredMention(item, detail.comments);
	const latestAttempt = latestAttempts.data?.data[0];
	const isCheck = item.metadata?.reviewStep === "check";
	const handedIn = item.disposition === "accepted" && Boolean(item.handedInAt);
	const resultAttempt = handedIn
		? latestAttempts.data?.data.find(
				(attempt) => attempt.id === item.handedInAttemptId,
			)
		: latestAttempt;
	// On this Mac the app starts the task; there is no other computer to wait for.
	const unchosen = nobodyChosen(item);
	const localWorker =
		isLocalSession() && item.executorType === "external_agent" && !unchosen
			? workExecutorAgents(item.executorId!)
			: undefined;
	const localChat = useLocalTaskChat(latestAttempt);
	const planStop = workPlanStop(latestAttempt);
	const creditStop = workCreditStop(latestAttempt);
	const setAsideWait =
		creditStop === "credits_set_aside" && readiness && !readiness.ready
			? notReadyReason(readiness, undefined)
			: undefined;
	const tediName =
		item.executorType === "tedi"
			? (workDoerName(item, principalNames, latestAttempt) ?? "Tedi")
			: undefined;
	const pausedRepeat =
		item.disposition === "accepted" &&
		!item.handedInAt &&
		tediRepeat(item)?.paused === true &&
		!latestAttempts.data?.data.some(isLiveAttempt);
	const canRestart =
		readiness?.ready &&
		!creditStop &&
		item.executorType === "tedi" &&
		latestAttempt?.executorType === "tedi" &&
		latestAttempt.executorId === item.executorId &&
		(item.sourceSessionKey != null ||
			latestAttempt.metadata?.canonicalWorkItemReuse === true) &&
		item.metadata?.retryable !== false &&
		latestAttempt.metadata?.retryable !== false;
	const descriptionTitle =
		item.disposition === "completed"
			? "Original request"
			: OS_COPY.work.description;
	return (
		<>
			{resultOutputId && (
				<PageSection aria-label="Task result">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Task result</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					<Link href={`/outputs/${resultOutputId}`}>Open result document</Link>
				</PageSection>
			)}
			{changes ? (
				<PageSection aria-label="What needs to change">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>What needs to change</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					<Text as="p" className="whitespace-pre-wrap wrap-anywhere">
						{changes}
					</Text>
				</PageSection>
			) : null}
			{item.disposition === "completed" || handedIn || handIn ? (
				<WorkRecordedOutcome
					handIn={handIn}
					attempt={resultAttempt}
					showRunDetails={item.workKind === "coding"}
					answer={
						resultAttempt?.metadata?.showsAnswer === true &&
						resultAttempt.summary ? (
							<WorkItemDescription
								item={item}
								comments={[]}
								content={resultAttempt.summary}
								interactive={false}
							/>
						) : undefined
					}
					pending={latestAttempts.isPending}
					error={latestAttempts.error}
					onRetry={() => latestAttempts.refetch({ cancelRefetch: false })}
					retrying={latestAttempts.isFetching}
				/>
			) : null}
			{item.disposition === "completed" ? <FollowUpTask item={item} /> : null}
			{detail.canRepeat && tediName ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
					<Text as="p" tone="secondary">
						Need this regularly?
					</Text>
					<RepeatTaskDialog key={item.id} item={item} tediName={tediName} />
				</div>
			) : null}
			{earlierAnswer && (
				<div className="flex flex-wrap items-center gap-2">
					<Text as="p">This answer is for the earlier task text.</Text>
					{!detail.tediStart?.conversationId && (
						<Link href={`/work/items/${item.id}?tab=activity`}>
							See the answer in Activity
						</Link>
					)}
					<WorkDispatchRetry
						key={latestAttempt?.id}
						retryItemId={item.id}
						retryLabel="Start again"
					/>
				</div>
			)}
			{localChat.href && localChat.needsApproval ? (
				<LocalTaskApproval href={localChat.href} />
			) : pausedRepeat ? (
				<Text as="p">
					Paused. {tediName ?? "Tedi"} does not start this until you choose
					Resume next to Repeats.
				</Text>
			) : (
				<WorkItemStatusSummary
					humanStepShown={humanStepShown || earlierAnswer}
					showStatus={false}
					disposition={item.disposition}
					readiness={readiness}
					requirements={item}
					needsExecutor={
						(isLocalSession() || item.workKind === "coding") &&
						unchosen &&
						item.dispatchState !== "held"
					}
					assignedPerson={
						item.executorType === "human"
							? (workDoerName(item, principalNames) ?? undefined)
							: undefined
					}
					assignedTedi={tediName ?? localWorker}
					runningTedi={tediName}
					readyForRunner={
						!localWorker &&
						item.executorType === "external_agent" &&
						item.dispatchState === "ready"
					}
					laneRetryAction={
						readiness?.laneRetry ? (
							<WorkItemLaneRetry
								key={readiness.laneRetry.attemptId}
								itemId={item.id}
								retry={readiness.laneRetry}
								ownerId={
									item.accountableOwnerType === "user"
										? item.accountableOwnerId
										: undefined
								}
							/>
						) : readiness?.runLimit ? (
							<WorkItemRunLimit
								key={readiness.runLimit.limit}
								itemId={item.id}
								runLimit={readiness.runLimit}
								detail={readiness.reasons[0]?.detail}
								ownerId={
									item.accountableOwnerType === "user"
										? item.accountableOwnerId
										: undefined
								}
							/>
						) : null
					}
					approvalAction={<WorkItemApprovalRequest itemId={item.id} />}
					checkLine={<WorkItemCheckLine item={item} />}
					escalatedReviewAction={
						detail.canDecideEscalatedReview ? (
							<WorkItemEscalatedReviewDecision
								key={`${item.id}:${item.version}`}
								itemId={item.id}
							/>
						) : null
					}
					runsHref={`/work/items/${item.id}?tab=runs`}
					latestRunOutcome={latestAttempt?.outcome ?? null}
					latestRunHref={
						latestAttempt &&
						`/work/items/${item.id}?attempt=${latestAttempt.id}`
					}
					restartAction={
						canRestart ? (
							<WorkDispatchRetry
								key={latestAttempt?.id}
								retryItemId={item.id}
								retryLabel="Start again"
							/>
						) : null
					}
					delegationStop={
						creditStop ? (
							<WorkCreditStop
								key={latestAttempt?.id}
								retryItemId={readiness?.ready ? item.id : undefined}
								restartWait={setAsideWait}
								code={creditStop}
								tediId={latestAttempt?.executorId}
								childRunId={latestAttempt?.metadata?.childRunId}
							/>
						) : planStop ? (
							<WorkPlanStop
								key={latestAttempt?.id}
								code={planStop}
								retryItemId={readiness?.ready ? item.id : undefined}
							/>
						) : isWorkDispatchFailure(latestAttempt) ? (
							<WorkDispatchRetry
								key={latestAttempt?.id}
								dispatchFailed
								retryItemId={readiness?.ready ? item.id : undefined}
							/>
						) : detail.tediStart?.failure && !isReopenedHold(item) ? (
							<Text as="p" tone="error">
								{detail.tediStart.failure}
							</Text>
						) : unanswered ? (
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
								<Text as="p" tone="secondary" className="wrap-anywhere">
									{sanitizeUntrustedText(unanswered)}
								</Text>
								<Link href={`/work/items/${item.id}?tab=activity`}>
									Open the comments
								</Link>
							</div>
						) : null
					}
					attemptState={
						latestAttempts.data?.data.find(
							(a) =>
								isLiveAttempt(a) &&
								(a.runtimeState === "running" || a.runtimeState === "retrying"),
						)?.runtimeState
					}
				/>
			)}
			{localChat.href && !localChat.needsApproval ? (
				<Link href={localChat.href}>Open Tedi’s chat</Link>
			) : null}
			{detail.tediStart?.conversationId ? (
				<Link
					href={`/chat?conversation=${encodeURIComponent(detail.tediStart.conversationId)}`}
				>
					{item.disposition === "completed" || handedIn || earlierAnswer
						? "Open Tedi’s result"
						: "Open Tedi’s chat"}
				</Link>
			) : null}
			{detail.repeatRuns ? (
				<RepeatRuns
					key={`runs:${item.id}`}
					newest={{
						runs: detail.repeatRuns,
						nextCursor: detail.repeatRunsNextCursor ?? null,
					}}
					currentId={item.id}
					paused={tediRepeat(item)?.paused === true}
				/>
			) : null}
			{/* Once a person has decided, Tedix's earlier verdict stays in the history. */}
			{proposalVerdict &&
				proposalVerdict.status !== "superseded" &&
				item.disposition !== "proposed" && (
					<PageSection aria-label="Proposal decision">
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>Proposal decision</SectionTitle>
							</SectionHeading>
						</SectionHeader>
						<div className="grid gap-3">
							<WorkProposalVerdictDetails
								verdict={proposalVerdict.verdict}
								status={proposalVerdict.status}
								ownerReason={proposalVerdict.ownerReason}
							/>
							{/* The server applies the same rule the reversal API enforces. */}
							{proposalVerdict.reversible && (
								<ReverseWorkProposalVerdict
									key={proposalVerdict.workItemVersion}
									id={item.id}
									version={proposalVerdict.workItemVersion}
								/>
							)}
						</div>
					</PageSection>
				)}
			{failure ? (
				<PageSection aria-label="Why the skill stopped">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Why the skill stopped</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					<Text as="p">{failure.reason}</Text>
					<div className="flex flex-wrap gap-3 empty:hidden">
						{failure.runHref && (
							<Link href={failure.runHref}>Open failed run</Link>
						)}
						{failure.skillHref && (
							<Link href={failure.skillHref}>Open skill</Link>
						)}
					</div>
					{failure.details && (
						<details>
							<summary className="type-tedix-control cursor-pointer">
								{germanCopy("Technical details", "Technische Details")}
							</summary>
							<Text
								as="p"
								tone="secondary"
								className="whitespace-pre-wrap wrap-anywhere"
							>
								{failure.details}
							</Text>
						</details>
					)}
				</PageSection>
			) : item.description && !isCheck ? (
				<PageSection aria-label={descriptionTitle}>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>{descriptionTitle}</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					<WorkItemDescription item={item} comments={checklistUpdates} />
				</PageSection>
			) : null}
			<TaskFilesSection key={`files:${item.id}`} itemId={item.id} />
			{item.disposition !== "completed" &&
				item.disposition !== "cancelled" &&
				!handedIn && (
					<WorkExecutorChoice
						item={item}
						comments={detail.comments}
						waitShown
					/>
				)}
			{detail.canEditDetails !== false && (
				<WorkItemSpecificationEditor
					key={item.id}
					item={item}
					mayChangeDates={detail.canMoveDates ?? role !== "member"}
					mayChangeDoneWhen={role === "owner" || role === "admin"}
					maySetRepeat={
						detail.canSetRepeat ?? (role === "owner" || role === "admin")
					}
					tediRunActive={
						latestAttempt?.executorType === "tedi" &&
						isLiveAttempt(latestAttempt)
					}
				/>
			)}
			<WorkItemRulesSection itemId={item.id} />
			{detail.canRequestCheck ? (
				<WorkRequestCheck key={`check:${item.id}`} itemId={item.id} />
			) : null}
			<PageSection aria-label={germanCopy("Sources", "Quellen")}>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{germanCopy("Sources", "Quellen")}</SectionTitle>
					</SectionHeading>
				</SectionHeader>
				<WorkItemSources
					key={item.id}
					itemId={item.id}
					taskWorkspaceId={item.workspaceId}
				/>
			</PageSection>
		</>
	);
}
