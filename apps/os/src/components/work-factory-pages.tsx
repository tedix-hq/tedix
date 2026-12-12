import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WorkItemRelations } from "@/components/work-item-relations";
import { LoadingArea } from "@/components/loading-area";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { WORK_ITEM_TABS, type WorkItemTab } from "@/lib/work-route-search";
import { Textarea } from "@/components/kumo/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import { workActorReference } from "@/lib/work-actor";
import { WorkExecutorChoice } from "@/components/work-dispatch-app";
import {
	type GetWorkItemResult,
	type WorkItem,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-items";
import type { Project } from "@tedix/api-contract/contracts/projects";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ComponentProps, type ReactNode, useState } from "react";
import * as z from "zod";
import { WorkItemDescription } from "@/components/work-item-description";
import { WorkItemSources } from "@/components/work-item-sources";
import {
	commentEditedAt,
	WorkItemCommentBody,
} from "@/components/work-item-comment-body";
import { WorkItemCommentComposer } from "@/components/work-item-comment-composer";
import { WorkHandInSendBack } from "@/components/work-hand-in-send-back";
import { WorkRequestCheck } from "@/components/work-request-check";
import { WorkItemEscalatedReviewDecision } from "@/components/work-item-escalated-review";
import { WorkItemFilingUndo } from "@/components/work-item-filing-undo";
import { WorkItemRunSection } from "@/components/work-item-run-section";
import { WorkItemRulesSection } from "@/components/work-item-rules-section";
import { WorkItemSpecificationEditor } from "@/components/work-item-specification-editor";
import { WorkItemOwnerEditor } from "@/components/work-item-owner-editor";
import { OS_COPY } from "@/shared/os-copy";
import {
	isLiveAttempt,
	WORK_CHECK_STATE_LABEL,
	workCheckState,
} from "@/lib/work-check-state";
import {
	plainWorkText,
	workChecklist,
	workDate,
	workDue,
	workReminders,
} from "@/lib/work-detail";
import { readWorkAttemptTelemetry } from "@/lib/work-attempt-telemetry";
import { Link } from "@/components/kumo/link";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { attemptCommits } from "@/components/agent-run-card";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Collection,
	PageBack,
	PageSection,
	SectionCollection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { useWorkItemWebMcpTools } from "@/components/work-item-webmcp-tools";
import { ProjectTargetDate } from "@/components/project-target-date";
import {
	isProjectOverdue,
	projectTargetLabel,
} from "@/lib/project-target-date";
import { WorkRoutingHistory } from "@/components/routing-history";
import {
	ReverseWorkProposalVerdict,
	WorkProposalVerdictDetails,
	WorkProposalVerdictEventDetails,
} from "@/components/work-proposal-verdict";
import { WorkRepositoryReview } from "@/components/work-repository-review";
import { usePushConversation } from "@/lib/use-push-conversation";
import {
	formatPercent,
	useOsFormattingPreferences,
	sentenceCase,
} from "@/lib/format";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import type { RoutingModeSource } from "@tedix/api-contract/schemas/routing-mode";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	osQuery,
	workItemAttemptsQueryOptions,
	workItemChildrenQueryOptions,
	workItemDetailQueryOptions,
	workItemEventsQueryOptions,
	workItemEvidenceQueryOptions,
	workItemRoutingModeQueryOptions,
	workEvidencePreviewQueryOptions,
	workItemPendingApprovalsQueryOptions,
	workItemReadinessQueryOptions,
	workProposalVerdictQueryOptions,
} from "@/lib/os-query-options";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { absoluteDate, absoluteTime, relativeTime } from "@/lib/time";
import { useDocumentTitle } from "@/lib/use-document-title";
import { workPrincipalTooltip, workStatusDetail } from "@/lib/work-display";
import {
	PageControls,
	useCursorPaging,
	useWorkPrincipalNames,
} from "./work-operations-shared";

const PROJECTION_FAILURE_FALLBACK =
	"This list could not be loaded. Try again; if it keeps failing, ask an administrator to check the service status.";

const WORK_LIST_HREF = "/work?tab=planned";

function WorkItemBack() {
	return <PageBack render={<Link href={WORK_LIST_HREF} />}>All work</PageBack>;
}

const WORK_ITEM_TAB_LABELS: Record<WorkItemTab, string> = {
	overview: "Overview",
	runs: "Runs",
	activity: "Activity",
	evidence: "Evidence",
	children: "Children",
};

/** The route's pending frame: the detail layout's skeleton, never a spinner. */
export function WorkItemPending() {
	return (
		<DetailLayout
			back={<WorkItemBack />}
			isPending
			tabs={
				<div
					aria-hidden
					className="flex gap-4 border-kumo-hairline border-b pb-2"
				>
					{WORK_ITEM_TABS.map((tab) => (
						<Skeleton key={tab} className="h-5 w-16" />
					))}
				</div>
			}
			summary={<Skeleton className="h-64 w-full rounded-lg" />}
		>
			<WorkListSkeleton rows={4} label="Loading Work item" />
		</DetailLayout>
	);
}

type WorkAttemptLedgerRow = {
	id: string;
	runtimeState: string;
	executorType: string;
	executorId: string;
	attemptNumber: number;
} & WorkAttemptActivityFields;

