import { isOwnPlanModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import type { ComponentProps, Ref } from "react";
import { groupRepeatedRunUpdates } from "@/lib/workspace-chat-run-updates";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { isSilentGoalClear } from "./workspace-chat-goal";
import { launchedRuns } from "./workspace-chat-linked-work";
import { withCurrentWorkNotices } from "./workspace-chat-notice";
import { TurnView, type StagedReview } from "./workspace-chat-turn";

export function groupThreadTurns(
	recorded: readonly ChatTurn[],
	unreadTurnId: string | undefined,
	searchMessageId?: string,
) {
	const turns = withCurrentWorkNotices(recorded);
	const launches = new Set(
		turns.flatMap((turn) => [
			...launchedRuns(turn).keys(),
			...Object.keys(turn.workCards ?? {}),
		]),
	);
	const reports = new Map<string, ChatTurn[]>();
	const repeatedReports = groupRepeatedRunUpdates(
		turns,
		launches,
		unreadTurnId,
	);
	const repeated = new Set([...repeatedReports.values()].flat());
	const turnsById = new Map(turns.map((turn) => [turn.turnId, turn]));
	const review = stagedReview(turns);
	const visibleTurns = turns.filter((turn) => {
		if (isSilentGoalClear(turn) && !turn.goalEnd) return false;
		if (turn.turnId === searchMessageId) return true;
		if (repeated.has(turn)) return false;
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
		foldedUnreadWorkId,
		unreadIndex,
	};
}

function stagedReview(turns: readonly ChatTurn[]): StagedReview | null {
	const approvals = turns.flatMap((turn) =>
		turn.approvals.filter((approval) => approval.staged),
	);
	if (!approvals.length) return null;
	// Another edit of a waiting change brings the card down to that answer.
	const last = turns.findLast(
		(turn) =>
			turn.restaged || turn.approvals.some((approval) => approval.staged),
	);
	return last ? { turnId: last.turnId, approvals } : null;
}

type TurnListProps = Pick<
	ComponentProps<typeof TurnView>,
	| "onStartSideChat"
	| "onCarryAnswer"
	| "onTrackWork"
	| "onResumeWork"
	| "onResumeRead"
	| "onSelectInvestigationOffer"
	| "workspaceId"
	| "canSaveFiles"
	| "viewOnly"
	| "viewerId"
	| "onDecide"
	| "onApproveAll"
	| "onPreview"
	| "tediNames"
	| "onRetry"
	| "questionAtComposer"
	| "onOpenChat"
	| "onStopPart"
	| "onInspectMemory"
> & {
	firstDrawn: number;
	firstUnread?: WorkspaceUnreadAnchor;
	unreadDivider: Ref<HTMLDivElement>;
	foldedReplies: ReadonlySet<string>;
	searchMessageId?: string;
	foldReply: (turnId: string, folded: boolean) => void;
	readingMode: boolean;
	models: ReadonlyArray<{ id: string; label: string }>;
	onContinue: ((turn: ChatTurn) => void) | null;
	onEdit: ((turn: ChatTurn) => void) | null;
	onFork: ((turn: ChatTurn) => void) | null;
};

export function renderThreadTurns(
	{
		visibleTurns,
		reports,
		repeatedReports,
		turnsById,
		review,
		repeatedPrompts,
		foldedUnreadWorkId,
		unreadIndex,
	}: ReturnType<typeof groupThreadTurns>,
	{
		firstDrawn,
		firstUnread,
		unreadDivider,
		foldedReplies,
		searchMessageId,
		foldReply,
		readingMode,
		models,
		onContinue,
		onRetry,
		onEdit,
		onFork,
		...turnProps
	}: TurnListProps,
) {
	const sentAgain = new Set(
		visibleTurns.flatMap(({ retryOfTurnId }) => retryOfTurnId ?? []),
	);
	return visibleTurns.slice(firstDrawn).map((turn, drawnIndex) => {
		const index = firstDrawn + drawnIndex;
		const last = index === visibleTurns.length - 1;
		const searchMatch = turn.turnId === searchMessageId;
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
				latest={last}
				questionAnswered={
					Boolean(turn.question) &&
					visibleTurns
						.slice(index + 1)
						.some((later) => later.text && !later.runReport)
				}
				investigationReplyStatus={investigationReply?.status}
				searchMatch={searchMatch}
				foldedReply={!searchMatch && foldedReplies.has(turn.turnId)}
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
				showPrompt={searchMatch || !repeatedPrompts[index]}
				key={turn.turnId}
				modelLabel={
					models.find((model) => model.id === turn.model)?.label ?? turn.model
				}
				review={review?.turnId === turn.turnId ? review : null}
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
				sentAgain={sentAgain.has(turn.turnId)}
				ownPlans={models.map(({ id }) => id).filter(isOwnPlanModelId)}
				onEdit={onEdit && !turn.resumedWork ? () => onEdit(turn) : null}
				onFork={onFork && turn.status !== "running" ? () => onFork(turn) : null}
				turn={turn}
			/>
		);
	});
}
