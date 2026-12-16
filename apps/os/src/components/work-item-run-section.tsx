import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	useWorkItemRun,
	type WorkRunAttempt,
	WorkRunEntryRow,
	workRunEntries,
	WorkRunResult,
	WorkRunStopConfirm,
} from "@/components/work-item-run";
import { WorkstationInspectionPanel } from "@/components/workstation-inspection-panel";
import { WorkstationPreviewPanel } from "@/components/workstation-preview-panel";
import { useOsFormattingPreferences } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import { settingsPagePath } from "@/lib/os-settings-pages";
import {
	formatDateTime,
	formatDurationBetween,
	formatDurationMs,
	relativeTime,
} from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	readWorkAttemptTelemetry,
	sumWorkRunCost,
} from "@/lib/work-attempt-telemetry";
import { runnerExecutorName } from "@/lib/runner-names";
import {
	readWorkRunDrafts,
	reconcileWorkRunDrafts,
	removeWorkRunDraft,
	saveWorkRunDraft,
	type WorkRunDraft,
} from "@/lib/work-run-drafts";
import { resolveOsTenant } from "@/shared/os-tenant";

/** How close to the end of the list still counts as reading the newest step. */
const FOLLOW_NEWEST_WITHIN_PX = 24;
const FOLLOW_UP_MAX_LENGTH = 4_000;

function RunSkeleton() {
	return (
		<div role="status" aria-label="Loading run" className="grid gap-3">
			<Skeleton className="h-12" />
			<div aria-hidden className="grid gap-2">
				{Array.from({ length: 4 }, (_, index) => (
					<Skeleton key={index} className="h-14" />
				))}
			</div>
		</div>
	);
}

function formatRunTime(timestamp: number | string) {
	return formatDateTime(timestamp, {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
		timeZoneName: "short",
	});
}

type FeedbackDraft = {
	reference: string;
	text: string;
	requestId?: string;
};

function runOutcome(live: boolean, attempt?: WorkRunAttempt) {
	if (live)
		return attempt?.runtimeState === "retrying" ? "Retrying" : "Running";
	switch (attempt?.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Landed, not verified";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "rejected":
			return "Rejected";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
		default:
			return null;
	}
}

