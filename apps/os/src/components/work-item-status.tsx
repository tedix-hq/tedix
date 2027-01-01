import { isRecord } from "@tedix/api-contract/utils/is-record";
import { Textarea } from "@/components/kumo/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useContext, useState } from "react";
import * as z from "zod";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import { EXIT_LABELS } from "@/components/triage-options";
import { WorkHandInSendBack } from "@/components/work-hand-in-send-back";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { focusWhenDropped } from "@/lib/focus-when-dropped";
import { showCompletedWork } from "@/lib/use-work-completion";
import { WORK_CHECK_STATE_LABEL, workCheckState } from "@/lib/work-check-state";
import { formatCardTextDates } from "@/lib/format";
import { plainWorkText } from "@/lib/work-detail";
import { ChoiceEffects } from "@/components/choice-effects";
import { workProposalPresentation } from "@/lib/work-proposal-copy";
import { Link } from "@/components/kumo/link";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { osQuery } from "@/lib/os-query-options";
import {
	workItemAttemptsQueryOptions,
	workItemDetailQueryOptions,
	workItemPendingApprovalsQueryOptions,
	workItemReadinessQueryOptions,
} from "@/lib/query-options/work";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { isLocalSession } from "@/lib/local-inference";
import { reporting } from "./host-agent-updates";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workStatusDetail, workTediId } from "@/lib/work-display";
import { useTaskTedis } from "./task-tedi-choice";
import {
	holdReason,
	notReadyReason,
	type QueuedCheck,
} from "./work-wait-reasons";

export { type PrincipalNames, workOwnerName } from "@/lib/work-display";

const TriageDialog = lazy(() =>
	import("@/components/triage-dialog").then((module) => ({
		default: module.TriageDialog,
	})),
);

export function dispositionVariant(disposition: WorkItem["disposition"]) {
	if (disposition === "completed") return "success" as const;
	if (disposition === "cancelled") return "outline" as const;
	if (disposition === "accepted") return "secondary" as const;
	return "warning" as const;
}

