import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { RunControls, useRunFollowUp } from "@/components/run-controls";
import type { FeedbackDraft } from "@/components/run-controls";
import { RunEvidence } from "@/components/run-evidence";
import { RunHeader } from "@/components/run-header";
import { RunSteps } from "@/components/run-steps";
import type { WorkRunAttempt } from "@/components/work-item-run";
import { useOsFormattingPreferences } from "@/lib/format";
import type { WorkRunDraft } from "@/lib/work-run-drafts";

/**
 * The newest run of a task: what the agent did, oldest first, with the
 * follow-ups people sent. While the run is in progress it also takes a
 * follow-up and a request to stop.
 */
export function WorkItemRunView({
	workItemId,
	run,
	attempt,
	retryItemId,
	reviewDraft,
	onReviewDraftChange,
	savedDraft,
	onSavedDraftChange,
	names,
	viewerId,
	ownMessageIds,
	onSend,
	sending = false,
	sendError,
	onStop,
	stopping = false,
	stopError,
	history,
	readOnly = false,
	focusAttemptId,
	focusFilePath,
	sessionDelivery,
}: {
	workItemId?: string;
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	/** The task, when this run is its newest and it can start again. */
	retryItemId?: string;
	reviewDraft?: FeedbackDraft;
	onReviewDraftChange?: (draft: FeedbackDraft | null) => void;
	savedDraft?: WorkRunDraft;
	onSavedDraftChange?: (draft: WorkRunDraft | null) => void;
	history?: React.ReactNode;
	readOnly?: boolean;
	focusAttemptId?: string;
	focusFilePath?: string;
	sessionDelivery?: "runner" | "workstation";
	/** `type:id` to display name. */
	names?: ReadonlyMap<string, string>;
	/** The signed-in person; their own messages read as "You". */
	viewerId?: string;
	/** Messages sent from this page; "You" before the profile has loaded. */
	ownMessageIds?: ReadonlySet<string>;
	/**
	 * Resolves once the follow-up is stored; the draft is cleared then. With
	 * `interrupt` the agent's current step is stopped to apply it right away.
	 */
	onSend?: (
		body: string,
		interrupt?: boolean,
		repositoryFeedbackRequestId?: string,
		clientRequestId?: string,
	) => Promise<unknown>;
	sending?: boolean;
	sendError?: unknown;
	onStop?: () => Promise<unknown>;
	stopping?: boolean;
	stopError?: unknown;
}) {
	useOsFormattingPreferences();
	const followUp = useRunFollowUp({
		run,
		reviewDraft,
		onReviewDraftChange,
		savedDraft,
		onSavedDraftChange,
		onSend,
		sending,
		sessionDelivery,
	});
	const { followUpOnly, canSendReview, addReference } = followUp;
	const isStaleAttemptNotification = Boolean(
		focusAttemptId && (!run.live || run.attemptId !== focusAttemptId),
	);

	return (
		<PageSection aria-label="Run" data-run-live={run.live}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Run</SectionTitle>
				</SectionHeading>
				{history}
			</SectionHeader>
			{isStaleAttemptNotification ? (
				<p
					role="status"
					data-stale-notification="true"
					className="type-tedix-body m-0 rounded border border-kumo-hairline px-3 py-2 text-kumo-subtle"
				>
					This notification is for an earlier or finished run
					{focusFilePath ? ` · ${focusFilePath}` : ""}. Review the current run
					or earlier runs below.
				</p>
			) : null}
			<RunHeader
				run={run}
				attempt={attempt}
				names={names}
				retryItemId={retryItemId}
			/>
			{run.live && !readOnly && (followUp.showComposer || followUp.canStop) ? (
				<RunControls
					followUp={followUp}
					savedDraft={savedDraft}
					sending={sending}
					sendError={sendError}
					onStop={onStop}
					stopping={stopping}
					stopError={stopError}
				/>
			) : null}
			<RunEvidence
				workItemId={workItemId}
				run={run}
				attempt={attempt}
				followUpOnly={followUpOnly}
				readOnly={readOnly}
				focusAttemptId={focusAttemptId}
				focusFilePath={focusFilePath}
				onReference={
					canSendReview &&
					onSend &&
					(onReviewDraftChange || onSavedDraftChange) &&
					!sending
						? addReference
						: undefined
				}
			/>
			<RunSteps
				run={run}
				names={names}
				viewerId={viewerId}
				ownMessageIds={ownMessageIds}
			/>
		</PageSection>
	);
}
