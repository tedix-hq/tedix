import { WorkspaceConnectionLinkCard } from "@/components/workspace-chat-link-card";
import { WorkspaceMoveProposalCard } from "@/components/workspace-chat-move-card";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { chatImportSpeaker } from "@tedix/api-contract/schemas/chat-import";
import { LoadingArea } from "@/components/loading-area";
import { RegisteredAppSchedule } from "./workspace-app-connections";
import { CaretRight } from "@phosphor-icons/react";
import {
	type ReactNode,
	lazy,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { ChatMarkdown } from "@/components/chat-markdown";
import { UserBubble } from "./workspace-chat-user-message";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { ChatCard } from "@/components/workspace-chat-card";
import {
	StagedChangesCard,
	stagedStatus,
} from "@/components/workspace-chat-staged-changes";
import { Text } from "@/components/kumo/text";
import { Link } from "@/components/kumo/link";
import { AgentRunCard } from "@/components/agent-run-card";
import { ReplyApprovalActions } from "@/components/workspace-chat-reply-actions";
import { ConnectionRequestCard } from "@/components/workspace-chat-connect-card";
import { WorkspaceChatAppDraft } from "@/components/workspace-chat-app-draft";
import { TediApprovalCard } from "@/components/workspace-chat-tedi-approval-card";
import { WorkspaceChatMessageFiles } from "@/components/workspace-chat-message-files";
import { ChatImagePreview } from "@/components/chat-image-preview";
import { Link as RouterLink } from "@tanstack/react-router";
import { BROWSER_VIEW_ENTRY } from "@/components/browser-view-app";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { canvasGadgetsQueryOptions } from "@/lib/query-options/workspaces";
import { useNow } from "@/lib/use-now";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	type ChatApproval,
	type ChatStep,
	type ChatToolImage,
	type ChatTurn,
} from "@/lib/workspace-chat-state";
import { elapsedLabel, turnDetails } from "@/lib/workspace-chat-selectors";
import { Activity } from "./workspace-chat-activity";
import { AddedMessages } from "./workspace-chat-queued";
import {
	OpenCreatedApp,
	ReplyActions,
	formatDayAwareTimestamp,
	SummarisedMarker,
} from "@/components/workspace-chat-step-detail";
import { type DecideApproval, ApprovalCard } from "./workspace-chat-approval";
import {
	launchedRuns,
	LinkedWorkCard,
	WorkOfferCard,
} from "./workspace-chat-linked-work";

const WidgetFrame = lazy(async () => ({
	default: (await import("@/components/widget-frame")).WidgetFrame,
}));

/** Approves every listed proposal of one reply together. */
import {
	ChatReplyDisclosure,
	StartSideChatButton,
} from "./chat-reading-controls";

export type ApproveAll = (
	approvalIds: string[],
	decision?: "approve" | "deny",
) => void;

export type RetryTurn = (turn: ChatTurn) => void;

/**
 * The conversation's one review card: every staged change and app draft,
 * shown under the latest turn that staged a change.
 */