function RunHeader({
	run,
	attempt,
	names,
}: {
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	names?: ReadonlyMap<string, string>;
}) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!run.live) return;
		const timer = setInterval(() => setNow(Date.now()), 10_000);
		return () => clearInterval(timer);
	}, [run.live]);
	// The dispatcher records its actual launch selection in the started step.
	const launch = run.steps
		.find((step) => step.kind === "started")
		?.text.match(/^Started (\S+) (.+?) on (.+) with model (.+)$/);
	const state = runOutcome(run.live, attempt);
	const start = attempt?.startedAt
		? Date.parse(attempt.startedAt)
		: run.steps[0]?.at;
	const end = attempt?.finishedAt
		? Date.parse(attempt.finishedAt)
		: run.live
			? now
			: run.steps.at(-1)?.at;
	const seconds =
		start !== undefined &&
		end !== undefined &&
		Number.isFinite(start) &&
		Number.isFinite(end)
			? Math.max(0, Math.floor((end - start) / 1000))
			: null;
	const last = run.steps.at(-1)?.at;
	const agent =
		attempt && names?.get(`${attempt.executorType}:${attempt.executorId}`);
	const telemetry = readWorkAttemptTelemetry(attempt);
	const authority = useOsOperationalContext().data?.authority;
	const localEvaluation =
		isLocalSession() &&
		resolveOsTenant(window.location.hostname).kind === "local";
	const canReadRoutingRules =
		!localEvaluation && authority?.permissions.includes("tedis:read");
	const launchedRunner = launch?.[1];
	const runner =
		telemetry.runner ??
		(launchedRunner ? runnerExecutorName(launchedRunner) : undefined);
	const headerFacts: [
		label: string,
		value: string | null | undefined,
		tooltip?: React.ReactNode,
	][] = [
		[
			"Agent",
			agent ?? (attempt?.executorType === "tedi" ? "Tedi" : "External agent"),
		],
		["Runner", runner],
		["Model", telemetry.modelLabel ?? launch?.[4]],
		["Routing rule", telemetry.routingRule],
		["Machine", launch?.[3]],
		[
			"Elapsed",
			seconds === null
				? undefined
				: seconds < 3600
					? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
					: formatDurationMs(seconds * 1000),
			start === undefined ? undefined : (
				<>
					<span>Started {formatRunTime(start)}</span>
					{attempt?.finishedAt ? (
						<span>Finished {formatRunTime(attempt.finishedAt)}</span>
					) : null}
				</>
			),
		],
		[
			"Last step",
			last === undefined
				? undefined
				: relativeTime(new Date(last).toISOString(), new Date(now)),
			last === undefined ? undefined : formatRunTime(last),
		],
		["Tokens", telemetry.usageLabel],
		["Estimated cost", telemetry.costValueLabel],
	];
	const next = run.live
		? null
		: attempt?.outcome === "landed_unverified"
			? "Next: verify the accepted Work outcome on the deployed result. Landed source still needs that check."
			: attempt?.outcome === "waiting_on_user"
				? null
				: attempt?.outcome === "succeeded"
					? "Review the result and its supporting records below."
					: "Next: read the result and the steps below before starting another run.";
	return (
		<>
			{state ? (
				<SectionDescription role="status">
					<Badge
						variant={
							attempt?.outcome === "failed"
								? "error"
								: attempt?.outcome === "succeeded"
									? "success"
									: "secondary"
						}
					>
						{state}
					</Badge>
				</SectionDescription>
			) : null}
			<dl className="m-0 grid gap-3 type-tedix-body sm:grid-cols-2 lg:grid-cols-3">
				{headerFacts.map(([label, value, tooltip]) => {
					if (!value) return null;
					const fact = (
						<div
							key={label}
							className="min-w-0"
							tabIndex={tooltip ? 0 : undefined}
						>
							<dt className="text-kumo-subtle">{label}</dt>
							<dd className="m-0 break-words tabular-nums">
								{label === "Routing rule" && canReadRoutingRules ? (
									<Link href={settingsPagePath("routing")}>{value}</Link>
								) : (
									value
								)}
							</dd>
						</div>
					);
					return tooltip ? (
						<WithTooltip key={label} label={tooltip}>
							{fact}
						</WithTooltip>
					) : (
						fact
					);
				})}
				{telemetry.routingReason ? (
					<div className="col-span-full min-w-0">
						<dt className="text-kumo-subtle">Why it was chosen</dt>
						<dd className="m-0 break-words">{telemetry.routingReason}</dd>
					</div>
				) : null}
			</dl>
			{!run.live && attempt?.summary ? (
				<WorkRunResult text={attempt.summary} />
			) : null}
			{next ? <p className="m-0 text-kumo-subtle">{next}</p> : null}
			{!run.live && attempt?.outcome === "waiting_on_user" ? (
				<div>
					<Button
						size="sm"
						render={<Link href="/work?tab=needs-you&type=decisions" />}
					>
						Answer in Decisions
					</Button>
				</div>
			) : null}
		</>
	);
}

/**
 * The newest run of a task: what the agent did, oldest first, with the
 * follow-ups people sent. While the run is in progress it also takes a
 * follow-up and a request to stop.
 */
