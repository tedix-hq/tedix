import { isRecord } from "@tedix/api-contract/utils/is-record";
import { Textarea } from "@/components/kumo/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { type GetWorkItemResult } from "@tedix/api-contract/schemas/work-item-detail";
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
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { osQuery } from "@/lib/os-query-options";
import {
	workItemAttemptsQueryOptions,
	workItemDetailQueryOptions,
	workItemPendingApprovalsQueryOptions,
	workItemReadinessQueryOptions,
} from "@/lib/query-options/work";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workStatusDetail } from "@/lib/work-display";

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
	laneRetryAction,
	approvalAction,
	completeAction,
	escalatedReviewAction,
	checkLine,
	attemptState,
	latestRunOutcome,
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
	delegationStop?: ReactNode;
	disposition: WorkItem["disposition"];
	readiness?: {
		state: string;
		ready: boolean;
		reasons: Array<{ detail: string }>;
	};
	requirements: Pick<WorkItem, "requiredCapabilities" | "requiredAuthorities">;
	needsExecutor?: boolean;
	readyForRunner?: boolean;
	assignedTedi?: string;
	laneRetryAction?: ReactNode;
	/** The item's open approval request; defaults to a link to the queue. */
	approvalAction?: ReactNode;
	completeAction?: ReactNode;
	escalatedReviewAction?: ReactNode;
	checkLine?: ReactNode;
}) {
	// Say what is still needed, such as a second person's approval, unless the
	// reason only names the missing authority.
	const readinessDetail =
		readiness?.reasons[0] && formatCardTextDates(readiness.reasons[0].detail);
	const approvalDetail =
		readinessDetail && !/^Missing approval \S+$/.test(readinessDetail)
			? readinessDetail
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
					<Text as="p" tone="secondary">
						{OS_COPY.work.needsApproval}
					</Text>
					{approvalDetail ? (
						<Text as="p" className="m-0 basis-full break-words" role="label">
							{approvalDetail}
						</Text>
					) : null}
					{approvalAction ?? (
						<Link href="/work?tab=needs-you&type=approvals">
							{OS_COPY.work.openApprovals}
						</Link>
					)}
				</div>
			) : disposition === "accepted" &&
			  (attemptState === "running" || attemptState === "retrying") ? (
				<Text as="p" tone="secondary">
					{OS_COPY.work.inProgress}
				</Text>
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
			) : disposition === "accepted" ? (
				<Text as="p" tone="secondary">
					{needsExecutor && !readinessDetail
						? OS_COPY.work.needsExecutor
						: readyForRunner && readiness?.ready
							? OS_COPY.work.queuedForRunner
							: readiness?.ready
								? assignedTedi
									? `Waiting for ${sanitizeUntrustedText(assignedTedi)} to start.`
									: OS_COPY.work.ready
								: (readinessDetail ?? OS_COPY.work.waitingNextStep)}
				</Text>
			) : null}
			{requiredCapabilities.length || requiredAuthorities.length ? (
				<dl className="m-0 grid gap-2">
					{requiredCapabilities.length > 0 && (
						<div>
							<Text as="dt" role="label" tone="secondary">
								Required capabilities
							</Text>
							<Text as="dd" className="m-0 wrap-anywhere">
								{requiredCapabilities.join(", ")}
							</Text>
						</div>
					)}
					{requiredAuthorities.length > 0 && (
						<div>
							<Text as="dt" role="label" tone="secondary">
								Required authorities
							</Text>
							<Text as="dd" className="m-0 wrap-anywhere">
								{requiredAuthorities.join(", ")}
							</Text>
						</div>
					)}
				</dl>
			) : null}
			{completeAction}
			{escalatedReviewAction}
		</Surface>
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
	);
}

export function WorkItemAcceptance({
	item,
	recommendation,
	onWithdraw,
}: {
	item: WorkItem;
	recommendation?: string;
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
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
	});
	const mayDecide = role === "owner" || role === "admin";
	const presentation = workProposalPresentation(item, mayDecide);
	const advice =
		presentation.recommendation ??
		sanitizeUntrustedText(recommendation ?? "").trim();
	if (!mayDecide)
		return (
			<div className="grid justify-items-start gap-3">
				<Text as="p">{presentation.question}</Text>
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
				advice={advice}
			/>
			{mayDecide && (
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={accept.isPending || savingAssignment}
						onClick={() => accept.mutate()}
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
				Held after reaching the run failure limit.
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
}: {
	itemId: string;
	handInVersion?: number;
	requiresNote: boolean;
}) {
	const approval = handInVersion !== undefined;
	const label = approval ? "Approve result" : OS_COPY.work.complete;
	const [open, setOpen] = useState(false);
	const [note, setNote] = useState("");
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
			client.setQueryData<GetWorkItemResult>(
				workItemDetailQueryOptions(itemId).queryKey,
				(current) =>
					current && current.workItem.version <= workItem.version
						? { ...current, workItem, canComplete: false }
						: current,
			);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
	});
	return (
		<div className="flex flex-wrap gap-2">
			<Button
				disabled={complete.isPending}
				onClick={() => {
					complete.reset();
					setOpen(true);
				}}
			>
				{label}
			</Button>
			{approval && (
				<WorkHandInSendBack
					itemId={itemId}
					version={handInVersion}
					disabled={complete.isPending}
				/>
			)}
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={approval ? "Approve this Work?" : OS_COPY.work.completeTitle}
				description={
					approval
						? "Approval completes this Work and releases dependent items."
						: requiresNote
							? "Complete the Work and any linked pending Check. Your note will be recorded in Work history."
							: OS_COPY.work.completeDescription
				}
				confirmLabel={label}
				pendingLabel={OS_COPY.work.completing}
				isPending={complete.isPending}
				error={complete.error && workStatusDetail(errorMessage(complete.error))}
				confirmDisabled={requiresNote && !note.trim()}
				onConfirm={() => complete.mutate()}
			>
				{requiresNote ? (
					<Textarea
						aria-label="Completion note"
						placeholder="Why are you completing this Work?"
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