export function WorkItemStatusSummary({
	humanStepShown,
	disposition,
	readiness,
	requirements: { requiredCapabilities, requiredAuthorities },
	needsExecutor,
	readyForRunner,
	assignedTedi,
	runningTedi,
	assignedPerson,
	laneRetryAction,
	approvalAction,
	completeAction,
	escalatedReviewAction,
	checkLine,
	attemptState,
	latestRunOutcome,
	latestRunHref,
	restartAction,
	runsHref,
	delegationStop,
	showStatus = true,
}: {
	/** False where the page header already shows the status badge. */
	showStatus?: boolean;
	/** The header already shows the current human review or requested changes. */
	humanStepShown?: boolean;
	/** Runtime state of the newest Attempt, when one is known. */
	attemptState?: string | null;
	/** How the newest run ended, when it has. */
	latestRunOutcome?: string | null;
	latestRunHref?: string;
	restartAction?: ReactNode;
	/** Where a person can follow the current run and stop it. */
	runsHref?: string;
	delegationStop?: ReactNode;
	disposition: WorkItem["disposition"];
	readiness?: QueuedCheck;
	requirements: Pick<WorkItem, "requiredCapabilities" | "requiredAuthorities">;
	needsExecutor?: boolean;
	readyForRunner?: boolean;
	assignedTedi?: string;
	/** The tedi working on the task now. */
	runningTedi?: string;
	/** The person who does this task, when a person does it. */
	assignedPerson?: string;
	laneRetryAction?: ReactNode;
	/** The item's open approval request; defaults to a link to the queue. */
	approvalAction?: ReactNode;
	completeAction?: ReactNode;
	escalatedReviewAction?: ReactNode;
	checkLine?: ReactNode;
}) {
	// A reopened task keeps runners away; that hold is no news to the person
	// who does it.
	const personCanStart =
		!!assignedPerson &&
		(readiness?.ready ||
			(readiness?.state === "evaluation_required" &&
				holdReason(readiness) === null));
	const wait =
		!personCanStart &&
		readiness &&
		readiness.state !== "not_accepted" &&
		!readiness.ready &&
		readiness.reasons[0]
			? readiness
			: null;
	return (
		<Surface
			render={<section />}
			tier="panel"
			aria-label="Task status"
			// A finished item may have nothing left to say; never show an empty box.
			className="grid gap-3 p-4 empty:hidden"
		>
			{showStatus ? (
				<Text as="p" className="flex flex-wrap items-center gap-2">
					{OS_COPY.work.status}{" "}
					<Badge variant={dispositionVariant(disposition)}>
						{OS_COPY.work.dispositions[disposition]}
					</Badge>
				</Text>
			) : null}
			{checkLine}
			{humanStepShown ? null : disposition === "accepted" && laneRetryAction ? (
				laneRetryAction
			) : disposition === "accepted" &&
			  readiness?.state === "approval_blocked" ? (
				<div className="flex flex-wrap items-center gap-3">
					{wait ? (
						<WorkWaitReason check={wait} />
					) : (
						<Text as="p" tone="secondary">
							{OS_COPY.work.needsApproval}
						</Text>
					)}
					{approvalAction ?? (
						<Link href="/work?tab=needs-you&type=approvals">
							{OS_COPY.work.openApprovals}
						</Link>
					)}
				</div>
			) : disposition === "accepted" &&
			  (attemptState === "running" || attemptState === "retrying") ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<Text as="p" tone="secondary">
						{OS_COPY.work.inProgress(
							runningTedi && sanitizeUntrustedText(runningTedi),
						)}
					</Text>
					{runsHref ? <Link href={runsHref}>See run progress</Link> : null}
				</div>
			) : disposition === "accepted" &&
			  latestRunOutcome === "waiting_on_user" ? (
				<div className="flex flex-wrap items-center gap-3">
					<Text as="p" tone="secondary">
						The agent asked a question and waits for your answer.
					</Text>
					<Button
						size="sm"
						render={<Link href="/work?tab=needs-you&type=decisions" />}
					>
						Answer in Decisions
					</Button>
				</div>
			) : disposition === "accepted" && delegationStop ? (
				delegationStop
			) : disposition === "accepted" && wait ? (
				<WorkWaitReason check={wait} />
			) : disposition === "accepted" &&
			  (latestRunOutcome === "failed" ||
					latestRunOutcome === "expired" ||
					latestRunOutcome === "cancelled") ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<Text as="p" tone="secondary" aria-live="polite">
						{latestRunOutcome === "cancelled"
							? "The last run was stopped. Work it saved is kept."
							: "The last run did not finish."}
					</Text>
					{latestRunHref ? (
						<Link href={latestRunHref}>See the last run</Link>
					) : null}
					{restartAction}
				</div>
			) : disposition === "accepted" ? (
				<Text as="p" tone="secondary">
					{needsExecutor
						? OS_COPY.work.needsExecutor
						: readyForRunner && readiness?.ready
							? OS_COPY.work.queuedForRunner
							: personCanStart
								? `Waiting for ${sanitizeUntrustedText(assignedPerson!)} to do it and hand in the result.`
								: readiness?.ready
									? assignedTedi
										? `Waiting for ${sanitizeUntrustedText(assignedTedi)} to start.`
										: OS_COPY.work.ready
									: OS_COPY.work.waitingNextStep}
				</Text>
			) : disposition === "cancelled" ? (
				<Text as="p" tone="secondary">
					This task was cancelled. Nobody needs to do anything more on it.
				</Text>
			) : null}
			{requiredCapabilities.length || requiredAuthorities.length ? (
				<details>
					<summary className="type-tedix-control cursor-pointer">
						Access this task needs
					</summary>
					<dl className="mx-0 mt-2 mb-0 grid gap-2">
						{requiredCapabilities.length > 0 && (
							<div>
								<Text as="dt" role="label" tone="secondary">
									Tools
								</Text>
								<Text as="dd" className="m-0 wrap-anywhere">
									{requiredCapabilities.join(", ")}
								</Text>
							</div>
						)}
						{requiredAuthorities.length > 0 && (
							<div>
								<Text as="dt" role="label" tone="secondary">
									Permissions
								</Text>
								<Text as="dd" className="m-0 wrap-anywhere">
									{requiredAuthorities.join(", ")}
								</Text>
							</div>
						)}
					</dl>
				</details>
			) : null}
			{completeAction}
			{escalatedReviewAction}
		</Surface>
	);
}