function WorkItemRunView({
	workItemId,
	run,
	attempt,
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
	const [draft, setDraft] = useState("");
	const reviewReference = reviewDraft?.reference ?? savedDraft?.reference;
	const draftField = useRef<HTMLTextAreaElement>(null);
	const [confirmStop, setConfirmStop] = useState(false);
	const list = useRef<HTMLUListElement>(null);
	const followNewest = useRef(true);
	const { steps, messages } = run;
	const entries = useMemo(
		() => workRunEntries({ steps, messages }),
		[steps, messages],
	);
	const stopRequested = run.messages.some((message) => message.kind === "stop");
	const fieldId = `work-run-follow-up-${run.attemptId ?? "none"}`;
	const canSendReview = Boolean(
		run.capabilities?.repositoryFeedback && !stopRequested,
	);
	const followUpOnly = sessionDelivery !== undefined;
	const workstationDelivery = sessionDelivery === "workstation";
	const canSendFollowUp = workstationDelivery
		? run.capabilities?.repositoryFeedback === true
		: (run.capabilities?.followUp ?? !followUpOnly);
	const canInterrupt =
		!followUpOnly && canSendFollowUp && (run.capabilities?.interrupt ?? true);
	const canStop = !followUpOnly && (run.capabilities?.stop ?? true);
	const showComposer =
		canSendFollowUp || Boolean(reviewDraft) || Boolean(savedDraft?.reference);
	const followUpLimit = Math.max(
		0,
		FOLLOW_UP_MAX_LENGTH - (reviewReference ? reviewReference.length + 2 : 0),
	);
	const currentDraft = reviewDraft?.text ?? savedDraft?.text ?? draft;
	const draftText = currentDraft.trim();
	const canSendDraft =
		draftText.length > 0 &&
		draftText.length <= followUpLimit &&
		(!followUpOnly || !stopRequested) &&
		(reviewReference ? canSendReview : canSendFollowUp) &&
		!sending;
	const addReference = (reference: string) => {
		if (reference === reviewReference) return;
		if (onReviewDraftChange) {
			onReviewDraftChange({ reference, text: currentDraft });
		} else if (onSavedDraftChange && run.attemptId) {
			onSavedDraftChange({
				attemptId: run.attemptId,
				text: currentDraft,
				reference,
				updatedAt: Date.now(),
			});
		}
	};
	const removeReference = () => {
		if (onReviewDraftChange) {
			setDraft(currentDraft);
			onReviewDraftChange(null);
		} else if (onSavedDraftChange && run.attemptId) {
			if (currentDraft) {
				onSavedDraftChange({
					attemptId: run.attemptId,
					text: currentDraft,
					updatedAt: Date.now(),
				});
			} else {
				onSavedDraftChange(null);
			}
		}
	};
	const sendDraft = (interrupt: boolean) => {
		if (
			!canSendDraft ||
			!onSend ||
			(interrupt && (!canInterrupt || reviewReference))
		)
			return;
		let send: Promise<unknown>;
		if (reviewDraft) {
			const requestId = reviewDraft.requestId ?? crypto.randomUUID();
			if (!reviewDraft.requestId)
				onReviewDraftChange?.({ ...reviewDraft, requestId });
			send = onSend(
				`${draftText}\n\n${reviewDraft.reference}`,
				false,
				requestId,
			);
		} else if (savedDraft?.reference) {
			const requestId = savedDraft.requestId ?? crypto.randomUUID();
			onSavedDraftChange?.({
				...savedDraft,
				requestId,
				queued: true,
				updatedAt: Date.now(),
			});
			send = onSend(
				`${draftText}\n\n${savedDraft.reference}`,
				false,
				requestId,
			);
		} else if (onSavedDraftChange && run.attemptId) {
			const requestId =
				savedDraft && savedDraft.interrupt === interrupt && savedDraft.requestId
					? savedDraft.requestId
					: crypto.randomUUID();
			onSavedDraftChange({
				attemptId: run.attemptId,
				text: currentDraft,
				interrupt,
				requestId,
				queued: true,
				...(workstationDelivery ? { requiresDelivery: true } : {}),
				updatedAt: Date.now(),
			});
			send = workstationDelivery
				? onSend(draftText, false, requestId)
				: onSend(draftText, interrupt, undefined, requestId);
		} else {
			send = onSend(draftText, interrupt);
		}
		void send.then(
			() => {
				setDraft("");
				if (reviewDraft) onReviewDraftChange?.(null);
				if (onSavedDraftChange) onSavedDraftChange(null);
			},
			() => {},
		);
	};

	useLayoutEffect(() => {
		if (reviewReference) draftField.current?.focus();
	}, [reviewReference]);

	useLayoutEffect(() => {
		const element = list.current;
		if (element && followNewest.current)
			element.scrollTop = element.scrollHeight;
	}, [entries.length]);

	const isFocusedLiveAttempt = Boolean(
		focusAttemptId && run.live && run.attemptId === focusAttemptId,
	);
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
					className="m-0 rounded border border-kumo-hairline px-3 py-2 text-kumo-subtle text-sm"
				>
					This notification is for an earlier or finished run (
					{focusAttemptId?.slice(0, 8)})
					{focusFilePath ? ` · ${focusFilePath}` : ""}. Review the current run
					or earlier runs below.
				</p>
			) : null}
			<RunHeader run={run} attempt={attempt} names={names} />
			{!followUpOnly &&
			workItemId &&
			run.live &&
			!readOnly &&
			(attempt?.executorType === "tedi" ||
				(attempt?.executorType === "external_agent" &&
					run.capabilities?.repositoryInspection === true)) &&
			attempt.id === run.attemptId ? (
				<WorkstationInspectionPanel
					workItemId={workItemId}
					attemptId={attempt.id}
					initialOpen={Boolean(isFocusedLiveAttempt && focusFilePath)}
					initialFilePath={isFocusedLiveAttempt ? focusFilePath : undefined}
					onReference={
						canSendReview &&
						onSend &&
						(onReviewDraftChange || onSavedDraftChange) &&
						!sending
							? addReference
							: undefined
					}
				/>
			) : null}
			{!followUpOnly &&
			workItemId &&
			run.live &&
			!readOnly &&
			attempt?.executorType === "tedi" &&
			attempt.id === run.attemptId ? (
				<WorkstationPreviewPanel
					workItemId={workItemId}
					attemptId={attempt.id}
				/>
			) : null}
			{entries.length ? (
				<Collection
					ref={list}
					aria-label="Run steps"
					tabIndex={0}
					// A block list: grid rows would shrink to fit the height limit.
					className="block max-h-96 overflow-y-auto [&>li]:px-4 [&>li]:py-2"
					onScroll={(event) => {
						const element = event.currentTarget;
						followNewest.current =
							element.scrollHeight - element.scrollTop - element.clientHeight <
							FOLLOW_NEWEST_WITHIN_PX;
					}}
				>
					{entries.map((entry) => (
						<WorkRunEntryRow
							key={entry.key}
							at={entry.at}
							step={"step" in entry ? entry.step : undefined}
							message={"message" in entry ? entry.message : undefined}
							live={run.live}
							ownMessageIds={ownMessageIds}
							names={names}
							viewerId={viewerId}
						/>
					))}
				</Collection>
			) : (
				<p className="m-0 border-kumo-hairline border-t py-3 text-kumo-subtle type-tedix-body">
					{run.live
						? "No steps received yet. The runner may still be starting or may not report steps."
						: "This run ended without reporting steps. The runner may not support step reporting; review its outcome and task activity."}
				</p>
			)}
			{run.live && !readOnly && (showComposer || canStop) ? (
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						sendDraft(false);
					}}
				>
					{showComposer ? (
						<>
							<Label htmlFor={fieldId}>
								{reviewReference ? "Send change feedback" : "Send a follow-up"}
							</Label>
							<Textarea
								ref={draftField}
								id={fieldId}
								value={currentDraft}
								onChange={(event) => {
									const value = event.target.value;
									if (reviewDraft) {
										onReviewDraftChange?.({
											...reviewDraft,
											text: value,
											requestId:
												value.trim() === draftText
													? reviewDraft.requestId
													: undefined,
										});
									} else if (onSavedDraftChange && run.attemptId) {
										if (!value && !savedDraft?.reference) {
											onSavedDraftChange(null);
										} else {
											const unchanged = value.trim() === draftText;
											onSavedDraftChange({
												attemptId: run.attemptId,
												text: value,
												...(savedDraft?.reference
													? { reference: savedDraft.reference }
													: {}),
												...(unchanged && savedDraft?.interrupt !== undefined
													? { interrupt: savedDraft.interrupt }
													: {}),
												...(unchanged && savedDraft?.requestId
													? { requestId: savedDraft.requestId }
													: {}),
												updatedAt: Date.now(),
											});
										}
									} else {
										setDraft(value);
									}
								}}
								maxLength={followUpLimit}
								disabled={
									sending || (followUpOnly && Boolean(savedDraft?.queued))
								}
								placeholder={
									reviewReference
										? "What should the agent change?"
										: canInterrupt
											? "The agent reads it when its current step ends. Send now stops that step first."
											: "The agent reads it when its current step ends."
								}
							/>
						</>
					) : null}
					{reviewReference ? (
						<div className="grid min-w-0 gap-2 rounded-md border border-kumo-hairline p-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-medium">Change reference</span>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={sending}
									onClick={removeReference}
								>
									Remove reference
								</Button>
							</div>
							<p className="m-0 whitespace-pre-wrap break-words text-kumo-subtle">
								{reviewReference}
							</p>
							{draftText.length > followUpLimit ? (
								<p role="status" className="m-0">
									Shorten the follow-up to fit with this change reference.
								</p>
							) : null}
							{!canSendReview ? (
								<p role="status" className="m-0">
									This run can no longer receive change feedback.
								</p>
							) : null}
						</div>
					) : null}
					{followUpOnly && savedDraft?.queued && !sending ? (
						<p role="status" className="m-0">
							Send unconfirmed. Retry to check or send the same follow-up.
						</p>
					) : null}
					{sendError ? (
						<p role="alert" className="m-0">
							{errorMessage(
								sendError,
								followUpOnly
									? "The follow-up could not be confirmed."
									: "The follow-up could not be sent.",
							)}
						</p>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						{showComposer ? (
							<Button type="submit" disabled={!canSendDraft}>
								{sending
									? "Sending…"
									: followUpOnly && savedDraft?.queued
										? "Retry send"
										: "Send"}
							</Button>
						) : null}
						{canInterrupt && !reviewReference ? (
							<Button
								type="button"
								variant="outline"
								disabled={!canSendDraft}
								onClick={() => sendDraft(true)}
							>
								Send now
							</Button>
						) : null}
						{canStop ? (
							<Button
								type="button"
								variant="outline"
								disabled={stopRequested}
								onClick={() => setConfirmStop(true)}
							>
								{stopRequested ? "Stop requested" : "Stop run"}
							</Button>
						) : null}
					</div>
					{canStop ? (
						<WorkRunStopConfirm
							open={confirmStop}
							onOpenChange={setConfirmStop}
							onStop={onStop}
							stopping={stopping}
							stopError={stopError}
						/>
					) : null}
				</form>
			) : null}
		</PageSection>
	);
}

