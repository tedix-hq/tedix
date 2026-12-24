import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import type { ComponentProps, Ref } from "react";
import { repeatsWorkReport } from "@/lib/workspace-chat-report-status";
import type { ChatTurn, WorkspaceChatState } from "@/lib/workspace-chat-state";
import { launchedRuns } from "./workspace-chat-linked-work";
import { TurnView, type StagedReview } from "./workspace-chat-turn";

export function groupThreadTurns(
	turns: readonly ChatTurn[],
	unreadTurnId: string | undefined,
) {
	const launches = new Set(
		turns.flatMap((turn) => [
			...launchedRuns(turn).keys(),
			...Object.keys(turn.workCards ?? {}),
		]),
	);
	const reports = new Map<string, ChatTurn[]>();
	const repeatedReports = new Map<string, ChatTurn[]>();
	const turnsById = new Map(turns.map((turn) => [turn.turnId, turn]));
	const review = stagedReview(turns);
	let firstReportId: string;
	const visibleTurns = turns.filter((turn, index) => {
		const previous = turns[index - 1];
		// An unread anchor must remain visible without opening the disclosure.
		if (
			previous &&
			turn.turnId !== unreadTurnId &&
			repeatsWorkReport(previous, turn)
		) {
			const history = repeatedReports.get(firstReportId) ?? [];
			history.push(turn);
			repeatedReports.set(firstReportId, history);
			return false;
		}
		firstReportId = turn.turnId;
		const id = turn.runReport?.workItemId;
		if (!id || !launches.has(id) || !turn.reply || turn.status !== "done")
			return true;
		reports.set(id, [...(reports.get(id) ?? []), turn]);
		return false;
	});
	const repeatedPrompts = visibleTurns.map((turn, index) => {
		const previous = visibleTurns[index - 1];
		return (
			previous !== undefined &&
			turn.retryOfTurnId === previous.turnId &&
			previous.authorId === turn.authorId &&
			previous.authorKind === turn.authorKind &&
			previous.text === turn.text &&
			(previous.attachments ?? []).length === (turn.attachments ?? []).length &&
			(previous.attachments ?? []).every(
				(file, i) =>
					file.revisionId === turn.attachments?.[i]?.revisionId &&
					file.chatOnly === turn.attachments?.[i]?.chatOnly &&
					file.outputId === turn.attachments?.[i]?.outputId,
			)
		);
	});
	const latestTurn = visibleTurns.at(-1);
	const latestPromptIndex = repeatedPrompts.lastIndexOf(false);
	const unreadWorkId = unreadTurnId
		? turns.find((turn) => turn.turnId === unreadTurnId)?.runReport?.workItemId
		: undefined;
	const foldedUnreadWorkId =
		unreadWorkId &&
		reports.get(unreadWorkId)?.some((turn) => turn.turnId === unreadTurnId)
			? unreadWorkId
			: undefined;
	const unreadIndex = unreadTurnId
		? visibleTurns.findIndex((turn) =>
				foldedUnreadWorkId
					? Object.hasOwn(turn.workCards ?? {}, foldedUnreadWorkId) ||
						launchedRuns(turn).has(foldedUnreadWorkId)
					: turn.turnId === unreadTurnId,
			)
		: -1;
	return {
		visibleTurns,
		reports,
		repeatedReports,
		turnsById,
		review,
		repeatedPrompts,
		latestTurn,
		latestPromptIndex,
		foldedUnreadWorkId,
		unreadIndex,
	};
}

function stagedReview(turns: readonly ChatTurn[]): StagedReview | null {
	const approvals = turns.flatMap((turn) =>
		turn.approvals.filter((approval) => approval.staged),
	);
	if (!approvals.length) return null;
	const last = turns.findLast((turn) =>
		turn.approvals.some((approval) => approval.staged),
	);
	return last
		? {
				turnId: last.turnId,
				approvals,
				appDrafts: turns.flatMap((turn) => turn.appDrafts ?? []),
			}
		: null;
}

type TurnListProps = Pick<
	ComponentProps<typeof TurnView>,
	| "onStartSideChat"
	| "onUseReply"
	| "onTrackWork"
	| "onResumeWork"
	| "onSelectInvestigationOffer"
	| "workspaceId"
	| "canSaveFiles"
	| "viewerId"
	| "onDecide"
	| "onApproveAll"
	| "onPreview"
	| "tediNames"
	| "onRetry"
> & {
	firstDrawn: number;
	firstUnread?: WorkspaceUnreadAnchor;
	unreadDivider: Ref<HTMLDivElement>;
	foldedReplies: ReadonlySet<string>;
	foldReply: (turnId: string, folded: boolean) => void;
	readingMode: boolean;
	models: ReadonlyArray<{ id: string; label: string }>;
	browserView?: WorkspaceChatState["browserView"];
	onContinue: ((turn: ChatTurn) => void) | null;
	onEdit: ((turn: ChatTurn) => void) | null;
};

export function renderThreadTurns(
	{
		visibleTurns,
		reports,
		repeatedReports,
		turnsById,
		review,
		repeatedPrompts,
		latestTurn,
		latestPromptIndex,
		foldedUnreadWorkId,
		unreadIndex,
	}: ReturnType<typeof groupThreadTurns>,
	{
		firstDrawn,
		firstUnread,
		unreadDivider,
		foldedReplies,
		foldReply,
		readingMode,
		models,
		browserView,
		onContinue,
		onRetry,
		onEdit,
		...turnProps
	}: TurnListProps,
) {
	return visibleTurns.slice(firstDrawn).map((turn, drawnIndex) => {
		const index = firstDrawn + drawnIndex;
		const last = index === visibleTurns.length - 1;
		const stopped = turn.status === "cancelled" || turn.status === "error";
		const offerId = turn.investigationBlock?.offer?.offerId;
		// The workspace records the search reply as a separate turn for this offer.
		const investigationReply = offerId
			? turnsById.get(`investigation-offer-reply:${offerId}`)
			: undefined;
		const divider = index === unreadIndex && (
			<div
				className="workspace-chat-unread-divider"
				ref={unreadDivider}
				tabIndex={-1}
			>
				New messages
			</div>
		);
		return (
			<TurnView
				{...turnProps}
				investigationReplyStatus={investigationReply?.status}
				foldedReply={foldedReplies.has(turn.turnId)}
				onToggleReply={
					readingMode
						? () => foldReply(turn.turnId, !foldedReplies.has(turn.turnId))
						: undefined
				}
				reports={reports}
				repeatedReports={repeatedReports}
				unreadDivider={divider}
				unreadPart={foldedUnreadWorkId ? "report" : firstUnread?.part}
				unreadReportTurnId={firstUnread?.turnId}
				showPrompt={!repeatedPrompts[index]}
				key={turn.turnId}
				modelLabel={
					models.find((model) => model.id === turn.model)?.label ?? turn.model
				}
				review={review?.turnId === turn.turnId ? review : null}
				appDraftsInReview={review !== null && review.appDrafts.length > 0}
				onContinue={
					last && stopped && onContinue && !turn.resumedWork
						? () => onContinue(turn)
						: null
				}
				onRetry={
					!turn.resumedWork && (last || turn.status === "error")
						? onRetry
						: null
				}
				onEdit={
					onEdit &&
					latestTurn &&
					!latestTurn.resumedWork &&
					index === latestPromptIndex
						? () => onEdit(latestTurn)
						: null
				}
				turn={turn}
				browserView={
					browserView?.turnId === turn.turnId ? browserView.view : null
				}
			/>
		);
	});
}