export type StagedReview = {
	turnId: string;
	approvals: ChatApproval[];
	appDrafts: NonNullable<ChatTurn["appDrafts"]>;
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
	foldedReply = false,
	onToggleReply,
	onStartSideChat,
	onUseReply,
	showPrompt,
	onTrackWork,
	reports,
	unreadDivider,
	unreadPart,
	unreadReportTurnId,
	workspaceId,
	canSaveFiles,
	viewerId,
	turn,
	browserView,
	tediNames,
	modelLabel,
	onDecide,
	onApproveAll,
	onPreview,
	review,
	appDraftsInReview,
	onContinue,
	onRetry,
	onEdit,
}: {
	foldedReply?: boolean;
	onToggleReply?: () => void;
	onStartSideChat?: (text: string) => void;
	onUseReply?: (text: string) => void;
	showPrompt: boolean;
	onTrackWork?: (offerId: string, doneWhen: string, projectId?: string) => void;
	reports: ReadonlyMap<string, ChatTurn[]>;
	unreadDivider: ReactNode;
	unreadPart?: WorkspaceUnreadAnchor["part"] | "report";
	unreadReportTurnId?: string;
	workspaceId: string;
	canSaveFiles: boolean;
	/** The person reading; their own messages carry no name. */
	viewerId: string | null;
	turn: ChatTurn;
	browserView: GuestBrowserView | null;
	tediNames: Record<string, string>;
	/** The catalog name of the model that answered, else its id. */
	modelLabel: string | undefined;
	onDecide: DecideApproval;
	onApproveAll: ApproveAll;
	onPreview?: (approvalId: string) => void;
	/** The conversation's review card, when it belongs under this turn. */
	review: StagedReview | null;
	/** App drafts are listed on the review card, not under their turns. */
	appDraftsInReview: boolean;
	onContinue: (() => void) | null;
	/** Sends this turn's message again; only on the newest turn, `null` while busy. */
	onRetry: RetryTurn | null;
	/** Edits the latest turn from its visible prompt. */
	onEdit: (() => void) | null;
}) {
	const running = turn.status === "running";
	const stopped = turn.status === "cancelled" || turn.status === "error";
	const settled = turn.status === "done" || stopped;
	// Historical replies should stay quiet when they first appear.
	const wasSettled = useRef(settled);
	const [announcement, setAnnouncement] = useState("");
	useEffect(() => {
		if (!settled) setAnnouncement("");
		else if (!wasSettled.current)
			setAnnouncement(stopped ? "Reply stopped" : "Reply finished");
		wasSettled.current = settled;
	}, [settled, stopped]);
	const startedAt = Date.parse(turn.startedAt);
	const waiting = turn.approvals.find((approval) => approval.decision === null);
	const agentRuns = launchedRuns(turn);
	for (const id of Object.keys(turn.workCards ?? {})) agentRuns.delete(id);

	// A coding run's card says where it runs; only a direct call names the Mac.
	const ranOn = agentRuns.size ? null : machineLabel(turn.steps);
	const [approvingAll, setApprovingAll] = useState<readonly string[]>([]);
	// Staged changes are decided on the conversation's review card.
	const held = turn.approvals.filter((approval) => !approval.staged);
	const staged = turn.approvals.filter((approval) => approval.staged);
	const reviewResult =
		settled &&
		staged.some(
			(approval) => approval.execution || approval.decision === "deny",
		)
			? staged.map((approval) => ({
					id: approval.approvalId,
					text: `${stagedStatus(approval).label}: ${approval.title}`,
				}))
			: null;
	const own =
		turn.authorKind === "person" &&
		(turn.authorId === "" || turn.authorId === viewerId);
	const thought = running ? null : thoughtMs(turn);
	if (turn.importedFrom) {
		const role = turn.text ? "user" : "assistant";
		return (
			<article
				className="workspace-chat-turn"
				data-chat-turn-id={turn.turnId}
				data-chat-find-id={turn.turnId}
				data-testid="workspace-chat-turn"
			>
				{unreadDivider}
				<Text role="caption" tone="secondary">
					{chatImportSpeaker(turn.importedFrom, role)} · Imported
				</Text>
				<p className="whitespace-pre-wrap break-words type-tedix-body">
					{turn.text || turn.reply}
				</p>
			</article>
		);
	}
	const sendAgain =
		onRetry &&
		(turn.text || turn.attachments?.length) &&
		!turn.handedFrom &&
		!turn.runReport
			? () => onRetry(turn)
			: null;
	return (
		<article
			className="workspace-chat-turn"
			data-chat-turn-id={turn.turnId}
			data-chat-find-id={turn.turnId}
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
			{turn.handedFrom || turn.runReport ? (
				<Text role="caption" tone="secondary">
					{turn.text}
				</Text>
			) : showPrompt && (turn.text || turn.attachments?.length) ? (
				<>
					{turn.authorId && !own ? (
						<WorkspaceChatAuthor
							id={turn.authorId}
							kind={turn.authorKind}
							tediNames={tediNames}
						/>
					) : null}
					{turn.text ? (
						<UserBubble
							text={turn.text}
							sentAt={own ? startedAt : undefined}
							onEdit={own ? onEdit : null}
						/>
					) : null}
					{turn.text && onStartSideChat ? (
						<div className="self-end">
							<StartSideChatButton onClick={() => onStartSideChat(turn.text)} />
						</div>
					) : null}
					{turn.fromAppId ? (
						<AskedFromApp workspaceId={workspaceId} appId={turn.fromAppId} />
					) : null}
					<WorkspaceChatFocusChip focus={turn.focus} />
				</>
			) : null}
			<WorkspaceChatMessageFiles
				workspaceId={workspaceId}
				files={showPrompt ? turn.attachments : undefined}
				chat={
					turn.attachmentSeq
						? { conversationId: turn.conversationId, seq: turn.attachmentSeq }
						: undefined
				}
				canSave={canSaveFiles}
			/>
			<AddedMessages
				messages={turn.added}
				workspaceId={workspaceId}
				canSaveFiles={canSaveFiles}
				tediNames={tediNames}
				viewerId={viewerId}
			/>
			<div className="workspace-chat-reply" key={turn.replyKey}>
				{unreadPart === "reply" ? unreadDivider : null}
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
				{turn.answererNote ? (
					<Text role="caption" tone="secondary">
						{turn.answererNote}
					</Text>
				) : null}
				{thought !== null ? (
					<Text
						role="caption"
						tone="secondary"
						data-testid="workspace-chat-thought"
					>
						Thought for {elapsedLabel(thought)}
					</Text>
				) : null}
				{browserView ? (
					<WorkspaceAppRenderer
						manifest={{ entry: BROWSER_VIEW_ENTRY, capabilities: [] }}
						browserView={browserView}
					/>
				) : null}
				{turn.steps.length > 0 ? (
					<Activity
						steps={turn.steps}
						approvals={turn.approvals}
						ranOn={ranOn}
					/>
				) : null}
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
						workspaceId={workspaceId}
						approvals={review.approvals}
						appDrafts={review.appDrafts}
						viewerId={viewerId}
						onPreview={onPreview}
						onDecide={(approvalId, decision) => onDecide(approvalId, decision)}
						onDecideAll={(approvalIds, decision) =>
							onApproveAll(approvalIds, decision)
						}
					/>
				) : null}
				{held.map((approval) => (
					<ApprovalCard
						approval={approval}
						workspaceId={workspaceId}
						key={approval.approvalId}
						onDecide={onDecide}
						approving={approvingAll.includes(approval.approvalId)}
						canAlwaysAllow={
							viewerId === turn.authorId &&
							approval.canAlwaysAllowCommand === true
						}
					/>
				))}
				<ReplyApprovalActions
					workspaceId={workspaceId}
					approvals={turn.approvals}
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
						{turn.reply ? (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Reply before review
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<ChatMarkdown content={turn.reply} />
								</CollapsibleDefaultContent>
							</Collapsible>
						) : null}
					</div>
				) : turn.reply ? (
					<div
						className="workspace-chat-prose"
						data-streaming={!turn.replyDone}
					>
						{onToggleReply && turn.status === "done" ? (
							<ChatReplyDisclosure
								folded={foldedReply}
								onToggle={onToggleReply}
							/>
						) : null}
						{onStartSideChat && turn.status === "done" ? (
							<StartSideChatButton
								onClick={() => onStartSideChat(turn.reply)}
							/>
						) : null}
						{onUseReply && turn.status === "done" ? (
							<Button
								onClick={() => onUseReply(turn.reply)}
								size="xs"
								variant="ghost"
							>
								Use as conclusion
							</Button>
						) : null}
						{onToggleReply &&
						turn.status === "done" &&
						foldedReply ? null : turn.plainNotice ? (
							<p>{turn.reply}</p>
						) : (
							<ChatMarkdown content={turn.reply} />
						)}
					</div>
				) : null}
				{Object.values(turn.workCards ?? {}).map(({ card }) => (
					<LinkedWorkCard key={card.workItemId} card={card}>
						{reports.get(card.workItemId)?.map((report) => (
							<div key={report.turnId}>
								{report.turnId === unreadReportTurnId ? unreadDivider : null}
								<Text as="span" role="caption" tone="secondary">
									<time dateTime={report.startedAt}>
										{formatDayAwareTimestamp(Date.parse(report.startedAt))}
									</time>
								</Text>
								<div className="workspace-chat-prose">
									<ChatMarkdown content={report.reply} />
								</div>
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
							<AgentRunCard key={run.workItemId} agentRun={run}>
								{reports.get(run.workItemId)?.map((report) => (
									<div className="workspace-chat-prose" key={report.turnId}>
										{report.turnId === unreadReportTurnId
											? unreadDivider
											: null}
										{report.plainNotice ? (
											<p>{report.reply}</p>
										) : (
											<ChatMarkdown content={report.reply} />
										)}
									</div>
								))}
							</AgentRunCard>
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
				{(appDraftsInReview ? [] : (turn.appDrafts ?? [])).map((draft) => (
					<WorkspaceChatAppDraft
						key={draft.proposalId}
						workspaceId={workspaceId}
						draft={draft}
					/>
				))}
				{turn.connectionRequests?.map((request) => (
					<ConnectionRequestCard request={request} key={request.requestId} />
				))}
				{turn.tediApprovals?.map((request) => (
					<TediApprovalCard request={request} key={request.approvalId} />
				))}
				{turn.schedules?.map((run) => (
					<RegisteredAppSchedule
						key={`${run.gadgetId}:${run.triggerId}`}
						workspaceId={workspaceId}
						{...run}
					/>
				))}
				{turn.views?.map((view) => (
					<div
						className="workspace-chat-view"
						data-testid="workspace-chat-view"
						key={view.viewId}
					>
						<Suspense
							fallback={<LoadingArea className="h-24" label="Opening view" />}
						>
							<WidgetFrame
								appSlug={view.appSlug}
								resourceUri={view.resourceUri}
								title={view.title}
								toolResult={view.toolResult}
								unavailable={
									<Text role="caption" tone="secondary">
										This view could not be loaded.
									</Text>
								}
							/>
						</Suspense>
					</div>
				))}
				{turn.images?.map((image) => (
					<ToolImage
						image={image}
						key={image.imageId}
						workspaceId={workspaceId}
					/>
				))}
				{stopped ? (
					<TurnStopped
						turn={turn}
						onContinue={partialReply(turn) ? onContinue : null}
						onRetry={sendAgain}
					/>
				) : null}
				{turn.status === "retrying" ? (
					<div role="status">
						<Text role="caption" tone="secondary">
							Retrying reply…
						</Text>
					</div>
				) : running && turn.runner && !turn.reply ? (
					<div role="status" data-testid="workspace-chat-runner">
						<Text role="caption" tone="secondary">
							{turn.runner.state === "waiting"
								? `Waiting for your Mac (${turn.runner.machine})`
								: `${turn.runner.machine} is answering…`}
						</Text>
					</div>
				) : waiting || turn.status === "waiting" ? (
					<footer
						className="workspace-chat-turn-footer"
						data-testid="workspace-chat-timer"
					>
						<Badge variant="warning">
							<Link
								variant="current"
								href={
									waiting ? `#approval-${waiting.approvalId}` : turn.approvalUrl
								}
							>
								Waiting for approval
							</Link>
						</Badge>
					</footer>
				) : running ? (
					<Working label="Working" since={startedAt} />
				) : (
					<ReplyActions
						text={
							reviewResult?.map(({ text }) => text).join("\n") ??
							(turn.reply && turn.replyDone ? turn.reply : null)
						}
						startedAt={startedAt}
						details={turnDetails(turn, modelLabel)}
						onRetry={stopped ? null : sendAgain}
					/>
				)}
			</div>
		</article>
	);
}

/** The connected computer a turn's code ran on, from its last machine step. */
function machineLabel(steps: ChatStep[]): string | null {
	const step =
		steps.findLast((step) => step.tool === "machine.call") ??
		steps.findLast((step) => step.tool === "machine.read");
	if (!step) return null;
	const input = step.input;
	return input &&
		typeof input === "object" &&
		"machine" in input &&
		typeof input.machine === "string"
		? input.machine
		: "a connected computer";
}

/**
 * How long the agent took before its first step or word. The wire carries
 * no reasoning text, so this is the whole of what the thread can say about
 * the agent's thinking. Under a second says nothing.
 */
function thoughtMs(turn: ChatTurn): number | null {
	const firsts = [turn.steps[0]?.startedAt, turn.replyStartedAt]
		.filter((at) => at !== undefined)
		.map((at) => Date.parse(at))
		.filter(Number.isFinite);
	if (firsts.length === 0) return null;
	const thought = Math.min(...firsts) - Date.parse(turn.startedAt);
	return thought >= 1_000 ? thought : null;
}

/** Something of the reply happened before it stopped, so Continue can pick it up. */
function partialReply(turn: ChatTurn): boolean {
	return (
		turn.reply.trim() !== "" ||
		turn.steps.some((step) => step.status === "ok") ||
		turn.approvals.some((approval) => approval.execution?.status === "applied")
	);
}

/**
 * Remove retry advice when neither Retry nor Continue is available.
 */
function withoutRetryAdvice(line: string): string {
	const kept = (line.match(/[^.!?]+[.!?]+/g) ?? [line])
		.map((sentence) => sentence.trim())
		.filter((sentence) => !/\btry again\b/i.test(sentence));
	return kept.join(" ") || "This reply stopped.";
}

/**
 * A reply that stopped: one plain line with Continue or Retry. A failed reply
 * keeps the step it stopped on and a reference to quote to support behind
 * "Details"; the line already says what went wrong, and the recorded error
 * stays with the workspace.
 */
function TurnStopped({
	turn,
	onContinue,
	onRetry,
}: {
	turn: ChatTurn;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
}) {
	const failed = turn.status === "error";
	// Only the workspace's own sorting makes the text safe to show as it is.
	const said = !failed
		? "Stopped."
		: turn.errorKind && turn.error
			? turn.error
			: "Something went wrong, so this reply stopped. Try again.";
	const line = onRetry || onContinue ? said : withoutRetryAdvice(said);
	const lastStep = turn.steps.at(-1);
	const failedStep = lastStep?.status === "error" ? lastStep : null;
	return (
		<div
			className="workspace-chat-stopped"
			data-testid="workspace-chat-turn-stopped"
		>
			<div className="workspace-chat-stopped-line">
				<Text as="span" role="caption" tone="secondary">
					{line}
				</Text>
				{onContinue ? (
					<Button onClick={onContinue} size="xs" variant="outline">
						Continue
					</Button>
				) : null}
				{onRetry ? (
					<Button onClick={onRetry} size="xs" variant="ghost">
						Retry
					</Button>
				) : null}
			</div>
			{failed ? (
				<Collapsible>
					<CollapsibleTrigger className="workspace-chat-stopped-toggle">
						Details
						<CaretRight aria-hidden className="workspace-chat-caret" />
					</CollapsibleTrigger>
					<CollapsibleContent>
						<dl className="workspace-chat-stopped-details">
							{failedStep ? (
								<>
									<dt>Stopped at</dt>
									<dd>{failedStep.label}</dd>
								</>
							) : null}
							<dt>Reference</dt>
							<dd>
								<ClipboardText
									size="sm"
									text={turn.turnId}
									textToCopy={turn.turnId}
								/>
							</dd>
						</dl>
					</CollapsibleContent>
				</Collapsible>
			) : null}
		</div>
	);
}

/** Under a message an app sent for the person: which app it came from. */
function AskedFromApp({
	workspaceId,
	appId,
}: {
	workspaceId: string;
	appId: string;
}) {
	const apps = useQuery(canvasGadgetsQueryOptions(workspaceId));
	const name = apps.data?.items.find((app) => app.id === appId)?.name;
	return (
		<div
			className="workspace-chat-user"
			data-testid="workspace-chat-asked-from"
		>
			<Text role="caption" tone="secondary">
				Asked from {name ?? "a workspace app"}
			</Text>
		</div>
	);
}

/** The thread's one sign that something is under way, with how long. */
export function Working({ label, since }: { label: string; since: number }) {
	const now = useNow(true);
	return (
		<div
			className="workspace-chat-working"
			data-testid="workspace-chat-working"
			role="status"
		>
			<Loader size={14} />
			<Text as="span" role="caption" tone="secondary">
				{label} · {elapsedLabel(now - since)}
			</Text>
		</div>
	);
}

const TOOL_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

/**
 * A picture under the answer: a saved workspace file, or one an app step
 * returned. Only checked base64 pictures reach the chat.
 */
function ToolImage({
	image,
	workspaceId,
}: {
	image: ChatToolImage;
	workspaceId: string;
}) {
	if ("file" in image)
		return (
			<RouterLink
				className="block w-fit"
				data-testid="workspace-chat-saved-image"
				to="/outputs/$outputId"
				params={{ outputId: image.file.outputId }}
				aria-label={`Open ${image.file.title}`}
			>
				<ChatImagePreview
					workspaceId={workspaceId}
					outputId={image.file.outputId}
					title={image.file.title}
				/>
			</RouterLink>
		);
	if (
		!TOOL_IMAGE_TYPES.has(image.mimeType) ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
	)
		return null;
	return (
		<img
			alt="Picture returned by an app"
			className="workspace-chat-image-preview workspace-chat-tool-image"
			data-testid="workspace-chat-tool-image"
			src={`data:${image.mimeType};base64,${image.data}`}
		/>
	);
}