/**
 * The Run section of the task page. It appears once the newest Attempt has
 * reported a step or is in progress.
 */
export function WorkItemRunSection({
	itemId,
	names,
	focusAttemptId,
	focusFilePath,
	exactAttempt,
}: {
	itemId: string;
	names?: ReadonlyMap<string, string>;
	focusAttemptId?: string;
	focusFilePath?: string;
	exactAttempt?: {
		id: string;
		canFollowUp: boolean;
		delivery: "runner" | "workstation";
	};
}) {
	const [selected, setSelected] = useState("");
	const [savedDrafts, setSavedDrafts] = useState<Record<string, WorkRunDraft>>(
		() => readWorkRunDrafts(itemId),
	);
	const {
		run,
		attempt,
		attempts,
		failed,
		runError,
		retry,
		retrying,
		viewerId,
		ownMessageIds,
		send,
		stop,
	} = useWorkItemRun(
		itemId,
		false,
		exactAttempt?.id ?? (selected || undefined),
	);

	useEffect(() => {
		setSavedDrafts(readWorkRunDrafts(itemId));
	}, [itemId]);

	useEffect(() => {
		if (!run) return;
		const { drafts, clearedRequestIds } = reconcileWorkRunDrafts(itemId, run);
		if (clearedRequestIds.length > 0) setSavedDrafts(drafts);
	}, [itemId, run]);

	const activeAttemptId = run?.live && !selected ? run.attemptId : null;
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
								setSavedDrafts(removeWorkRunDraft(itemId, draftAttemptId))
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
		);
	const attemptId = run.attemptId;
	const costTotal = exactAttempt ? null : sumWorkRunCost(attempts);
	return (
		<>
			{costTotal ? (
				<p className="m-0 text-sm text-kumo-subtle tabular-nums">
					Run cost: {costTotal.label} estimated across {costTotal.runs}{" "}
					{costTotal.runs === 1 ? "run" : "runs"}
					{costTotal.unreported > 0
						? `, at least this much: ${costTotal.unreported} ${costTotal.unreported === 1 ? "run" : "runs"} reported no cost`
						: ""}
				</p>
			) : null}
			<WorkItemRunView
				key={attemptId}
				workItemId={itemId}
				run={run}
				attempt={attempt}
				readOnly={
					Boolean(selected) ||
					(exactAttempt !== undefined && !exactAttempt.canFollowUp)
				}
				sessionDelivery={exactAttempt?.delivery}
				focusAttemptId={focusAttemptId}
				focusFilePath={focusFilePath}
				savedDraft={savedDrafts[attemptId]}
				onSavedDraftChange={(draft) => {
					setSavedDrafts(
						draft
							? saveWorkRunDraft(itemId, draft)
							: removeWorkRunDraft(itemId, attemptId),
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
				onStop={() => stop.mutateAsync()}
				stopping={stop.isPending}
				stopError={stop.error}
			/>
			{recovery}
		</>
	);
}