/** Why a task has not started: one plain sentence, with the recorded text one click away. */
export function WorkWaitReason({ check }: { check: QueuedCheck }) {
	const reason = notReadyReason(check, undefined);
	const recorded = check.reasons
		.map((entry) => workStatusDetail(formatCardTextDates(entry.detail)))
		.join("\n");
	return (
		<div className="grid min-w-0 basis-full gap-1">
			<Text as="p" tone="secondary" className="break-words">
				{reason}
			</Text>
			{recorded && recorded !== reason ? (
				<details>
					<summary className="type-tedix-control cursor-pointer">
						Full reason
					</summary>
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="mt-1 whitespace-pre-wrap wrap-anywhere"
					>
						{sanitizeUntrustedText(recorded)}
					</Text>
				</details>
			) : null}
		</div>
	);
}

/** Links a landed item to its Check, and a Check to the Work it checks. */
export function WorkItemCheckLine({ item }: { item: WorkItem }) {
	const isCheck = item.metadata?.reviewStep === "check";
	const activeStepId = isCheck ? null : item.reviewWorkItemId;
	const activeStep = useQuery({
		...workItemDetailQueryOptions(activeStepId ?? ""),
		enabled: Boolean(activeStepId),
	}).data?.workItem;
	const activeCheck =
		activeStep?.metadata?.reviewStep === "check" ? activeStep : null;

	// Settlement clears the active step after a pass and replaces it with a Fix
	// after a failure. The saved verdict still points to the Check in both cases.
	const receipt = item.metadata?.reviewLastVerdict;
	const verdict = isRecord(receipt) ? receipt : null;
	const lastCheckId =
		verdict?.verdict === "pass" || verdict?.verdict === "fail"
			? z.uuid().safeParse(verdict.checkWorkItemId).data
			: undefined;
	const otherId = isCheck
		? item.reviewOfWorkItemId
		: (activeCheck?.id ?? lastCheckId);
	const other = useQuery({
		...workItemDetailQueryOptions(otherId ?? ""),
		enabled: Boolean(otherId) && !activeCheck,
	});
	const checkAttempts = useQuery({
		...workItemAttemptsQueryOptions(activeCheck?.id ?? ""),
		enabled: Boolean(activeCheck),
	});
	const waitingForComputer =
		!isLocalSession() &&
		activeCheck?.disposition === "accepted" &&
		activeCheck.dispatchState === "ready" &&
		activeCheck.executorType === "external_agent" &&
		activeCheck.executorId === "any-local" &&
		checkAttempts.data?.data.length === 0;
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		enabled: waitingForComputer,
	});
	const needsComputer =
		waitingForComputer &&
		health.data &&
		!reporting(health.data.data, Date.now()).some(
			(report) => report.running && report.executor !== "supervisor",
		);
	if (!otherId) return null;
	const linkedItem = activeCheck ?? other.data?.workItem;
	const title = linkedItem?.title ? plainWorkText(linkedItem.title) : null;
	if (isCheck)
		return (
			<Text as="p" tone="secondary">
				<span>Checks Work: </span>
				<Link variant="record" href={`/work/items/${otherId}`}>
					{title ?? "Open the Work this Check covers"}
				</Link>
			</Text>
		);
	const state = activeCheck
		? checkAttempts.data &&
			workCheckState(activeCheck.disposition, checkAttempts.data.data)
		: verdict?.verdict === "pass"
			? "passed"
			: "failed";
	return (
		<div className="grid gap-1">
			<Text as="p" tone="secondary">
				<span>Check: </span>
				<Link variant="record" href={`/work/items/${otherId}`}>
					{/* A Check's own title starts with the label shown above. */}
					{title?.replace(/^Check:\s*/i, "") || "Open the Check"}
				</Link>
				{state ? (
					<>
						{" · "}
						<Badge
							variant={
								state === "passed"
									? "success"
									: state === "failed"
										? "error"
										: "secondary"
							}
						>
							{WORK_CHECK_STATE_LABEL[state]}
						</Badge>
					</>
				) : null}
			</Text>
			{needsComputer ? (
				<Text as="p">
					<Link href="/install">Connect a computer</Link> so a separate agent
					can check the result.
				</Text>
			) : null}
		</div>
	);
}