/** Every run on this page of the ledger, with its raw Attempt ID behind copy. */
function WorkRunsLedger({
	workItemId,
	attempts,
	error,
	onRetry,
	retrying,
	controls,
	principalNames,
	repositoryWorkspaceId,
	focusAttemptId,
	focusFilePath,
}: {
	workItemId: string;
	attempts: WorkAttemptLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
	principalNames?: PrincipalNames;
	repositoryWorkspaceId?: string;
	focusAttemptId?: string;
	focusFilePath?: string;
}) {
	useOsFormattingPreferences();
	return (
		<SectionCollection
			title={`All runs (${attempts.length})`}
			description="Who worked on this task and how each run ended."
			empty="No runs yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Runs unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : attempts.length ? (
				attempts.map((attempt) => (
					<li
						className="flex min-w-0 flex-wrap items-center justify-between gap-3"
						key={attempt.id}
						id={`attempt-${attempt.id}`}
					>
						<div className="grid min-w-0 gap-0.5">
							<Text weight="medium">Run {attempt.attemptNumber}</Text>
							<Text role="label" tone="secondary">
								{workPrincipalTooltip(
									attempt.executorType,
									attempt.executorId,
									principalNames,
								)}
							</Text>
							<WorkAttemptActivity attempt={attempt} />
							<CopyableId value={attempt.id} label="Attempt ID" />
						</div>
						<Badge variant="outline">
							{sentenceCase(attempt.runtimeState)}
						</Badge>
						{attempt.metadata?.repository ? (
							<WorkRepositoryReview
								workItemId={workItemId}
								attempt={attempt}
								canvasWorkspaceId={repositoryWorkspaceId}
								initialOpen={Boolean(
									focusAttemptId === attempt.id && focusFilePath,
								)}
								initialFilePath={
									focusAttemptId === attempt.id ? focusFilePath : undefined
								}
							/>
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}

type WorkEvidenceLedgerRow = {
	id: string;
	uri: string;
	label: string | null;
	kind: string;
	claimKey: string;
	disposition: string;
	reference?: {
		kind: string;
		status: string;
		reason?: string | null;
		bundleDigestKind?: string | null;
	};
};

/** Supporting records submitted for this Work, with their review state. */
function WorkEvidenceLedger({
	workItemId,
	evidence,
	error,
	onRetry,
	retrying,
	controls,
}: {
	workItemId: string;
	evidence: WorkEvidenceLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
}) {
	return (
		<SectionCollection
			title={`Supporting records (${evidence.length})`}
			description="Saved records may still need to be reviewed."
			empty="No supporting records submitted yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Supporting records unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : evidence.length ? (
				evidence.map((record) => (
					<li className="grid min-w-0 gap-2" key={record.id}>
						<div className="flex min-w-0 items-center justify-between gap-3">
							<div className="min-w-0 flex-1">
								<EvidenceReference
									uri={record.uri}
									label={record.label ?? sentenceCase(record.kind)}
									compact
								/>
								<Text role="label" tone="secondary">
									{sentenceCase(record.claimKey)}
								</Text>
								<EvidenceTrustBadge
									reference={
										record.reference ?? {
											kind: "unsupported",
											status: "unavailable",
										}
									}
								/>
							</div>
							<Badge variant={evidenceDispositionVariant(record.disposition)}>
								{sentenceCase(record.disposition)}
							</Badge>
						</div>
						{record.reference ? (
							<EvidencePreview workItemId={workItemId} evidenceId={record.id} />
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}

type WorkEventRow = {
	payload?: Record<string, unknown>;
	id: string;
	eventType: string;
	actorType: string;
	actorId: string;
	occurredAt: string;
};

/** Lifecycle events, newest move undoable while it still applies. */
function WorkHistory({
	events,
	filingUndoItem,
	principalNames,
}: {
	events: WorkEventRow[];
	/** Set when the viewer may undo a filing change now (owner/admin, open Work, no live run). */
	filingUndoItem?: ComponentProps<typeof WorkItemFilingUndo>["item"] & {
		projectId: string | null;
	};
	principalNames?: PrincipalNames;
}) {
	useOsFormattingPreferences();
	const eventActorName = (type: string, id: string) =>
		workPrincipalTooltip(type, id, principalNames);
	// Only the newest project move can be undone, and only while the item still
	// sits where that move put it; events arrive newest first or last, so pick by time.
	const newestMove = events
		.filter(
			(event) =>
				event.eventType === "work.specification_updated" &&
				isRecord(event.payload?.projectMove),
		)
		.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
	const move = newestMove?.payload?.projectMove as
		| { from: string | null; to: string | null }
		| undefined;
	const undoEventId =
		filingUndoItem && move && move.to === filingUndoItem.projectId
			? newestMove?.id
			: undefined;
	return (
		<SectionCollection
			title="History"
			description="Lifecycle changes recorded for this Work item."
			empty="No lifecycle events recorded."
		>
			{events.length
				? events.map((event) => (
						<li className="min-w-0" key={event.id}>
							<WorkActorAvatar
								actor={workActorReference(event.actorType, event.actorId)}
								name={eventActorName(event.actorType, event.actorId)}
							/>
							<Text weight="medium">
								{sentenceCase(event.eventType.replaceAll(".", "_"))}
							</Text>
							<WorkProposalVerdictEventDetails payload={event.payload} />
							{filingUndoItem && move && event.id === undoEventId ? (
								<WorkItemFilingUndo
									item={filingUndoItem}
									restoreProjectId={move.from}
								/>
							) : null}
							{event.payload &&
							isRecord(event.payload.priority) &&
							typeof event.payload.priority.to === "string" ? (
								<Text>
									Priority: {String(event.payload.priority.from ?? "unset")} →{" "}
									{event.payload.priority.to}
								</Text>
							) : null}
							<Text role="label" tone="secondary">
								{eventActorName(event.actorType, event.actorId)} ·{" "}
								<time
									dateTime={event.occurredAt}
									title={absoluteTime(event.occurredAt)}
								>
									{absoluteTime(event.occurredAt)}
								</time>
							</Text>
						</li>
					))
				: undefined}
		</SectionCollection>
	);
}

function evidenceTrustLabel(reference: {
	kind: string;
	status: string;
	bundleDigestKind?: string | null;
}) {
	if (reference.kind === "external_https") return "Unverified external";
	if (reference.status === "unverified_legacy") return "Unverified legacy";
	if (reference.status !== "available") return "Source access unavailable";
	if (reference.kind === "output_revision") return "Exact output revision";
	if (reference.bundleDigestKind === "manifest")
		return "Saved artifact · manifest digest";
	return "Saved artifact";
}

function EvidenceTrustBadge({
	reference,
}: {
	reference: { kind: string; status: string; bundleDigestKind?: string | null };
}) {
	return (
		<Badge variant={reference.status === "available" ? "success" : "outline"}>
			{evidenceTrustLabel(reference)}
		</Badge>
	);
}

function EvidencePreview({
	workItemId,
	evidenceId,
}: {
	workItemId: string;
	evidenceId: string;
}) {
	const preview = useQuery({
		...workEvidencePreviewQueryOptions(workItemId, evidenceId),
		enabled: false,
	});
	return (
		<div className="grid gap-2">
			<Button
				size="sm"
				variant="secondary"
				onClick={() => void preview.refetch()}
				disabled={preview.isFetching}
			>
				{preview.isFetching ? "Loading preview…" : "Preview record"}
			</Button>
			<EvidencePreviewResult
				failed={preview.isError}
				preview={preview.data}
				error={preview.error}
				onRetry={() => preview.refetch({ cancelRefetch: false })}
				retrying={preview.isFetching}
			/>
		</div>
	);
}

function EvidencePreviewResult({
	error,
	onRetry,
	retrying,
	failed,
	preview,
}: {
	failed: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	preview:
		| {
				status: "available";
				text: string;
				truncated: boolean;
				imageDataUrl?: string;
		  }
		| { status: "external" }
		| { status: "unavailable" }
		| undefined;
}) {
	if (failed) {
		return (
			<LoadError
				title="Preview request failed"
				error={error}
				help="Tedix could not load this preview. Retry without changing the record."
				onRetry={onRetry}
				retrying={retrying}
			/>
		);
	}
	return preview?.status === "available" ? (
		<>
			<Surface className="max-h-64 overflow-auto p-3">
				{preview.imageDataUrl ? (
					<img
						src={preview.imageDataUrl}
						alt={OS_COPY.feed.evidencePreview}
						className="max-w-full"
					/>
				) : (
					<Text
						as="pre"
						role="body"
						className="whitespace-pre-wrap break-words"
					>
						{preview.text}
					</Text>
				)}
			</Surface>
			{preview.truncated ? (
				<Text role="label" tone="secondary">
					Preview truncated at 50 KiB. Open the source for the complete record.
				</Text>
			) : null}
		</>
	) : preview?.status === "external" ? (
		<Alert>
			<AlertTitle>Unverified external record</AlertTitle>
			<AlertDescription>
				Open the external source to inspect it. Tedix has not verified its
				bytes.
			</AlertDescription>
		</Alert>
	) : preview?.status === "unavailable" ? (
		<Alert variant="destructive">
			<AlertTitle>Preview unavailable</AlertTitle>
			<AlertDescription>
				Source access is unavailable or the record can still change.
			</AlertDescription>
		</Alert>
	) : null;
}

export function dispositionVariant(disposition: WorkItem["disposition"]) {
	if (disposition === "completed") return "success" as const;
	if (disposition === "cancelled") return "outline" as const;
	if (disposition === "accepted") return "secondary" as const;
	return "warning" as const;
}

type WorkItemSummary = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "workKind"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "createdAt"
	| "updatedAt"
>;

type PrincipalNames = ReadonlyMap<string, string>;

/**
 * The accountable owner's display name, resolved from the `type:id` name map
 * (people by Descope user id, tedis by id). Opaque identifiers stay hidden
 * while names load or when the reader cannot list members.
 */
export function workOwnerName(
	type: string | null | undefined,
	id: string | null,
	names: PrincipalNames = new Map(),
): string {
	if (!id) return OS_COPY.work.unassigned;
	const named = type
		? names.get(`${type}:${id}`)
		: (names.get(`user:${id}`) ??
			names.get(`tedi:${id}`) ??
			names.get(`external_agent:${id}`));
	return named ?? OS_COPY.work.ownerUnavailable;
}

function workOwnerTitle(
	type: string | null | undefined,
	id: string | null,
	names?: PrincipalNames,
): string {
	return `${OS_COPY.work.owner}: ${workOwnerName(type, id, names)}`;
}

type WorkItemReadiness =
	| { status: "evaluated"; state: string; ready: boolean }
	| { status: "evaluating" | "unavailable" };

function ReadinessStatus({ state }: { state?: WorkItemReadiness }) {
	if (state?.status === "evaluated") {
		return (
			<Badge variant={state.ready ? "success" : "warning"}>
				{sentenceCase(state.state)}
			</Badge>
		);
	}
	if (state?.status === "evaluating") {
		return <Badge variant="outline">Evaluating gates</Badge>;
	}
	if (state?.status === "unavailable") {
		return <Badge variant="error">Gates unavailable</Badge>;
	}
	return <span className="text-kumo-subtle">Not evaluated</span>;
}

export function WorkItemStatusSummary({
	disposition,
	accountableOwnerType,
	accountableOwnerId,
	principalNames,
	readiness,
	requirements: { requiredCapabilities, requiredAuthorities },
	needsExecutor,
	readyForRunner,
	acceptAction,
	laneRetryAction,
	approvalAction,
	completeAction,
	escalatedReviewAction,
	checkLine,
	attemptState,
	latestRunOutcome,
	showStatus = true,
}: {
	/** False where the page header already shows the status badge. */
	showStatus?: boolean;
	/** Runtime state of the newest Attempt, when one is known. */
	attemptState?: string | null;
	/** How the newest run ended, when it has. */
	latestRunOutcome?: string | null;
	disposition: WorkItem["disposition"];
	accountableOwnerType?: string | null;
	accountableOwnerId: string | null;
	principalNames?: PrincipalNames;
	readiness?: {
		state: string;
		ready: boolean;
		reasons: Array<{ detail: string }>;
	};
	requirements: Pick<WorkItem, "requiredCapabilities" | "requiredAuthorities">;
	needsExecutor?: boolean;
	readyForRunner?: boolean;
	acceptAction?: ReactNode;
	laneRetryAction?: ReactNode;
	/** The item's open approval request; defaults to a link to the queue. */
	approvalAction?: ReactNode;
	completeAction?: ReactNode;
	escalatedReviewAction?: ReactNode;
	checkLine?: ReactNode;
}) {
	const owner = workOwnerName(
		accountableOwnerType,
		accountableOwnerId,
		principalNames,
	);
	const firstName =
		owner === OS_COPY.work.ownerUnavailable || owner === OS_COPY.work.unassigned
			? "The owner"
			: owner.split(/\s+/)[0]!;
	// Say what is still needed, such as a second person's approval, unless the
	// reason only names the missing authority.
	const readinessDetail = readiness?.reasons[0]?.detail;
	const approvalDetail =
		readinessDetail && !/^Missing approval \S+$/.test(readinessDetail)
			? readinessDetail
			: null;
	return (
		<Surface
			render={<section />}
			tier="panel"
			aria-label="Work item status"
			className="grid gap-3 p-4"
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
			{disposition === "proposed" ? (
				<div className="flex flex-wrap items-center gap-3">
					<Text as="p" tone="secondary">
						{OS_COPY.work.needsAcceptance(firstName)}
					</Text>
					{acceptAction}
				</div>
			) : disposition === "accepted" && laneRetryAction ? (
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
			) : disposition === "accepted" ? (
				<Text as="p" tone="secondary">
					{needsExecutor && !readinessDetail
						? OS_COPY.work.needsExecutor
						: readyForRunner && readiness?.ready
							? OS_COPY.work.queuedForRunner
							: readiness?.ready
								? OS_COPY.work.ready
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
function WorkItemCheckLine({ item }: { item: WorkItem }) {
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
		? checkAttempts.data && workCheckState(checkAttempts.data.data)
		: verdict?.verdict === "pass"
			? "passed"
			: "failed";
	return (
		<Text as="p" tone="secondary">
			<span>Check: </span>
			<Link variant="record" href={`/work/items/${otherId}`}>
				{title ?? "Open the Check"}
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

export function WorkItemAcceptance({ item }: { item: WorkItem }) {
	const role = useOsOperationalContext().data?.authority?.role;
	const client = useQueryClient();
	const accept = useMutation({
		mutationFn: () =>
			osApi.workItems.accept({
				id: item.id,
				acceptanceContract: item.acceptanceContract ?? {
					version: 1,
					doneLooksLike: item.title,
				},
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			}),
	});
	// The API accepts for an organization owner or admin, whoever owns the
	// Work: a tedi's proposal needs a person who may accept it.
	if (role !== "owner" && role !== "admin") return null;
	return (
		<div className="grid gap-1">
			<Button disabled={accept.isPending} onClick={() => accept.mutate()}>
				{accept.isPending ? OS_COPY.work.accepting : OS_COPY.work.accept}
			</Button>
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
}: {
	itemId: string;
	retry: NonNullable<
		Awaited<ReturnType<typeof osApi.workItems.getReadiness>>["laneRetry"]
	>;
}) {
	const role = useOsOperationalContext().data?.authority?.role;
	const client = useQueryClient();
	const grant = useMutation({
		mutationFn: () =>
			osApi.workItems.grantLaneAttempt({
				id: itemId,
				attemptId: retry.attemptId,
				expectedWorkItemVersion: retry.workItemVersion,
				reason: "Allowed one more run from the Work Item page.",
			}),
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({
					queryKey: osQuery.workItems.key({ type: "query" }),
				}),
				client.invalidateQueries({
					queryKey: osQuery.workInteractions.key({ type: "query" }),
				}),
			]),
	});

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
			{role === "owner" || role === "admin" ? (
				<Button
					size="sm"
					className="justify-self-start"
					disabled={grant.isPending}
					onClick={() => grant.mutate()}
				>
					{grant.isPending ? "Allowing one more run…" : "Allow one more run"}
				</Button>
			) : null}
			{grant.isError ? (
				<Text as="p" role="label" tone="error">
					<span role="alert">
						{errorMessage(grant.error, "Could not allow another run.")}
					</span>
				</Text>
			) : null}
		</div>
	);
}

/** The item's open approval request, decided here or opened on Approvals. */
function WorkItemApprovalRequest({ itemId }: { itemId: string }) {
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
						? "Approved on the Work item page."
						: "Rejected on the Work item page.",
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

function WorkItemCompletion({
	itemId,
	handInVersion,
	requiresNote,
}: {
	itemId: string;
	handInVersion?: number;
	requiresNote: boolean;
}) {
	const approval = handInVersion !== undefined;
	const label = approval ? "Approve hand-in" : OS_COPY.work.complete;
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
				queryKey: osQuery.workItems.key({ type: "query" }),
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

export function WorkItemsTable({
	items,
	principalNames,
	readiness,
	showDisposition = true,
	showReadiness = true,
}: {
	items: WorkItemSummary[];
	/** `type:id` → display name, from {@link useWorkPrincipalNames}. */
	principalNames?: PrincipalNames;
	readiness?: Map<string, WorkItemReadiness>;
	showDisposition?: boolean;
	showReadiness?: boolean;
}) {
	useOsFormattingPreferences();
	return (
		<Table
			scrollLabel="Work queue"
			mobileLayout="stacked"
			className={
				showDisposition
					? "table-fixed sm:min-w-[44rem] xl:min-w-[54rem]"
					: "table-fixed sm:min-w-[38rem] xl:min-w-[48rem]"
			}
		>
			<TableHeader>
				<TableRow>
					<TableHead
						scope="col"
						className={
							showDisposition ? "w-[42%] xl:w-[34%]" : "w-[50%] xl:w-[40%]"
						}
					>
						Outcome
					</TableHead>
					{showDisposition ? (
						<TableHead scope="col" className="w-[15%] xl:w-[12%]">
							Status
						</TableHead>
					) : null}
					{showReadiness ? (
						<TableHead
							scope="col"
							className={
								showDisposition ? "w-[15%] xl:w-[12%]" : "w-[20%] xl:w-[15%]"
							}
						>
							Readiness
						</TableHead>
					) : null}
					<TableHead
						scope="col"
						className={
							showDisposition ? "w-[12%] xl:w-[11%]" : "w-[14%] xl:w-[14%]"
						}
					>
						Kind
					</TableHead>
					<TableHead scope="col" className="hidden xl:table-cell xl:w-[21%]">
						{OS_COPY.work.owner}
					</TableHead>
					<TableHead scope="col" className="w-[16%] xl:w-[10%]">
						Updated
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((item) => {
					const state = readiness?.get(item.id);
					const updatedAt = item.updatedAt ?? item.createdAt;
					const ownerName = workOwnerName(
						item.accountableOwnerType,
						item.accountableOwnerId,
						principalNames,
					);
					const ownerTitle = workOwnerTitle(
						item.accountableOwnerType,
						item.accountableOwnerId,
						principalNames,
					);
					return (
						<TableRow key={item.id} className="group">
							<TableCell className="py-2! whitespace-normal">
								<Link
									variant="record"
									href={`/work/items/${item.id}`}
									className="font-medium max-sm:flex max-sm:min-h-11 max-sm:items-center max-sm:py-1"
								>
									<span className="wrap-anywhere sm:line-clamp-2">
										{item.title}
									</span>
								</Link>
								<div className="hidden min-w-0 items-center gap-1.5 sm:flex xl:hidden">
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="truncate"
										title={ownerTitle}
									>
										{ownerName}
									</Text>
								</div>
							</TableCell>
							{showDisposition ? (
								<TableCell className="py-2!" label="Status">
									<Badge variant={dispositionVariant(item.disposition)}>
										{OS_COPY.work.dispositions[item.disposition]}
									</Badge>
								</TableCell>
							) : null}
							{showReadiness ? (
								<TableCell className="py-2!" label="Readiness">
									<ReadinessStatus state={state} />
								</TableCell>
							) : null}
							<TableCell className="py-2!" label="Kind">
								{OS_COPY.work.kinds[item.workKind] ?? OS_COPY.work.kinds.other}
							</TableCell>
							<TableCell
								className="py-2! sm:hidden xl:table-cell xl:truncate"
								label={OS_COPY.work.owner}
								title={ownerTitle}
							>
								{ownerName}
							</TableCell>
							<TableCell className="py-2!" label="Updated">
								<time dateTime={updatedAt} title={absoluteTime(updatedAt)}>
									{absoluteDate(updatedAt)}
								</time>
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

/** The project's brief: its description, shown verbatim with line breaks. */
export function ProjectBrief({ description }: { description: string | null }) {
	const brief = description?.trim();
	return (
		<section aria-label="Brief" className="grid gap-1">
			<Text as="h2" role="label" tone="secondary">
				Brief
			</Text>
			{brief ? (
				<Text as="p" role="body" className="m-0 whitespace-pre-line">
					{brief}
				</Text>
			) : (
				<Text as="p" role="body" tone="secondary" className="m-0">
					This project has no brief yet.
				</Text>
			)}
		</section>
	);
}

type ProjectProgress = {
	total: number;
	byDisposition: Record<string, number>;
	truncated: boolean;
};

/** "10 of 11 Work items done", counting neither cancelled items nor drafts twice. */
function projectProgressCopy(progress: ProjectProgress | undefined): {
	value: string;
	description?: string;
} {
	if (!progress) return { value: "Unavailable" };
	const count = (key: string) => progress.byDisposition[key] ?? 0;
	const planned = progress.total - count("cancelled");
	if (planned <= 0) return { value: "No Work items yet" };
	const prefix = progress.truncated ? "At least " : "";
	const open = count("accepted");
	const proposed = count("proposed");
	const rest = [
		open ? `${open} open` : null,
		proposed ? `${proposed} not yet accepted` : null,
	].filter(Boolean);
	return {
		value: `${prefix}${count("completed")} of ${planned} Work items done`,
		...(rest.length ? { description: rest.join(" · ") } : {}),
	};
}

/**
 * Status, progress and target date. With a `projectId` the target date is
 * editable and always offered; without one it shows only when set.
 */
export function ProjectSummary({
	status,
	progress,
	targetDate,
	projectId,
}: {
	status: Project["status"];
	progress?: ProjectProgress;
	targetDate: string | null;
	projectId?: string;
}) {
	useOsFormattingPreferences();
	const { value, description } = projectProgressCopy(progress);
	const target = projectTargetLabel(targetDate);
	const overdue = isProjectOverdue({ status, targetDate });
	const showTarget = Boolean(projectId || target);
	return (
		<MetricGrid
			columns={showTarget ? 3 : 2}
			appearance="inline"
			aria-label="Project summary"
		>
			<MetricItem label="Status" value={sentenceCase(status)} />
			<MetricItem
				label="Progress"
				value={value}
				description={description}
				valueClassName="tabular-nums"
			/>
			{showTarget ? (
				<MetricItem
					label="Target date"
					value={
						projectId ? (
							<ProjectTargetDate
								projectId={projectId}
								targetDate={targetDate}
							/>
						) : (
							target
						)
					}
					description={overdue ? "This date has passed" : undefined}
				/>
			) : null}
		</MetricGrid>
	);
}

export function safeEvidenceHref(uri: string): string | null {
	try {
		const parsed = new URL(uri);
		return parsed.protocol === "https:" ? parsed.href : null;
	} catch {
		return null;
	}
}

export function EvidenceReference({
	uri,
	label,
	className,
	compact = false,
}: {
	uri: string;
	label: string;
	className?: string;
	compact?: boolean;
}) {
	const href = safeEvidenceHref(uri);
	if (href)
		return (
			<Link href={href} className={className}>
				{label}
			</Link>
		);
	return (
		<span
			className={className ? `grid gap-0.5 ${className}` : "grid gap-0.5"}
			title={compact ? uri : undefined}
		>
			<span>{label}</span>
			{compact ? (
				<ClipboardText
					size="sm"
					text={compactEvidenceUri(uri)}
					textToCopy={uri}
					className="max-w-full"
				/>
			) : (
				<Text as="code" role="label" tone="secondary" className="break-all">
					{uri}
				</Text>
			)}
		</span>
	);
}

function compactEvidenceUri(uri: string): string {
	if (uri.length <= 52) return uri;
	return `${uri.slice(0, 35)}…${uri.slice(-14)}`;
}

type WorkAttemptActivityFields = {
	executorSessionId?: string | null;
	externalSessionKey?: string | null;
	heartbeatAt?: string | null;
	expiresAt?: string | null;
	finishedAt?: string | null;
	summary?: string | null;
	metadata?: Record<string, unknown>;
	runnerMetrics?: Record<string, unknown>;
};

function workAttemptSessionLabel(session: string): string {
	if (!session.startsWith("codex:")) return "Agent session";
	const slug =
		/^codex:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[-:]([a-z][a-z0-9-]*)$/i.exec(
			session,
		)?.[1];
	return slug ? `Codex chat · ${slug}` : "Codex chat";
}

function WorkAttemptActivity({
	attempt,
}: {
	attempt: WorkAttemptActivityFields;
}) {
	useOsFormattingPreferences();
	const session = attempt.externalSessionKey || attempt.executorSessionId;
	const timestamp = attempt.finishedAt ?? attempt.heartbeatAt;
	const telemetry = readWorkAttemptTelemetry(attempt);
	const overdue =
		!attempt.finishedAt &&
		attempt.expiresAt &&
		Date.parse(attempt.expiresAt) <= Date.now();
	return (
		<Collapsible className="grid gap-0.5 whitespace-normal">
			{overdue ? (
				<Text as="span" role="label" tone="secondary">
					Update overdue
				</Text>
			) : null}
			<Text as="span" role="label" tone="secondary">
				{timestamp ? (
					<>
						{attempt.finishedAt ? "Finished" : "Last update"}{" "}
						<time dateTime={timestamp} title={absoluteTime(timestamp)}>
							{absoluteTime(timestamp)}
						</time>
					</>
				) : (
					"Activity time not recorded"
				)}
			</Text>
			<Text as="span" role="label" tone="secondary" className="break-words">
				Runner {telemetry.runner ?? "not recorded"} · Routing rule{" "}
				{telemetry.routingRule ?? "not recorded"}
			</Text>
			{telemetry.summaryLine ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="tabular-nums"
					data-attempt-telemetry=""
				>
					{telemetry.summaryLine}
				</Text>
			) : null}
			{!telemetry.model ? (
				<Text as="span" role="label" tone="secondary">
					Model not recorded
				</Text>
			) : null}
			<Text as="span" role="label" tone="secondary" className="break-words">
				{telemetry.routingReason ?? "No routing reason was recorded."}
			</Text>
			<CollapsibleDefaultTrigger>Session details</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent keepMounted>
				<Text as="span" role="label" tone="secondary" className="break-all">
					{session ? workAttemptSessionLabel(session) : "Session not recorded"}
				</Text>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function attemptOutcomeLabel(attempt: {
	outcome: string | null;
	runtimeState: string;
}) {
	if (attempt.outcome) return sentenceCase(attempt.outcome);
	return ["queued", "running", "waiting", "retrying"].includes(
		attempt.runtimeState,
	)
		? "In progress"
		: "No recorded outcome";
}

function WorkRecordedOutcome({
	onRetry,
	retrying,
	attempt,
	pending = false,
	error,
}: {
	attempt?: {
		runtimeState: string;
		outcome: string | null;
	} & WorkAttemptActivityFields;
	pending?: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
}) {
	const commits = attemptCommits(attempt);
	return (
		<SectionCollection
			title="Recorded outcome"
			description="Work is marked complete. Check the latest run result and any published changes below."
			empty="No run result recorded."
		>
			<li className="grid gap-2">
				{error ? (
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Recorded outcome unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				) : pending ? (
					<LoadingArea className="h-16" label="Loading recorded outcome" />
				) : attempt ? (
					<>
						<Text weight="medium">
							Latest run: {sentenceCase(attempt.runtimeState)} ·{" "}
							{attemptOutcomeLabel(attempt)}
						</Text>
						<WorkAttemptActivity attempt={attempt} />
						{attempt.summary ? (
							<Text as="p" className="m-0 whitespace-pre-wrap break-words">
								{attempt.summary}
							</Text>
						) : null}
						{!attempt.finishedAt || !attempt.outcome ? (
							<Text as="p" role="label" tone="secondary">
								The latest run has no recorded outcome.
							</Text>
						) : null}
						<Text as="p" role="label" tone="secondary">
							Recorded commits
						</Text>
						{commits.shas.length ? (
							commits.shas.map((sha) => (
								<span key={sha} className="flex flex-wrap items-center gap-2">
									{commits.repository ? (
										<Link
											href={`https://github.com/${commits.repository}/commit/${sha}`}
											target="_blank"
											rel="noreferrer"
											className="font-mono"
										>
											{sha.slice(0, 7)}
										</Link>
									) : (
										<code>{sha.slice(0, 7)}</code>
									)}
									<ClipboardText
										text={sha}
										textToCopy={sha}
										size="sm"
										className="max-w-full"
									/>
								</span>
							))
						) : (
							<Text as="p" role="label" tone="secondary">
								No commits recorded for this run.
							</Text>
						)}
					</>
				) : (
					<Text as="p" role="body" tone="secondary">
						The task is closed. No run result or deployment is recorded here.
					</Text>
				)}
			</li>
		</SectionCollection>
	);
}

const ROUTING_MODE_SOURCE_COPY: Record<RoutingModeSource, string> = {
	work_item: "pinned on this Work Item",
	project: "pinned on this Work Item's project",
	organization: "set for the organization",
	default: "the default, because nothing is set",
};

/** Which routing mode the next run of this Work Item uses, and where it comes from. */
function WorkItemRoutingMode({ itemId }: { itemId: string }) {
	const resolved = useQuery(workItemRoutingModeQueryOptions(itemId));
	if (resolved.isPending) return null;
	if (resolved.isError)
		return (
			<Text as="p" tone="secondary">
				The routing mode for this Work Item could not be loaded.
			</Text>
		);
	const { mode, source, economySuccessFloor } = resolved.data;
	const pinned = source === "work_item";
	return (
		<section aria-label="Routing mode" className="grid gap-1">
			<Text as="p">
				Routing mode: <strong>{ROUTING_MODE_LABELS[mode]}</strong>,{" "}
				{ROUTING_MODE_SOURCE_COPY[source]}
				{mode === "economy"
					? `. Lowest success rate: ${formatPercent(economySuccessFloor)}`
					: ""}
				.{" "}
				<Link href={settingsPagePath("routing")}>
					{pinned ? "Change or remove the pin" : "Change routing mode"}
				</Link>
			</Text>
			{pinned ? (
				<Text as="p" tone="secondary">
					This Work Item ignores its project's pin and the organization's mode.
				</Text>
			) : null}
		</section>
	);
}

function evidenceDispositionVariant(disposition: string) {
	if (disposition === "accepted") return "success" as const;
	if (disposition === "rejected") return "error" as const;
	if (disposition === "superseded") return "outline" as const;
	return "warning" as const;
}

/** Key facts beside every tab: what a person checks before acting. */
function WorkItemFacts({
	item,
	detail,
	principalNames,
	nextStep,
	latestAttemptId,
}: {
	item: WorkItem;
	detail: GetWorkItemResult;
	principalNames: PrincipalNames;
	nextStep: string;
	latestAttemptId?: string;
}) {
	const parent = useQuery({
		...workItemDetailQueryOptions(item.parentWorkItemId ?? ""),
		enabled: Boolean(item.parentWorkItemId),
	}).data?.workItem;
	const doneWhen = item.acceptanceContract?.doneLooksLike;
	const dueOn = item.deadline || item.dueDate;
	const reminders = workReminders(item.metadata, item.description ?? "");
	const executor = item.executorId
		? workPrincipalTooltip(
				item.executorType ?? "",
				item.executorId,
				principalNames,
			)
		: OS_COPY.work.unassigned;
	return (
		<DetailFacts>
			<DetailFact label="Done when">
				{doneWhen ? (
					<span className="line-clamp-6" title={doneWhen}>
						{doneWhen}
					</span>
				) : (
					<Text as="span" tone="secondary">
						Not described yet
					</Text>
				)}
			</DetailFact>
			<DetailFact label={OS_COPY.work.owner}>
				{workOwnerName(
					item.accountableOwnerType,
					item.accountableOwnerId,
					principalNames,
				)}
				<WorkItemOwnerEditor key={`${item.id}:${item.version}`} item={item} />
			</DetailFact>
			<DetailFact label="Executor">{executor}</DetailFact>
			<DetailFact label={OS_COPY.work.project}>
				{detail.project ? (
					<Link href={`/work/projects/${detail.project.id}`}>
						{detail.project.name}
					</Link>
				) : (
					OS_COPY.work.noProject
				)}
			</DetailFact>
			<DetailFact label="Parent">
				{item.parentWorkItemId ? (
					<Link href={`/work/items/${item.parentWorkItemId}`}>
						{parent ? plainWorkText(parent.title) : "Parent item"}
					</Link>
				) : (
					<Text as="span" tone="secondary">
						No parent item
					</Text>
				)}
			</DetailFact>
			{detail.epics?.length ? (
				<DetailFact label="Work groups">
					<span className="flex flex-wrap gap-x-3 gap-y-1">
						{detail.epics.map((epic) => (
							<Link key={epic.id} href={`/work/cases/${epic.id}`}>
								{epic.title}
							</Link>
						))}
					</span>
				</DetailFact>
			) : null}
			<DetailFact label={OS_COPY.work.due}>
				{dueOn ? (
					<time dateTime={dueOn}>
						{workDate(dueOn)} · {workDue(dueOn)}
					</time>
				) : (
					OS_COPY.work.noDue
				)}
			</DetailFact>
			<DetailFact label={OS_COPY.work.nextStep}>
				<span className="line-clamp-4">{plainWorkText(nextStep)}</span>
			</DetailFact>
			{reminders.length ? (
				<DetailFact label={OS_COPY.work.reminders}>
					{reminders.join(" · ")}
				</DetailFact>
			) : null}
			<DetailFact label="Work item ID">
				<CopyableId value={item.id} label="Work item ID" />
			</DetailFact>
			{latestAttemptId ? (
				<DetailFact label="Latest Attempt ID">
					<CopyableId value={latestAttemptId} label="Attempt ID" />
				</DetailFact>
			) : null}
		</DetailFacts>
	);
}

/** Copies the Work item's link or ID from its '⋯' menu. */
function useCopyWithToast() {
	return async (value: string, done: string) => {
		if (await copyText(value)) toast.success(done);
		else toast.warning("Copy it by hand; the clipboard is blocked");
	};
}

export function WorkItemPage({
	itemId,
	focusAttemptId,
	focusFilePath,
	tab: requestedTab,
	onTabChange,
}: {
	itemId: string;
	focusAttemptId?: string;
	focusFilePath?: string;
	tab?: WorkItemTab;
	onTabChange?: (tab: WorkItemTab) => void;
}) {
	useOsFormattingPreferences();
	const visibilityRef = usePushConversation<HTMLElement>(`work-item:${itemId}`);
	const attemptPaging = useCursorPaging<{ at: string; id: string }>();
	const evidencePaging = useCursorPaging<{ at: string; id: string }>();
	const detail = useQuery(workItemDetailQueryOptions(itemId));
	const readiness = useQuery(workItemReadinessQueryOptions(itemId));
	const attempts = useQuery(
		workItemAttemptsQueryOptions(itemId, attemptPaging.cursor),
	);
	const evidence = useQuery(
		workItemEvidenceQueryOptions(itemId, evidencePaging.cursor),
	);
	const events = useQuery(workItemEventsQueryOptions(itemId));
	const children = useQuery(workItemChildrenQueryOptions(itemId));
	const proposalVerdict = useQuery(workProposalVerdictQueryOptions(itemId));
	const copy = useCopyWithToast();
	const item = detail.data?.workItem;
	const canComplete =
		item?.disposition === "accepted" && detail.data?.canComplete === true;
	const principalNames = useWorkPrincipalNames(item?.orgId);
	const latestAttempts = useQuery({
		...workItemAttemptsQueryOptions(itemId),
		enabled: item?.disposition === "completed" || canComplete,
	});
	const latestAttempt = latestAttempts.data?.data[0];
	const hasActiveAttempt = isLiveAttempt(latestAttempt);
	const operatorRole = useOsOperationalContext().data?.authority?.role;
	const canUndoFiling =
		(operatorRole === "owner" || operatorRole === "admin") &&
		item != null &&
		item.disposition !== "completed" &&
		item.disposition !== "cancelled" &&
		!hasActiveAttempt &&
		!(attempts.data?.data ?? []).some((attempt) => isLiveAttempt(attempt));
	const isCheckItem = item?.metadata?.reviewStep === "check";
	const awaitsApproval =
		Boolean(item?.handedInAt) && item?.reviewPolicy === "approval";
	// Agents complete landed Work through its Check; a person completes a Check
	// only when no run is live. Work handed in for a person's approval always
	// offers that person the approval.
	const agentsComplete =
		!isCheckItem &&
		!awaitsApproval &&
		(latestAttempt?.outcome === "landed_unverified" ||
			(item ? workCompletionNeedsCheckNote(item) : false));
	// A link to one run opens Runs; otherwise the page opens on Overview.
	const tab: WorkItemTab =
		requestedTab ?? (focusAttemptId ? "runs" : "overview");
	useDocumentTitle(item ? `${item.title} · Work` : "Work item");
	useWorkItemWebMcpTools(itemId);
	// Ledger failures must not prevent the task itself from appearing.
	if (detail.isPending) return <WorkItemPending />;
	if (detail.isError || !item)
		return (
			<DetailLayout
				back={<WorkItemBack />}
				error={<DetailUnavailable resource="Work item" error={detail.error} />}
			/>
		);
	// With the checklist done, the next step is whatever the run panel says.
	const newestAttempt = attempts.data?.data[0];
	const runNextStep = isLiveAttempt(newestAttempt)
		? "Wait for the run in progress to finish"
		: newestAttempt?.outcome === "landed_unverified"
			? "Verify the accepted Work outcome"
			: undefined;
	const nextStep =
		workChecklist(item.description ?? "", detail.data?.comments).find(
			(task) => !task.checked,
		)?.text ??
		runNextStep ??
		OS_COPY.work.noNextStep;
	const primaryAction =
		item.disposition === "proposed" ? (
			<WorkItemAcceptance item={item} />
		) : canComplete && !hasActiveAttempt && !agentsComplete ? (
			<WorkItemCompletion
				key={awaitsApproval ? `${item.id}:${item.version}` : item.id}
				itemId={item.id}
				requiresNote={workCompletionNeedsCheckNote(item)}
				handInVersion={awaitsApproval ? item.version : undefined}
			/>
		) : null;
	const updated = item.updatedAt ?? item.createdAt;
	const counts: Partial<Record<WorkItemTab, number>> = {
		runs: attempts.data?.data.length,
		evidence: evidence.data?.data.length,
		activity: detail.data?.comments.length,
		children: children.data?.data.length,
	};
	const tabLabel = (value: WorkItemTab) => {
		const count = counts[value];
		// A page of the ledger shows "+" when more pages follow.
		const more =
			(value === "runs" && attempts.data?.nextCursor) ||
			(value === "evidence" && evidence.data?.nextCursor);
		return count
			? `${WORK_ITEM_TAB_LABELS[value]} ${count}${more ? "+" : ""}`
			: WORK_ITEM_TAB_LABELS[value];
	};
	return (
		<DetailLayout
			ref={visibilityRef}
			back={<WorkItemBack />}
			title={plainWorkText(item.title)}
			description={OS_COPY.work.kinds[item.workKind]}
			status={
				<Badge variant={dispositionVariant(item.disposition)}>
					{OS_COPY.work.dispositions[item.disposition]}
				</Badge>
			}
			meta={
				<>
					<li>{sentenceCase(item.priority)} priority</li>
					<li>
						Updated{" "}
						<time dateTime={updated} title={absoluteTime(updated)}>
							{relativeTime(updated)}
						</time>
					</li>
				</>
			}
			actions={primaryAction}
			menuLabel="More Work item actions"
			menu={
				<>
					<DropdownMenuItem
						onClick={() =>
							void copy(
								`${window.location.origin}/work/items/${item.id}`,
								"Link copied",
							)
						}
					>
						{OS_COPY.work.copyLink}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => void copy(item.id, "Work item ID copied")}
					>
						Copy Work item ID
					</DropdownMenuItem>
				</>
			}
			tabs={
				<KumoTabs
					aria-label="Work item sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => onTabChange?.(value as WorkItemTab)}
					tabs={WORK_ITEM_TABS.map((value) => ({
						value,
						label: tabLabel(value),
					}))}
				/>
			}
			summary={
				detail.data ? (
					<WorkItemFacts
						item={item}
						detail={detail.data}
						principalNames={principalNames}
						nextStep={nextStep}
						latestAttemptId={newestAttempt?.id}
					/>
				) : null
			}
			summaryLabel="Work item summary"
		>
			{tab === "overview" ? (
				<>
					<WorkItemStatusSummary
						showStatus={false}
						disposition={item.disposition}
						accountableOwnerType={item.accountableOwnerType}
						accountableOwnerId={item.accountableOwnerId}
						principalNames={principalNames}
						readiness={readiness.data}
						requirements={item}
						needsExecutor={
							item.workKind === "coding" &&
							!item.executorId &&
							item.dispatchState !== "held"
						}
						readyForRunner={
							item.executorType === "external_agent" &&
							item.dispatchState === "ready"
						}
						laneRetryAction={
							readiness.data?.laneRetry ? (
								<WorkItemLaneRetry
									key={readiness.data.laneRetry.attemptId}
									itemId={item.id}
									retry={readiness.data.laneRetry}
								/>
							) : null
						}
						approvalAction={<WorkItemApprovalRequest itemId={item.id} />}
						checkLine={<WorkItemCheckLine item={item} />}
						escalatedReviewAction={
							detail.data?.canDecideEscalatedReview ? (
								<WorkItemEscalatedReviewDecision
									key={`${item.id}:${item.version}`}
									itemId={item.id}
								/>
							) : null
						}
						latestRunOutcome={newestAttempt?.outcome ?? null}
						attemptState={
							attempts.data?.data.find(
								(a) =>
									a.runtimeState === "running" || a.runtimeState === "retrying",
							)?.runtimeState
						}
					/>
					{proposalVerdict.data && (
						<PageSection aria-label="Proposal decision">
							<SectionHeader>
								<SectionHeading>
									<SectionTitle>Proposal decision</SectionTitle>
								</SectionHeading>
							</SectionHeader>
							<div className="grid gap-3">
								<WorkProposalVerdictDetails
									verdict={proposalVerdict.data.verdict}
									status={proposalVerdict.data.status}
									ownerReason={proposalVerdict.data.ownerReason}
								/>
								{/* The server applies the same rule the reversal API enforces. */}
								{proposalVerdict.data.reversible && (
									<ReverseWorkProposalVerdict
										key={proposalVerdict.data.workItemVersion}
										id={item.id}
										version={proposalVerdict.data.workItemVersion}
									/>
								)}
							</div>
						</PageSection>
					)}
					{item.disposition === "completed" ? (
						<WorkRecordedOutcome
							attempt={latestAttempt}
							pending={latestAttempts.isPending}
							error={latestAttempts.error}
							onRetry={() => latestAttempts.refetch({ cancelRefetch: false })}
							retrying={latestAttempts.isFetching}
						/>
					) : null}
					{item.description ? (
						<PageSection aria-label={OS_COPY.work.description}>
							<SectionHeader>
								<SectionHeading>
									<SectionTitle>{OS_COPY.work.description}</SectionTitle>
								</SectionHeading>
							</SectionHeader>
							<WorkItemDescription
								item={item}
								comments={detail.data?.comments ?? []}
							/>
						</PageSection>
					) : null}
					<WorkExecutorChoice item={item} />
					<WorkItemSpecificationEditor
						key={`${item.id}:${item.version}`}
						item={item}
					/>
					<WorkItemRulesSection itemId={item.id} />
					{detail.data?.canRequestCheck ? (
						<WorkRequestCheck key={`check:${item.id}`} itemId={item.id} />
					) : null}
					<PageSection aria-label="Sources">
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>Sources</SectionTitle>
							</SectionHeading>
						</SectionHeader>
						<WorkItemSources itemId={item.id} />
					</PageSection>
				</>
			) : tab === "runs" ? (
				<>
					<WorkItemRunSection
						key={item.id}
						itemId={item.id}
						names={principalNames}
						focusAttemptId={focusAttemptId}
						focusFilePath={focusFilePath}
					/>
					<WorkItemRoutingMode key={`mode:${item.id}`} itemId={item.id} />
					<WorkRunsLedger
						workItemId={item.id}
						attempts={attempts.data?.data ?? []}
						error={attempts.error}
						onRetry={() => attempts.refetch({ cancelRefetch: false })}
						retrying={attempts.isFetching}
						controls={
							<PageControls
								hasPrevious={attemptPaging.hasPrevious}
								hasNext={Boolean(attempts.data?.nextCursor)}
								onPrevious={attemptPaging.reset}
								onBack={attemptPaging.previous}
								onNext={() => {
									if (attempts.data?.nextCursor)
										attemptPaging.next(attempts.data.nextCursor);
								}}
							/>
						}
						principalNames={principalNames}
						repositoryWorkspaceId={
							z.uuid().safeParse(item.provenance?.workspaceId).data
						}
						focusAttemptId={focusAttemptId}
						focusFilePath={focusFilePath}
					/>
					<WorkRoutingHistory key={`routing:${item.id}`} workItemId={item.id} />
				</>
			) : tab === "activity" ? (
				<>
					<PageSection aria-label={OS_COPY.work.activity}>
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>{OS_COPY.work.activity}</SectionTitle>
								<SectionDescription>
									{OS_COPY.work.activityDescription}
								</SectionDescription>
							</SectionHeading>
						</SectionHeader>
						<WorkItemCommentComposer key={item.id} itemId={item.id} />
						{detail.data?.comments.length ? (
							<Collection
								aria-label={OS_COPY.work.activity}
								className="[&>li]:px-4 [&>li]:py-3"
							>
								{detail.data.comments
									.slice(-20)
									.reverse()
									.map((comment) => (
										<li className="min-w-0" key={comment.id}>
											<WorkActorAvatar
												actor={workActorReference(
													comment.authorType,
													comment.authorId,
													comment.metadata,
												)}
												name={
													principalNames.get(
														`${comment.authorType}:${comment.authorId}`,
													) ?? "Team member"
												}
											/>
											<Text role="label" tone="secondary">
												{principalNames.get(
													`${comment.authorType}:${comment.authorId}`,
												) ?? "Team member"}{" "}
												·{" "}
												<time
													dateTime={comment.createdAt}
													title={absoluteTime(comment.createdAt)}
												>
													{workDate(comment.createdAt, true)}
												</time>
											</Text>
											<WorkItemCommentBody
												itemId={item.id}
												commentId={comment.id}
												body={comment.body}
												editedAt={commentEditedAt(comment.metadata)}
												own={
													detail.data?.ownCommentIds?.includes(comment.id) ??
													false
												}
											>
												<WorkItemDescription
													item={item}
													comments={[]}
													content={comment.body}
													interactive={false}
												/>
											</WorkItemCommentBody>
										</li>
									))}
							</Collection>
						) : (
							<Text tone="secondary">{OS_COPY.work.emptyActivity}</Text>
						)}
					</PageSection>
					<WorkHistory
						events={events.data?.events ?? []}
						filingUndoItem={canUndoFiling ? { ...item } : undefined}
						principalNames={principalNames}
					/>
				</>
			) : tab === "evidence" ? (
				<WorkEvidenceLedger
					workItemId={item.id}
					evidence={evidence.data?.data ?? []}
					error={evidence.error}
					onRetry={() => evidence.refetch({ cancelRefetch: false })}
					retrying={evidence.isFetching}
					controls={
						<PageControls
							hasPrevious={evidencePaging.hasPrevious}
							hasNext={Boolean(evidence.data?.nextCursor)}
							onPrevious={evidencePaging.reset}
							onBack={evidencePaging.previous}
							onNext={() => {
								if (evidence.data?.nextCursor)
									evidencePaging.next(evidence.data.nextCursor);
							}}
						/>
					}
				/>
			) : (
				<WorkItemRelations item={item} />
			)}
		</DetailLayout>
	);
}
