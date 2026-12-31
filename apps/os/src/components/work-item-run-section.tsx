import { useContext, useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Link } from "@/components/kumo/link";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { RunSkeleton, runOutcome } from "@/components/run-labels";
import { useWorkItemRun } from "@/components/work-item-run";
import { WorkItemRunView } from "@/components/work-item-run-view";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { formatDurationBetween } from "@/lib/time";
import { sumWorkRunCost } from "@/lib/work-attempt-telemetry";
import {
	readWorkRunDrafts,
	reconcileWorkRunDrafts,
	removeWorkRunDraft,
	saveWorkRunDraft,
	type WorkRunDraft,
} from "@/lib/work-run-drafts";

/**
 * The Run section of the task page. It appears once the newest Attempt has
 * reported a step or is in progress.
 */
type WorkItemRunSectionProps = {
	itemId: string;
	names?: ReadonlyMap<string, string>;
	focusAttemptId?: string;
	focusFilePath?: string;
	exactAttempt?: {
		id: string;
		canFollowUp: boolean;
		delivery: "runner" | "workstation";
	};
};

export function WorkItemRunSection(props: WorkItemRunSectionProps) {
	const account = useContext(OsIdentityContext)?.subject;
	return (
		<AccountWorkItemRunSection
			key={JSON.stringify([account, props.itemId])}
			account={account}
			{...props}
		/>
	);
}

function AccountWorkItemRunSection({
	account,
	itemId,
	names,
	focusAttemptId,
	focusFilePath,
	exactAttempt,
}: WorkItemRunSectionProps & { account: string | undefined }) {
	const [selected, setSelected] = useState("");
	const [savedDrafts, setSavedDrafts] = useState<Record<string, WorkRunDraft>>(
		() => readWorkRunDrafts(account, itemId),
	);
	const {
		run,
		attempt,
		attempts,
		failed,
		runError,
		retry,
		retrying,
		canRestart,
		viewerId,
		ownMessageIds,
		send,
		stop,
	} = useWorkItemRun(itemId, exactAttempt?.id ?? (selected || undefined));

	useEffect(() => {
		if (!run) return;
		const { drafts, clearedRequestIds } = reconcileWorkRunDrafts(
			account,
			itemId,
			run,
		);
		if (clearedRequestIds.length > 0) setSavedDrafts(drafts);
	}, [account, itemId, run]);

	const liveDraft = run?.attemptId ? savedDrafts[run.attemptId] : undefined;
	const canSendDraft =
		exactAttempt?.delivery === "workstation" || liveDraft?.reference
			? run?.capabilities?.repositoryFeedback === true
			: (run?.capabilities?.followUp ?? !exactAttempt);
	const activeAttemptId =
		run?.live &&
		!selected &&
		canSendDraft &&
		(exactAttempt?.canFollowUp ?? true)
			? run.attemptId
			: null;
	const recovery = Object.entries(savedDrafts)
		.filter(
			([draftAttemptId]) =>
				draftAttemptId !== activeAttemptId &&
				(!exactAttempt || draftAttemptId === exactAttempt.id),
		)
		.map(([draftAttemptId, draft]) => {
			const copyText = draft.reference
				? `${draft.text}\n\n${draft.reference}`
				: draft.text;
			const label = draft.reference
				? "Change feedback draft"
				: "Follow-up draft";
			return (
				<PageSection key={draftAttemptId} aria-label={label}>
					<p className="m-0">
						This draft belongs to a run that is no longer open for feedback
						here.
					</p>
					<p className="m-0 whitespace-pre-wrap break-words text-kumo-subtle">
						{copyText}
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<ClipboardText
							size="sm"
							text={
								draft.reference
									? "Copy change feedback draft"
									: "Copy follow-up draft"
							}
							textToCopy={copyText}
						/>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() =>
								setSavedDrafts(
									removeWorkRunDraft(account, itemId, draftAttemptId),
								)
							}
						>
							Dismiss draft
						</Button>
					</div>
				</PageSection>
			);
		});
	if (failed)
		return (
			<>
				<PageSection aria-label="Run">
					<LoadError
						title="The run could not be loaded"
						error={runError}
						onRetry={retry}
						retrying={retrying}
					/>
				</PageSection>
				{recovery}
			</>
		);
	if (!run?.attemptId) return exactAttempt ? <RunSkeleton /> : <>{recovery}</>;
	if (exactAttempt && run.attemptId !== exactAttempt.id)
		return (
			<>
				<PageSection aria-label="Run">
					<LoadError
						title="This session’s Work run is unavailable"
						help={
							<>
								It may still be starting, or it may belong to another run.{" "}
								<Link href={`/work/items/${itemId}`}>Open the task</Link>
							</>
						}
						onRetry={retry}
						retrying={retrying}
					/>
				</PageSection>
				{recovery}
			</>
		);
	const attemptId = run.attemptId;
	const costTotal = exactAttempt ? null : sumWorkRunCost(attempts);
	return (
		<>
			{costTotal ? (
				<Text as="p" role="label" tone="secondary" className="m-0 tabular-nums">
					Run cost: {costTotal.label} estimated across {costTotal.runs}{" "}
					{costTotal.runs === 1 ? "run" : "runs"}
					{costTotal.unreported > 0
						? `, at least this much: ${costTotal.unreported} ${costTotal.unreported === 1 ? "run" : "runs"} reported no cost`
						: ""}
				</Text>
			) : null}
			<WorkItemRunView
				key={attemptId}
				workItemId={itemId}
				run={run}
				attempt={attempt}
				retryItemId={canRestart ? itemId : undefined}
				readOnly={
					Boolean(selected) ||
					(exactAttempt !== undefined && !exactAttempt.canFollowUp)
				}
				sessionDelivery={exactAttempt?.delivery}
				focusAttemptId={focusAttemptId}
				focusFilePath={focusFilePath}
				savedDraft={activeAttemptId === attemptId ? liveDraft : undefined}
				onSavedDraftChange={(draft) => {
					setSavedDrafts(
						draft
							? saveWorkRunDraft(account, itemId, draft)
							: removeWorkRunDraft(account, itemId, attemptId),
					);
				}}
				history={
					!exactAttempt && attempts.length > 1 ? (
						<Select
							value={selected}
							onValueChange={(value) => setSelected(value ?? "")}
						>
							<SelectTrigger aria-label="Earlier runs">
								<SelectValue placeholder="Earlier runs" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="">Latest run</SelectItem>
								{attempts.slice(1).map((row) => {
									const live =
										row.runtimeState === "running" ||
										row.runtimeState === "retrying";
									const label = [
										`Run ${row.attemptNumber}`,
										runOutcome(live, row),
										formatDurationBetween(row.startedAt, row.finishedAt),
									]
										.filter(Boolean)
										.join(" · ");
									return (
										<SelectItem key={row.id} value={row.id}>
											{label}
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>
					) : undefined
				}
				names={names}
				viewerId={viewerId}
				ownMessageIds={ownMessageIds}
				onSend={(
					body,
					interrupt,
					repositoryFeedbackRequestId,
					clientRequestId,
				) =>
					send.mutateAsync({
						body,
						interrupt,
						attemptId,
						...(repositoryFeedbackRequestId
							? { repositoryFeedbackRequestId }
							: {}),
						...(clientRequestId ? { clientRequestId } : {}),
					})
				}
				sending={send.isPending}
				sendError={send.error}
				onStop={() => stop.mutateAsync(attemptId)}
				stopping={stop.isPending}
				stopError={stop.error}
			/>
			{recovery}
		</>
	);
}