export function WorkItemAcceptance({
	item,
	recommendation,
	isProposer = false,
	onWithdraw,
}: {
	item: WorkItem;
	recommendation?: string;
	isProposer?: boolean;
	/** Set when the reader proposed this task and may take it back. */
	onWithdraw?: () => void;
}) {
	const [declining, setDeclining] = useState(false);
	const role = useOsOperationalContext().data?.authority?.role;
	const client = useQueryClient();
	const savingAssignment =
		useIsMutating({
			mutationKey: [
				...osQuery.workItems.updateSpecification.mutationKey(),
				item.id,
			],
		}) > 0;
	const accept = useMutation({
		mutationFn: () =>
			osApi.workItems.accept({
				id: item.id,
				expectedWorkItemVersion: item.version,
				acceptanceContract: item.acceptanceContract ?? {
					version: 1,
					doneLooksLike: item.title,
				},
			}),
		onSuccess: (workItem) => {
			client.setQueryData<GetWorkItemResult>(
				workItemDetailQueryOptions(item.id).queryKey,
				(current) =>
					current && current.workItem.version <= workItem.version
						? { ...current, workItem, canWithdraw: false }
						: current,
			);
			toast.success(OS_COPY.work.acceptSaved);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
		// The answer can be lost after the task was accepted: show what is true.
		onError: () =>
			client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
		// The Accept button leaves with the proposal.
		onSettled: () => void focusWhenDropped(),
	});
	const mayDecide = role === "owner" || role === "admin";
	const tedis = useTaskTedis(mayDecide && item.executorType === "tedi").data;
	const tediId = workTediId(item) ?? tedis?.defaultTediId;
	const presentation = workProposalPresentation(
		item,
		mayDecide,
		isProposer,
		tedis &&
			tediId &&
			(tedis.data.find((tedi) => tedi.id === tediId)?.name ?? null),
	);
	const advice =
		presentation.recommendation ??
		sanitizeUntrustedText(recommendation ?? "").trim();
	if (!mayDecide)
		return (
			<div className="grid justify-items-start gap-3">
				<Text as="p">
					{presentation.question}{" "}
					{onWithdraw
						? "Until then, you can change its details, add a comment or withdraw it."
						: "Until then, you can read it and add a comment."}
				</Text>
				{onWithdraw && (
					<Button variant="secondary" onClick={onWithdraw}>
						Withdraw proposal
					</Button>
				)}
			</div>
		);
	return (
		<div className="grid gap-3">
			<Text as="p">{presentation.question}</Text>
			<ChoiceEffects
				choices={[
					{ label: OS_COPY.work.accept, effect: presentation.effects.accept },
					{ label: EXIT_LABELS.decline, effect: presentation.effects.decline },
				]}
				advice={advice || undefined}
			/>
			{mayDecide && (
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={savingAssignment}
						aria-disabled={accept.isPending || undefined}
						aria-busy={accept.isPending || undefined}
						className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
						onClick={() => {
							if (!accept.isPending) accept.mutate();
						}}
					>
						{accept.isPending ? OS_COPY.work.accepting : OS_COPY.work.accept}
					</Button>
					<Button
						variant="outline"
						disabled={accept.isPending}
						onClick={() => setDeclining(true)}
					>
						{EXIT_LABELS.decline}
					</Button>
				</div>
			)}
			{declining ? (
				<Suspense fallback={null}>
					<TriageDialog
						exit="decline"
						item={item}
						onClose={() => setDeclining(false)}
					/>
				</Suspense>
			) : null}
			{accept.isPaused ? (
				<Text as="p" role="label" tone="secondary" aria-live="polite">
					{OS_COPY.work.acceptWaiting}
				</Text>
			) : null}
			{accept.isError ? (
				<Text role="label" tone="error">
					{/* The API names what acceptance still needs. */}
					{errorMessage(accept.error, OS_COPY.work.acceptError)}
				</Text>
			) : null}
		</div>
	);
}

export function WorkItemLaneRetry({
	itemId,
	retry,
	ownerId,
	canDecide,
}: {
	itemId: string;
	retry: NonNullable<
		Awaited<ReturnType<typeof osApi.workItems.getReadiness>>["laneRetry"]
	>;
	ownerId?: string | null;
	canDecide?: boolean;
}) {
	return (
		<div className="grid gap-2">
			<Text as="p" tone="secondary">
				It failed too often, so someone must decide whether to try again.
			</Text>
			<Text as="p" className="whitespace-pre-wrap break-words">
				Last failure:{" "}
				{sanitizeUntrustedText(
					retry.summary?.trim() || "No failure summary was recorded.",
				)}
			</Text>
			<AllowOneMoreRun
				ownerId={ownerId}
				canDecide={canDecide}
				input={{
					id: itemId,
					attemptId: retry.attemptId,
					expectedWorkItemVersion: retry.workItemVersion,
					reason: canDecide
						? "Allowed one more run from Needs you."
						: "Allowed one more run from the task page.",
				}}
			/>
		</div>
	);
}

/** Work held by the run limit it shares with its parent and child Work. */
export function WorkItemRunLimit({
	itemId,
	runLimit,
	detail,
	ownerId,
}: {
	itemId: string;
	runLimit: NonNullable<
		Awaited<ReturnType<typeof osApi.workItems.getReadiness>>["runLimit"]
	>;
	detail?: string;
	ownerId?: string | null;
}) {
	return (
		<div className="grid gap-2">
			<Text as="p" tone="secondary" className="break-words">
				{detail
					? workStatusDetail(detail)
					: `Shared run limit reached: ${runLimit.used} of ${runLimit.limit} runs used.`}
			</Text>
			<AllowOneMoreRun
				ownerId={ownerId}
				input={{
					id: itemId,
					expectedWorkItemVersion: runLimit.workItemVersion,
					reason:
						"Allowed one more run past the shared limit from the task page.",
				}}
			/>
		</div>
	);
}

function AllowOneMoreRun({
	input,
	ownerId,
	canDecide,
}: {
	input: Parameters<typeof osApi.workItems.grantLaneAttempt>[0];
	ownerId?: string | null;
	canDecide?: boolean;
}) {
	const role = useOsOperationalContext().data?.authority?.role;
	const currentUserId = useContext(WorkActorOwnerContext);
	const allowed =
		canDecide ??
		(role === "owner" ||
			role === "admin" ||
			Boolean(ownerId && currentUserId === ownerId));
	const client = useQueryClient();
	const grant = useMutation({
		mutationFn: () => osApi.workItems.grantLaneAttempt(input),
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({
					queryKey: osQuery.workItems.key(),
				}),
				client.invalidateQueries({
					queryKey: osQuery.workInteractions.key({ type: "query" }),
				}),
			]),
	});
	return (
		<>
			{allowed ? (
				<Button
					size="sm"
					className="justify-self-start"
					disabled={grant.isPending || grant.isSuccess}
					onClick={() => grant.mutate()}
				>
					{grant.isSuccess
						? "Run allowed"
						: grant.isPending
							? "Allowing one more run…"
							: "Allow one more run"}
				</Button>
			) : null}
			{grant.isError ? (
				<Text as="p" role="label" tone="error">
					<span role="alert">
						{errorMessage(grant.error, "Could not allow another run.")}
					</span>
				</Text>
			) : null}
		</>
	);
}

