import { appEditRequestFrom } from "@/lib/app-edit-approval";
import type { OwnPlanModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { WorkspaceConnectionLinkCard } from "@/components/workspace-chat-link-card";
import { ChatPartCard } from "@/components/workspace-chat-part-card";
import { WorkspaceMoveProposalCard } from "@/components/workspace-chat-move-card";
import { InvestigationBlockCard } from "@/components/workspace-chat-investigation-card";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { chatImportCaption } from "@tedix/api-contract/schemas/chat-import";
import {
	Fragment,
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { ChatInsightReply } from "@/components/chat-insight-reply";
import { WorkspaceChatMemoryReceipt } from "./workspace-chat-memory-receipt";
import {
	ImportedChatReply,
	ImportedPartLink,
} from "@/components/imported-chat-reply";
import { OwnKeyFallbackNotice } from "@/components/own-key-fallback-notice";
import { WorkspaceChatMessageFiles } from "@/components/workspace-chat-message-files";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { ChatCard } from "@/components/workspace-chat-card";
import {
	StagedChangesCard,
	stagedStatus,
} from "@/components/workspace-chat-staged-changes";
import { Text } from "@/components/kumo/text";
import { AgentRunCard } from "@/components/agent-run-card";
import { ChatAgentRunRow } from "@/components/chat-agent-run-row";
import { ChatQuestionCard } from "@/components/chat-question";
import { PinMessageButton } from "@/components/workspace-chat-pins";
import { ReplyApprovalActions } from "@/components/workspace-chat-reply-actions";
import { WorkspaceChatCorrection } from "@/components/workspace-chat-correction";
import { ConnectionRequestCard } from "@/components/workspace-chat-connect-card";
import { TediApprovalCard } from "@/components/workspace-chat-tedi-approval-card";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { ScheduledRunChanges } from "./workspace-chat-run-changes";
import type { CarriedAnswer } from "@/lib/carried-answer";
import type { ChatApproval, ChatTurn } from "@/lib/workspace-chat-state";
import { JobProgress, workspaceJobs } from "./job-progress";
import { finishedStepsSetting } from "@/lib/browser-setting";
import { replyParts } from "@/lib/workspace-chat-reply-parts";
import { Activity } from "./workspace-chat-activity";
import { AddedMessages } from "./workspace-chat-queued";
import {
	OpenCreatedApp,
	formatDayAwareTimestamp,
	NewSessionMarker,
	SummarisedMarker,
} from "@/components/workspace-chat-step-detail";
import { type DecideApproval, ApprovalCard } from "./workspace-chat-approval";
import {
	launchedRuns,
	LinkedWorkCard,
	reportPredatesStatus,
	WorkOfferCard,
} from "./workspace-chat-linked-work";

import { ChatReplyDisclosure } from "./chat-reply-disclosure";
import { RowActionsMenu } from "./kumo/row-actions-menu";
import { DropdownMenuItem } from "./kumo/dropdown-menu";
import { ForkedFromMarker } from "./workspace-chat-forked-from";
import { StartSideChatButton } from "./start-side-chat-button";
import { goalEndText, isSilentGoalClear } from "./workspace-chat-goal";
import { TurnAttachments } from "./workspace-chat-turn-attachments";
import { WorkspaceChatChecklistReview } from "./workspace-chat-checklist-review";
import { TurnPrompt } from "./workspace-chat-turn-prompt";
import { WorkspaceChatNotice } from "./workspace-chat-notice";
import { WorkReportHistory } from "./workspace-chat-work-report-history";
import {
	isTurnStopped,
	machineLabel,
	TurnFooter,
	TurnReplyTime,
} from "./workspace-chat-turn-status";

const RegisteredAppSchedule = lazy(async () => ({
	default: (await import("./workspace-app-triggers")).RegisteredAppSchedule,
}));

const ChatCatalogApps = lazy(() => import("./chat-catalog-apps"));
const WorkspaceChatAppDraft = lazy(async () => ({
	default: (await import("@/components/workspace-chat-app-draft"))
		.WorkspaceChatAppDraft,
}));

/** Approves every listed proposal of one reply together. */
export type ApproveAll = (
	approvalIds: string[],
	decision?: "approve" | "deny",
) => void;

export type RetryTurn = (turn: ChatTurn, modelId?: string) => void;

/**
 * The conversation's one review card for staged file changes, shown under the
 * latest turn that staged one. An app draft keeps its card under its own turn.
 */
export type StagedReview = {
	turnId: string;
	approvals: ChatApproval[];
};

function createdGadgets(turn: ChatTurn) {
	const gadgets = new Map<string, string>();
	for (const step of turn.steps) {
		if (step.tool !== "apps.create" || step.status !== "ok" || !step.result)
			continue;
		try {
			const app = JSON.parse(step.result);
			if (typeof app?.id === "string" && app.id && typeof app.name === "string")
				gadgets.set(app.id, app.name);
		} catch {
			// A partial event cannot identify the gadget.
		}
	}
	for (const approval of turn.approvals) {
		if (approval.execution?.app) gadgets.delete(approval.execution.app.appId);
	}
	return gadgets;
}

export function TurnView({
	latest,
	searchMatch,
	foldedReply = false,
	onToggleReply,
	onStartSideChat,
	onCarryAnswer,
	showPrompt,
	onTrackWork,
	onResumeWork,
	onResumeRead,
	onSelectInvestigationOffer,
	investigationReplyStatus,
	questionAnswered,
	questionAtComposer,
	reports,
	repeatedReports,
	unreadDivider,
	unreadPart,
	unreadReportTurnId,
	workspaceId,
	canSaveFiles,
	viewOnly,
	viewerId,
	turn,
	tediNames,
	modelLabel,
	onDecide,
	onApproveAll,
	onPreview,
	review,
	onContinue,
	onRetry,
	sentAgain = false,
	ownPlans = [],
	onEdit,
	onFork,
	onOpenChat,
	onStopPart,
	onInspectMemory,
}: {
	latest: boolean;
	searchMatch?: boolean;
	foldedReply?: boolean;
	onToggleReply?: () => void;
	onStartSideChat?: (text: string) => void;
	onCarryAnswer?: (answer: CarriedAnswer) => void;
	showPrompt: boolean;
	onTrackWork?: (offerId: string, doneWhen: string, projectId?: string) => void;
	onResumeWork?: (conversationId: string, workItemId: string) => void;
	onResumeRead?: (turn: ChatTurn) => boolean;
	onSelectInvestigationOffer?: (offerId: string) => boolean;
	investigationReplyStatus?: ChatTurn["status"];
	/** A message after this reply answered its question. */
	questionAnswered: boolean;
	/** The open question is asked above the message box, not here. */
	questionAtComposer: boolean;
	reports: ReadonlyMap<string, ChatTurn[]>;
	repeatedReports: ReadonlyMap<string, ChatTurn[]>;
	unreadDivider: ReactNode;
	unreadPart?: WorkspaceUnreadAnchor["part"] | "report";
	unreadReportTurnId?: string;
	workspaceId: string;
	canSaveFiles: boolean;
	viewOnly?: boolean;
	/** The person reading; their own messages carry no name. */
	viewerId: string | null;
	turn: ChatTurn;
	tediNames: Record<string, string>;
	/** The catalog name of the model that answered, else its id. */
	modelLabel: string | undefined;
	onDecide: DecideApproval;
	onApproveAll: ApproveAll;
	onPreview?: (approvalId: string) => void;
	/** The conversation's review card, when it belongs under this turn. */
	review: StagedReview | null;
	onContinue: (() => void) | null;
	/** Sends this turn's message again; only on the newest turn, `null` while busy. */
	onRetry: RetryTurn | null;
	/** A later turn sent the same message again. */
	sentAgain?: boolean;
	/** The viewer's own plans that can answer this chat on their computer. */
	ownPlans?: readonly OwnPlanModelId[];
	/** "Edit from here" on this turn's message; `null` while busy. */
	onEdit: (() => void) | null;
	/** "Fork from here" on this reply; `null` when nobody can write. */
	onFork: (() => void) | null;
	/** Opens the chat this one was forked from. */
	onOpenChat?: (conversationId: string) => void;
	/** Stops the part a tedi works on; missing for a reader. */
	onStopPart?: (turnId: string) => void;
	onInspectMemory?: (command: string) => void;
}) {
	const parts = replyParts(turn);
	// Text shown above its steps is not repeated as the final reply.
	const shownReply = parts ? parts.final : turn.reply;
	const checklistFile =
		turn.attachments?.length === 1 ? turn.attachments[0] : undefined;
	const stopped = isTurnStopped(turn);
	const settled = turn.status === "done" || stopped;
	const hideSteps = finishedStepsSetting.use() === "hidden";
	// Historical replies should stay quiet when they first appear.
	const wasSettled = useRef(settled);
	const [announcement, setAnnouncement] = useState("");
	useEffect(() => {
		if (!settled) setAnnouncement("");
		else if (!wasSettled.current)
			setAnnouncement(stopped ? "Reply stopped" : "Reply finished");
		wasSettled.current = settled;
	}, [settled, stopped]);
	const agentRuns = launchedRuns(turn);
	const linkedWork = Object.values(turn.workCards ?? {}).filter(
		({ card }) => !agentRuns.has(card.workItemId),
	);

	// A delegated run has its own details; only a direct call names the Mac.
	const ranOn = agentRuns.size ? null : machineLabel(turn.steps);
	const [approvingAll, setApprovingAll] = useState<readonly string[]>([]);
	// Staged changes are decided on the conversation's review card.
	const held = turn.approvals.filter((approval) => !approval.staged);
	const staged = turn.approvals.filter((approval) => approval.staged);
	const reviewed = staged.filter(
		(approval) => approval.execution || approval.decision === "deny",
	);
	const reviewResult =
		settled && reviewed.length > 0
			? staged.map((approval) => ({
					id: approval.approvalId,
					text: `${stagedStatus(approval).label}: ${approval.title}`,
				}))
			: null;
	// The final reply can replace a preview that was streamed before approval.
	const replyDoneSeq = turn.replyDoneSeq;
	const replyAfterReview =
		reviewResult &&
		replyDoneSeq !== undefined &&
		reviewed.every(
			({ decidedSeq }) => decidedSeq !== undefined && decidedSeq < replyDoneSeq,
		);
	if (turn.importedFrom) {
		const role = turn.text ? "user" : "assistant";
		return (
			<article
				className="workspace-chat-turn data-chat-search-match:rounded-lg data-chat-search-match:outline-2 data-chat-search-match:outline-kumo-brand"
				data-chat-search-match={searchMatch || undefined}
				data-chat-turn-id={turn.turnId}
				data-chat-find-id={turn.turnId}
				data-testid="workspace-chat-turn"
			>
				{unreadDivider}
				{turn.importPart && (
					<div className="flex flex-wrap items-center gap-x-3">
						<Text role="caption" tone="secondary">
							Part {turn.importPart.number} of {turn.importPart.count}
						</Text>
						{turn.importPart.previousConversationId && (
							<ImportedPartLink
								workspaceId={turn.importPart.workspaceId}
								conversationId={turn.importPart.previousConversationId}
							>
								Previous part
							</ImportedPartLink>
						)}
					</div>
				)}
				<Text role="caption" tone="secondary">
					{chatImportCaption(turn.importedFrom, role, turn.importedSender)}
				</Text>
				{turn.text ? (
					<p className="whitespace-pre-wrap break-words type-tedix-body">
						{turn.text}
					</p>
				) : (
					<ImportedChatReply text={turn.reply} />
				)}
				<WorkspaceChatMessageFiles
					workspaceId={workspaceId}
					files={turn.attachments}
					canSave={canSaveFiles}
					{...(turn.attachmentSeq
						? {
								chat: {
									conversationId: turn.conversationId,
									seq: turn.attachmentSeq,
								},
							}
						: {})}
				/>
				{turn.importNextPart && (
					<ImportedPartLink {...turn.importNextPart}>
						Next part
					</ImportedPartLink>
				)}
			</article>
		);
	}
	if (turn.cleared || isSilentGoalClear(turn))
		return (
			<article
				className="workspace-chat-turn"
				data-chat-turn-id={turn.turnId}
				data-chat-find-id={turn.turnId}
				data-testid="workspace-chat-turn"
			>
				{unreadDivider}
				{turn.cleared ? <NewSessionMarker /> : null}
				{turn.goalEnd ? (
					<Text role="caption" tone="secondary">
						{goalEndText(turn.goalEnd)}
					</Text>
				) : null}
			</article>
		);
	const sendAgain =
		onRetry &&
		(turn.text || turn.attachments?.length) &&
		!turn.handedFrom &&
		!turn.runReport &&
		!turn.commandReport
			? () => onRetry(turn)
			: null;
	const carry =
		turn.status === "done" && (!reviewResult || replyAfterReview)
			? onCarryAnswer
			: undefined;
	const compactActions =
		held.length > 0 &&
		held.every(
			({ execution, input }) =>
				execution?.status === "applied" &&
				!execution.output &&
				!execution.app &&
				!execution.folderChange &&
				!appEditRequestFrom(input),
		);
	const approvalCards = held.map((approval) => (
		<ApprovalCard
			approval={approval}
			workspaceId={workspaceId}
			key={approval.approvalId}
			undone={turn.undoneChanges?.includes(approval.approvalId)}
			onDecide={onDecide}
			approving={approvingAll.includes(approval.approvalId)}
			canAlwaysAllow={
				viewerId === turn.authorId && approval.canAlwaysAllowCommand === true
			}
		/>
	));
	return (
		<article
			className="workspace-chat-turn data-chat-search-match:rounded-lg data-chat-search-match:outline-2 data-chat-search-match:outline-kumo-brand"
			data-chat-search-match={searchMatch || undefined}
			data-chat-turn-id={turn.turnId}
			data-chat-find-id={turn.turnId}
			data-latest={latest || undefined}
			data-status={turn.status}
			data-testid="workspace-chat-turn"
		>
			<div
				aria-live="polite"
				className="sr-only"
				data-testid="workspace-chat-reply-status"
				role="status"
			>
				{announcement}
			</div>
			{turn.summarizedEarlier ? <SummarisedMarker /> : null}
			{unreadPart === "message" ? unreadDivider : null}
			<TurnPrompt
				turn={turn}
				showPrompt={showPrompt && !turn.goalClear}
				workspaceId={workspaceId}
				canSaveFiles={canSaveFiles}
				viewerId={viewerId}
				tediNames={tediNames}
				onEdit={onEdit}
				onStartSideChat={onStartSideChat}
			/>
			<AddedMessages
				turnId={turn.turnId}
				messages={turn.added}
				workspaceId={workspaceId}
				canSaveFiles={canSaveFiles}
				tediNames={tediNames}
				viewerId={viewerId}
				onEdit={onEdit}
			/>
			<div className="workspace-chat-reply" key={turn.replyKey}>
				{unreadPart === "reply" ? unreadDivider : null}
				<div className="workspace-chat-reply-head">
					{turn.respondingTediId ? (
						<WorkspaceChatAuthor
							id={turn.respondingTediId}
							kind="tedi"
							tediNames={tediNames}
						/>
					) : turn.respondingTediId === null ? (
						<Text as="span" role="caption" tone="secondary">
							Workspace agent
						</Text>
					) : null}
					<TurnReplyTime turn={turn} />
					{!parts && turn.steps.length > 0 ? (
						<Activity
							steps={turn.steps}
							approvals={turn.approvals}
							ranOn={ranOn}
							hideFinished={hideSteps && turn.status === "done"}
						/>
					) : null}
				</div>
				{turn.answererNote ? (
					<Text role="caption" tone="secondary">
						{turn.answererNote}
					</Text>
				) : null}
				{parts?.sections.map(({ text, steps }, index) => (
					<Fragment key={steps[0]!.stepId}>
						{text.trim() && !foldedReply ? (
							<div className="workspace-chat-prose">
								<ChatMarkdown content={text} preserveLineBreaks />
							</div>
						) : null}
						<Activity
							steps={steps}
							// An approval with no step of its own belongs to the latest.
							approvals={turn.approvals.filter((approval) =>
								steps.some((step) => step.stepId === approval.stepId)
									? true
									: index === parts.sections.length - 1 &&
										!turn.steps.some((step) => step.stepId === approval.stepId),
							)}
							ranOn={ranOn}
							hideFinished={hideSteps && turn.status === "done"}
						/>
					</Fragment>
				))}
				{turn.replyRestarts?.length ? (
					<Text role="caption" tone="secondary">
						The reply restarted partway, so the cut-off text was written again.
					</Text>
				) : null}
				{Array.from(workspaceJobs(turn.steps), ([id, action]) => (
					<JobProgress key={id} action={action} />
				))}
				{Array.from(createdGadgets(turn), ([appId, name]) => (
					<ChatCard
						key={appId}
						title={name}
						actions={
							<OpenCreatedApp
								workspaceId={workspaceId}
								appId={appId}
								name={name}
							/>
						}
					/>
				))}
				{review ? (
					<StagedChangesCard
						approvals={review.approvals}
						viewerId={viewerId}
						onPreview={onPreview}
						onDecide={(approvalId, decision) => onDecide(approvalId, decision)}
						onDecideAll={(approvalIds, decision) =>
							onApproveAll(approvalIds, decision)
						}
					/>
				) : null}
				{compactActions ? (
					<details className="text-kumo-subtle text-sm">
						<summary className="cursor-pointer">
							{held.length === 1
								? held[0]!.title + " · Applied"
								: held.length + " actions applied"}
						</summary>
						{approvalCards}
					</details>
				) : (
					approvalCards
				)}
				<ReplyApprovalActions
					workspaceId={workspaceId}
					approvals={turn.approvals}
					appDrafts={turn.appDrafts}
					turnId={turn.turnId}
					undoneChanges={turn.undoneChanges}
					approvingAll={held.some(
						(approval) =>
							approval.decision === null &&
							approvingAll.includes(approval.approvalId),
					)}
					onApproveAll={(approvalIds) => {
						setApprovingAll(approvalIds);
						onApproveAll(approvalIds);
					}}
				/>
				{reviewResult ? (
					<div className="workspace-chat-prose">
						{reviewResult.map(({ id, text }) => (
							<p key={id}>{text}</p>
						))}
						{shownReply && !replyAfterReview ? (
							// Written before the decision, and often the only place the
							// agent's reasons and caveats are: it stays open to read.
							<Collapsible defaultOpen>
								<CollapsibleDefaultTrigger>
									Reply before review
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<ChatMarkdown content={shownReply} preserveLineBreaks />
								</CollapsibleDefaultContent>
							</Collapsible>
						) : null}
					</div>
				) : null}
				<ScheduledRunChanges turn={turn} />
				{shownReply && (!reviewResult || replyAfterReview) ? (
					<div
						className="workspace-chat-prose"
						data-streaming={!turn.replyDone}
					>
						{onToggleReply &&
						turn.status === "done" &&
						foldedReply ? null : turn.plainNotice ? (
							<WorkspaceChatNotice turn={turn} />
						) : latest &&
						  turn.status === "done" &&
						  shownReply.includes("/work?") ? (
							<ChatInsightReply key={shownReply}>
								<ChatMarkdown content={shownReply} preserveLineBreaks />
							</ChatInsightReply>
						) : (
							<ChatMarkdown content={shownReply} preserveLineBreaks />
						)}
					</div>
				) : null}
				{canSaveFiles &&
				turn.status === "done" &&
				!foldedReply &&
				!turn.plainNotice &&
				(!reviewResult || replyAfterReview) &&
				turn.reply &&
				checklistFile &&
				!checklistFile.chatOnly ? (
					<WorkspaceChatChecklistReview
						workspaceId={workspaceId}
						file={checklistFile}
						reply={turn.reply}
					/>
				) : null}
				{turn.status === "done" &&
				!foldedReply &&
				!turn.plainNotice &&
				(!reviewResult || replyAfterReview) &&
				turn.reply?.includes("/explore/apps/") ? (
					<Suspense fallback={null}>
						<ChatCatalogApps reply={turn.reply} />
					</Suspense>
				) : null}
				{turn.ownKeyFallback && turn.reply ? (
					<OwnKeyFallbackNotice fallback={turn.ownKeyFallback} />
				) : null}
				{turn.status === "done" &&
				replyDoneSeq !== undefined &&
				turn.reply.trim() &&
				turn.authorKind === "person" &&
				turn.authorId &&
				!turn.runReport &&
				!turn.commandReport &&
				!turn.plainNotice &&
				!foldedReply ? (
					<Text as="p" role="caption" tone="secondary" className="m-0">
						Message and reply saved in this chat.
					</Text>
				) : null}
				{turn.replyDone && !foldedReply && turn.memoryReceipt ? (
					<WorkspaceChatMemoryReceipt
						receipt={turn.memoryReceipt}
						onInspect={turn.authorId === viewerId ? onInspectMemory : undefined}
					/>
				) : null}
				<WorkReportHistory reports={repeatedReports.get(turn.turnId)} />
				{Object.values(turn.parts ?? {}).map((part) => (
					<ChatPartCard
						key={part.part.turnId}
						part={part}
						onStop={onStopPart}
					/>
				))}
				{linkedWork.map(({ card }) => (
					<LinkedWorkCard
						key={card.workItemId}
						card={card}
						onResume={
							onResumeWork &&
							(() => onResumeWork(turn.conversationId, card.workItemId))
						}
					>
						{reports.get(card.workItemId)?.map((report) => (
							<div key={report.turnId}>
								{report.turnId === unreadReportTurnId ? unreadDivider : null}
								<Text as="span" role="caption" tone="secondary">
									{reportPredatesStatus(card, report.startedAt)
										? "Earlier update · "
										: null}
									<time dateTime={report.startedAt}>
										{formatDayAwareTimestamp(Date.parse(report.startedAt))}
									</time>
								</Text>
								<div className="workspace-chat-prose">
									<ChatMarkdown content={report.reply} preserveLineBreaks />
								</div>
								<WorkReportHistory
									reports={repeatedReports.get(report.turnId)}
								/>
							</div>
						))}
					</LinkedWorkCard>
				))}
				{Object.entries(turn.workOffers ?? {}).map(([offerId, draft]) =>
					turn.workCards?.[offerId] ? null : (
						<WorkOfferCard
							key={offerId}
							draft={draft}
							workspaceId={workspaceId}
							onTrack={
								viewerId === turn.authorId && onTrackWork
									? (doneWhen, projectId) =>
											onTrackWork(offerId, doneWhen, projectId)
									: undefined
							}
						/>
					),
				)}
				{turn.investigationBlock ? (
					<InvestigationBlockCard
						block={turn.investigationBlock}
						replyStatus={investigationReplyStatus}
						onSelect={
							viewerId === turn.authorId
								? onSelectInvestigationOffer
								: undefined
						}
					/>
				) : null}
				{turn.question && (questionAnswered || !questionAtComposer) ? (
					<ChatQuestionCard
						question={turn.question}
						answered={questionAnswered}
					/>
				) : null}
				{turn.agentRunAsk ? (
					<ul
						className="m-0 grid list-none gap-2 p-0"
						aria-label="Run question"
					>
						<AgentRunCard agentRun={turn.agentRunAsk} />
					</ul>
				) : null}
				{agentRuns.size > 0 ? (
					<ul className="m-0 grid list-none gap-2 p-0" aria-label="Coding runs">
						{[...agentRuns.values()].map((run) => (
							<ChatAgentRunRow key={run.workItemId} agentRun={run}>
								{reports.get(run.workItemId)?.map((report) => (
									<div key={report.turnId}>
										{report.turnId === unreadReportTurnId
											? unreadDivider
											: null}
										<div className="workspace-chat-prose">
											{report.plainNotice ? (
												<WorkspaceChatNotice turn={report} />
											) : (
												<ChatMarkdown
													content={report.reply}
													preserveLineBreaks
												/>
											)}
										</div>
										<WorkReportHistory
											reports={repeatedReports.get(report.turnId)}
										/>
									</div>
								))}
							</ChatAgentRunRow>
						))}
					</ul>
				) : null}
				{turn.status === "done" &&
					turn.moveProposals?.map((proposal) => (
						<WorkspaceMoveProposalCard
							key={proposal.requestId}
							workspaceId={workspaceId}
							proposal={proposal}
						/>
					))}
				{turn.connectionProposals?.map((request) => (
					<WorkspaceConnectionLinkCard
						key={request.requestId}
						workspaceId={workspaceId}
						request={request}
					/>
				))}
				{turn.appDrafts?.map((draft) => (
					<Suspense
						key={draft.proposalId}
						fallback={<ChatCard title={draft.name} meta={draft.summary} />}
					>
						<WorkspaceChatAppDraft workspaceId={workspaceId} draft={draft} />
					</Suspense>
				))}
				{turn.connectionRequests?.map((request) => (
					<ConnectionRequestCard
						request={request}
						key={request.requestId}
						onResumeRead={
							latest &&
							turn.status === "done" &&
							viewerId === turn.authorId &&
							turn.connectionRequests?.length === 1 &&
							onResumeRead
								? () => onResumeRead(turn)
								: undefined
						}
					/>
				))}
				{turn.tediApprovals?.map((request) => (
					<TediApprovalCard
						request={request}
						key={request.approvalId}
						viewOnly={viewOnly}
					/>
				))}
				{turn.schedules?.map((run) => (
					<Suspense fallback={null} key={`${run.gadgetId}:${run.triggerId}`}>
						<RegisteredAppSchedule workspaceId={workspaceId} {...run} />
					</Suspense>
				))}
				<TurnAttachments
					views={turn.views}
					images={turn.images}
					workspaceId={workspaceId}
				/>
				<TurnFooter
					replyActions={
						turn.reply && turn.status !== "running" ? (
							<>
								{turn.replyDone ? (
									<PinMessageButton turnId={turn.turnId} part="reply" />
								) : null}
								{turn.status === "done" &&
								(!reviewResult || replyAfterReview) ? (
									<>
										{workspaceId && !turn.plainNotice && turn.replyDone ? (
											<WorkspaceChatCorrection
												workspaceId={workspaceId}
												turnId={turn.turnId}
											/>
										) : null}
										{onToggleReply ? (
											<ChatReplyDisclosure
												folded={foldedReply}
												onToggle={onToggleReply}
											/>
										) : null}
										{onStartSideChat ? (
											<StartSideChatButton
												onClick={() => onStartSideChat(turn.reply)}
											/>
										) : null}
									</>
								) : null}
								{carry || onFork ? (
									<RowActionsMenu label="More reply actions">
										{carry ? (
											<DropdownMenuItem
												onClick={() =>
													carry({
														id: turn.turnId,
														text: turn.reply,
														tediId: turn.respondingTediId,
													})
												}
											>
												Continue in new chat
											</DropdownMenuItem>
										) : null}
										{onFork ? (
											<DropdownMenuItem
												aria-label="Fork from here"
												onClick={onFork}
											>
												Fork from here
											</DropdownMenuItem>
										) : null}
									</RowActionsMenu>
								) : null}
							</>
						) : null
					}
					turn={turn}
					modelLabel={modelLabel}
					reviewText={
						replyAfterReview
							? undefined
							: reviewResult?.map(({ text }) => text).join("\n")
					}
					onContinue={onContinue}
					onRetry={sendAgain}
					sentAgain={sentAgain}
					ownPlans={ownPlans}
					onUseOwnPlan={sendAgain ? (plan) => onRetry?.(turn, plan) : null}
				/>
				{turn.goalEnd ? (
					<Text role="caption" tone="secondary">
						{goalEndText(turn.goalEnd)}
					</Text>
				) : null}
			</div>
			{turn.forkedFrom ? (
				<ForkedFromMarker {...turn.forkedFrom} onOpen={onOpenChat} />
			) : null}
		</article>
	);
}