/** The item's open approval request, decided here or opened on Approvals. */
export function WorkItemApprovalRequest({ itemId }: { itemId: string }) {
	const client = useQueryClient();
	const pending = useQuery(workItemPendingApprovalsQueryOptions(itemId));
	const row = pending.data?.data.find((entry) => entry.canDecide);
	const decide = useMutation({
		mutationFn: (decision: "approved" | "rejected") =>
			osApi.workApprovals.decide({
				proposalId: row!.proposal.id,
				expectedProposalVersion: row!.proposal.version,
				decision,
				rationale:
					decision === "approved"
						? "Approved on the task page."
						: "Rejected on the task page.",
			}),
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({
					queryKey: osQuery.workApprovals.listInbox.key({ type: "query" }),
				}),
				client.invalidateQueries({
					queryKey: workItemReadinessQueryOptions(itemId).queryKey,
				}),
			]),
	});
	const open = pending.data?.data[0];
	const href = open
		? `/work?tab=needs-you&type=approvals&proposal=${open.proposal.id}`
		: "/work?tab=needs-you&type=approvals";
	return (
		<div className="grid gap-2">
			{row ? (
				<Text as="p" className="m-0 break-words" role="label">
					{sanitizeUntrustedText(row.proposal.requestRationale)}
				</Text>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				{row ? (
					<>
						<Button
							size="sm"
							disabled={decide.isPending}
							onClick={() => decide.mutate("approved")}
						>
							Approve
						</Button>
						<Button
							size="sm"
							variant="secondary"
							disabled={decide.isPending}
							onClick={() => decide.mutate("rejected")}
						>
							Reject
						</Button>
					</>
				) : null}
				<Link href={href}>{OS_COPY.work.openApprovals}</Link>
			</div>
			{decide.error ? (
				<Text as="p" className="m-0" role="label" tone="error">
					{errorMessage(decide.error)}
				</Text>
			) : null}
		</div>
	);
}

export function WorkItemCompletion({
	itemId,
	handInVersion,
	requiresNote,
	earlierAnswer,
	queue,
	disabled,
}: {
	itemId: string;
	handInVersion?: number;
	requiresNote: boolean;
	earlierAnswer?: boolean;
	queue?: () => void;
	disabled?: boolean;
}) {
	const approval = handInVersion !== undefined;
	const label = earlierAnswer
		? germanCopy("Accept as it is", "Unverändert annehmen")
		: approval
			? germanCopy("Approve result", "Ergebnis freigeben")
			: OS_COPY.work.complete;
	const [open, setOpen] = useState(false);
	const [note, setNote] = useState("");
	const [queueError, setQueueError] = useState<unknown>(null);
	const client = useQueryClient();
	const complete = useMutation({
		mutationFn: () =>
			osApi.workItems.complete(
				approval
					? { id: itemId, expectedHandInVersion: handInVersion }
					: { id: itemId, ...(requiresNote ? { note: note.trim() } : {}) },
			),
		onSuccess: (workItem) => {
			setOpen(false);
			return showCompletedWork(client, workItem);
		},
	});
	return (
		<div className="flex flex-wrap gap-2">
			<Button
				disabled={disabled || complete.isPending}
				onClick={() => {
					complete.reset();
					setQueueError(null);
					setOpen(true);
				}}
			>
				{label}
			</Button>
			{approval && (
				<WorkHandInSendBack
					itemId={itemId}
					version={handInVersion}
					disabled={disabled || complete.isPending}
				/>
			)}
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={
					earlierAnswer
						? germanCopy(
								"Accept the earlier answer?",
								"Die frühere Antwort annehmen?",
							)
						: approval
							? germanCopy("Approve this result?", "Dieses Ergebnis freigeben?")
							: OS_COPY.work.completeTitle
				}
				description={
					earlierAnswer
						? germanCopy(
								"The agent answered the earlier task text. Accepting this answer marks the task complete.",
								"Der Agent hat die frühere Aufgabenbeschreibung beantwortet. Wenn du diese Antwort annimmst, wird die Aufgabe abgeschlossen.",
							)
						: approval
							? germanCopy(
									"This finishes the task. Tasks that wait for it can then start.",
									"Damit schließt du die Aufgabe ab. Aufgaben, die darauf warten, können dann starten.",
								)
							: requiresNote
								? germanCopy(
										"This finishes the task and its open check. Your note stays with the task.",
										"Damit schließt du die Aufgabe und ihre offene Prüfung ab. Deine Notiz bleibt bei der Aufgabe.",
									)
								: OS_COPY.work.completeDescription
				}
				confirmLabel={label}
				pendingLabel={OS_COPY.work.completing}
				cancelLabel={germanCopy("Cancel", "Abbrechen")}
				isPending={complete.isPending}
				error={
					queueError ??
					(complete.error && workStatusDetail(errorMessage(complete.error)))
				}
				confirmDisabled={disabled || (requiresNote && !note.trim())}
				onConfirm={() => {
					if (!queue) {
						complete.mutate();
						return;
					}
					try {
						queue();
						setOpen(false);
					} catch (error) {
						setQueueError(error);
					}
				}}
			>
				{complete.isPaused ? (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						{OS_COPY.work.completeWaiting}
					</Text>
				) : null}
				{requiresNote ? (
					<Textarea
						aria-label={germanCopy("Completion note", "Notiz zum Abschluss")}
						placeholder={germanCopy(
							"Why are you finishing this task?",
							"Warum schließt du diese Aufgabe ab?",
						)}
						value={note}
						maxLength={4000}
						disabled={complete.isPending}
						onChange={(event) => setNote(event.target.value)}
					/>
				) : null}
			</ConfirmDialog>
		</div>
	);
}
