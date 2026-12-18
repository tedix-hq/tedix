import {
	ArrowCounterClockwise,
	ClockCounterClockwise,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ActivityItem } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import {
	type OwnerToolExecutionNextStep,
	ownerToolExecutionNextStep,
	ownerToolExecutionOutcome,
	parseOwnerToolExecution,
} from "@tedix/api-contract/utils/owner-tool-execution";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	appLabel,
	plainApprovalTitle,
	plainExecutionError,
	stripRawUuids,
} from "@/lib/approval-titles";
import {
	approvalHistoryQueryOptions,
	approvalExecutionAttentionQueryOptions,
	recentToolActivityQueryOptions,
} from "@/lib/query-options/approvals";
import { osQueryKeys } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";

export type HistoryFilter = "all" | "approvals" | "actions" | "automatic";

type Tone = "success" | "secondary" | "error" | "warning" | "outline";

export type HistoryEntry = {
	key: string;
	filter: Exclude<HistoryFilter, "all">;
	status: { label: string; tone: Tone };
	title: string;
	/** Who asked or acted, in words. */
	who: string | null;
	/** The app the action touched. */
	where: string | null;
	/** How it was decided, when that is not obvious from the status. */
	how: string | null;
	at: string;
	href: { label: string; to: string } | null;
	/** An approved call the platform failed to run; an owner may try it once more. */
	retry?: { approvalId: string };
	/** A queued, failed or cut-off approved call an owner may clear from the list. */
	dismiss?: { approvalId: string; label?: "Stop" };
	needsAttention?: boolean;
};

const EXECUTION_STATUS = {
	queued: { label: "Queued", tone: "warning" },
	running: { label: "Running", tone: "warning" },
	executed: { label: "Done", tone: "success" },
	failed: { label: "Failed", tone: "error" },
} as const;

const HISTORY_FILTERS: readonly { value: HistoryFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "approvals", label: "Approvals" },
	{ value: "actions", label: "Actions" },
	{ value: "automatic", label: "Automatic" },
];

/** Resolved without a person: the org's autonomy policy or a saved rule. */
export function isAutomaticApproval(
	approval: Pick<ApprovalRequest, "status" | "resolvedBy" | "resolution">,
): boolean {
	return (
		approval.status === "approved" &&
		(approval.resolvedBy === "policy" ||
			/^auto-approved by rule\b/i.test(approval.resolution ?? ""))
	);
}

const APPROVAL_STATUS: Record<
	Exclude<ApprovalRequest["status"], "pending">,
	{ label: string; tone: Tone }
> = {
	approved: { label: "Approved", tone: "success" },
	rejected: { label: "Rejected", tone: "error" },
	expired: { label: "Expired", tone: "warning" },
	cancelled: { label: "Cancelled", tone: "secondary" },
};

function payloadString(
	payload: Record<string, unknown>,
	key: string,
): string | null {
	const value = payload[key];
	return typeof value === "string" && value.trim() ? value : null;
}

/** Decided, expired and cancelled requests as History rows (pending stays in Needs review). */
function approvalHistoryEntries(
	approvals: readonly ApprovalRequest[],
	tediNames: Record<string, string>,
): HistoryEntry[] {
	return approvals.flatMap((approval): HistoryEntry[] => {
		if (approval.status === "pending") return [];
		const automatic = isAutomaticApproval(approval);
		const payload = approval.payload as Record<string, unknown>;
		const conversationId = payloadString(payload, "conversationId");
		const workItemId = payloadString(payload, "workItemId");
		const executionRecord = parseOwnerToolExecution(payload.execution);
		const open = Date.parse(approval.expiresAt) > Date.now();
		const where = appLabel(payloadString(payload, "appSlug"));
		const who = tediNames[approval.tediId] ?? null;
		const nextStep = ownerToolExecutionNextStep(executionRecord, {
			consumedAt: payloadString(payload, "consumedAt"),
		});
		const rawExecution =
			executionDirection(nextStep, { who, where }) ??
			(executionRecord?.status === "failed" &&
			executionRecord.error?.includes("was re-published as read-only")
				? "The tool changed to read-only after approval. The action did not run."
				: executionRecord?.status === "failed" &&
					  executionRecord.error?.includes(
							"approving owner must execute with their own verified",
					  )
					? "Only the person who approved this action can run it with their connection. The app received no request."
					: executionRecord?.status === "failed" && executionRecord.error
						? plainExecutionError(executionRecord.error, where)
						: ownerToolExecutionOutcome(executionRecord));
		const execution = rawExecution ? stripRawUuids(rawExecution) : null;
		// Retry only where the server accepts it; the rest can be dismissed.
		const retry =
			open && nextStep === "retry" ? { approvalId: approval.id } : undefined;
		const dismiss = open
			? executionRecord?.status === "queued"
				? { approvalId: approval.id, label: "Stop" as const }
				: DISMISSIBLE.has(nextStep)
					? { approvalId: approval.id }
					: undefined
			: undefined;
		const how = execution
			? execution
			: automatic
				? /^auto-approved by rule\b/i.test(approval.resolution ?? "")
					? "A saved rule approved it"
					: null
				: approval.status === "expired"
					? "No one answered in time, so it did not run"
					: approval.status === "approved"
						? conversationId
							? "Approved. Open the conversation to check what happened next."
							: "Approved. Completion has not been recorded here."
						: approval.status === "rejected"
							? "Rejected. Ask the requester to change the request before sending it again."
							: "Cancelled. A new request is needed to continue.";
		return [
			{
				key: `approval:${approval.id}`,
				filter: automatic ? "automatic" : "approvals",
				needsAttention: open && nextStep !== "none",
				status: executionRecord
					? nextStep === "outcome_unknown"
						? { label: "Outcome unknown", tone: "warning" }
						: executionRecord.dismissedAt
							? { label: "Dismissed", tone: "secondary" }
							: EXECUTION_STATUS[executionRecord.status]
					: automatic
						? { label: "Auto-approved", tone: "outline" }
						: APPROVAL_STATUS[approval.status],
				title: plainApprovalTitle(
					approval.review.summary || approval.description,
					payload,
				),
				who,
				where,
				how,
				at: approval.resolvedAt ?? approval.createdAt,
				href: conversationId
					? {
							label: "Open conversation",
							to: `/chat?conversation=${encodeURIComponent(conversationId)}`,
						}
					: workItemId
						? {
								label: "Open Work Item",
								to: `/work/items/${encodeURIComponent(workItemId)}`,
							}
						: null,
				...(retry ? { retry } : {}),
				...(dismiss ? { dismiss } : {}),
			},
		];
	});
}

const DISMISSIBLE: ReadonlySet<OwnerToolExecutionNextStep> = new Set([
	"retry",
	"requester",
	"outcome_unknown",
	"final",
]);

/** Who has to act, in words, when an owner's Retry cannot help. */
export function executionDirection(
	nextStep: OwnerToolExecutionNextStep,
	{ who, where }: { who: string | null; where: string | null },
): string | null {
	const app = where ?? "the app";
	if (nextStep === "requester")
		return `${who ?? "The agent that asked"} has to send this again. Nothing reached ${app}. Dismiss it here.`;
	if (nextStep === "outcome_unknown")
		return `It may have reached ${app} before the run was cut off, so Tedix will not run it again. Check ${app}, then dismiss it.`;
	return null;
}

function isAnonymousAuthChallenge(item: ActivityItem): boolean {
	return (
		item.securityDecision.disposition === "denied" &&
		item.actor.type === "anonymous" &&
		(item.securityDecision.denialReason === "authentication_required" ||
			item.errorCode === "authentication_required")
	);
}

/** Tool calls an agent or person made, from the audit log. */
function actionHistoryEntries(items: readonly ActivityItem[]): HistoryEntry[] {
	return items
		.filter((item) => !isAnonymousAuthChallenge(item))
		.map((item, index) => {
			const denied = item.securityDecision.disposition === "denied";
			const tool = item.tool?.title ?? item.tool?.label ?? item.toolName;
			return {
				key: `action:${item.traceId ?? item.executionId ?? index}:${item.timestamp}:${index}`,
				filter: "actions",
				status: denied
					? { label: "Blocked", tone: "warning" }
					: item.success
						? { label: "Done", tone: "secondary" }
						: { label: "Failed", tone: "error" },
				title: tool
					? plainApprovalTitle(tool, { appSlug: item.tool?.appSlug })
					: plainApprovalTitle(item.action),
				who: (item.agent ?? item.subject ?? item.actor).label || null,
				where: item.app?.label ?? item.tool?.appLabel ?? null,
				how: denied
					? `Stopped before it ran: ${item.securityDecision.denialReason ?? "access was not allowed"}. Ask the requester to check access before trying again.`
					: item.success
						? null
						: `The call failed${item.errorCode ? ` (${item.errorCode})` : ""}. Check the app activity before asking the agent to try again.`,
				at: item.timestamp,
				href: item.app?.id
					? { label: "Open app", to: `/apps/${item.app.id}/analytics` }
					: null,
			};
		});
}

function filterHistory(
	entries: readonly HistoryEntry[],
	filter: HistoryFilter,
): HistoryEntry[] {
	return entries
		.filter((entry) => filter === "all" || entry.filter === filter)
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

const EMPTY_COPY: Record<HistoryFilter, { title: string; body: string }> = {
	all: {
		title: "No activity yet",
		body: "Recent approval decisions and recorded app tool calls appear here.",
	},
	approvals: {
		title: "No decisions yet",
		body: "Requests you or a teammate approved, rejected or let expire appear here.",
	},
	actions: {
		title: "No actions recorded",
		body: "Tool calls agents make in your apps appear here once they run.",
	},
	automatic: {
		title: "No automatic approvals yet",
		body: "Actions approved automatically appear here.",
	},
};

export function ActivityHistory({
	tediNames,
	only,
	canRetry = false,
	attentionOnly = false,
	workspaceId = null,
}: {
	tediNames: Record<string, string>;
	/** Show only decisions on requests made in this workspace. */
	workspaceId?: string | null;
	/** Show one kind of entry and no filter control. */
	only?: Exclude<HistoryFilter, "all">;
	/** The signed-in person may try a failed approved call again (owner or admin). */
	canRetry?: boolean;
	attentionOnly?: boolean;
}) {
	const [chosen, setFilter] = useState<HistoryFilter>("all");
	// A tool call does not record the workspace it ran for, so one
	// workspace's history lists decisions only.
	const showActions = !attentionOnly && workspaceId === null;
	const filter =
		only ?? (chosen === "actions" && !showActions ? "all" : chosen);
	const [offset, setOffset] = useState(0);
	const readApprovals = attentionOnly || filter !== "actions";
	const readActions = showActions && (filter === "all" || filter === "actions");
	const approvals = useQuery({
		enabled: readApprovals,
		staleTime: 15_000,
		...(attentionOnly
			? approvalExecutionAttentionQueryOptions(offset)
			: approvalHistoryQueryOptions(workspaceId ?? undefined)),
		refetchInterval: 15_000,
	});
	// Tool activity needs analytics access; without it History still shows
	// available approval decisions.
	const actions = useQuery({
		...recentToolActivityQueryOptions(),
		retry: false,
		staleTime: 15_000,
		enabled: readActions,
	});
	const history = filterHistory(
		[
			...approvalHistoryEntries(approvals.data?.data ?? [], tediNames),
			...(showActions ? actionHistoryEntries(actions.data?.items ?? []) : []),
		],
		attentionOnly ? "all" : filter,
	);
	const entries = attentionOnly
		? history.filter((entry) => entry.needsAttention)
		: history;
	const loadingApprovals = readApprovals && approvals.isPending;
	const loadingActions = readActions && actions.isPending;
	const loading = loadingApprovals || loadingActions;
	const approvalsHidden = readApprovals && approvals.isError;
	const actionsHidden = readActions && actions.isError;
	const failed =
		(!readApprovals || approvals.isError) && (!readActions || actions.isError);
	const retryFailedReads = () => {
		if (approvalsHidden) void approvals.refetch();
		if (actionsHidden) void actions.refetch();
	};
	const retrying = approvals.isFetching || actions.isFetching;
	if (
		attentionOnly &&
		!approvals.isPending &&
		!approvals.isError &&
		offset === 0 &&
		entries.length === 0
	)
		return null;
	return (
		<div className="grid min-w-0">
			{!attentionOnly ? (
				<Text as="p" className="m-0 px-4 pt-3" role="caption" tone="secondary">
					{workspaceId === null
						? "Approval decisions and app actions across your organization."
						: "Recent decisions on requests made in this workspace. App tool calls are listed under Everywhere."}
				</Text>
			) : null}
			{attentionOnly ? (
				<Text as="h2" className="m-0 px-4 pt-3" role="label" tone="strong">
					Approved actions that need attention
				</Text>
			) : null}
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 pt-3">
				{only || attentionOnly ? null : (
					<SegmentedControl
						ariaLabel="Show in history"
						className="sm:w-fit"
						compact
						fill
						onValueChange={setFilter}
						options={
							showActions
								? HISTORY_FILTERS
								: HISTORY_FILTERS.filter(({ value }) => value !== "actions")
						}
						value={filter}
					/>
				)}
				<Text
					as="span"
					className="shrink-0 tabular-nums"
					role="label"
					tone="secondary"
				>
					{`${entries.length} shown`}
					{loading
						? ` · Loading ${loadingApprovals && loadingActions ? "decisions and actions" : loadingApprovals ? "decisions" : "actions"}…`
						: ""}
				</Text>
			</div>
			{failed && entries.length > 0 ? (
				<PartialFailure
					message="History could not be refreshed. Showing earlier results."
					onRetry={retryFailedReads}
					retrying={retrying}
				/>
			) : null}
			{failed && entries.length === 0 ? (
				<div className="px-4 py-3">
					<LoadError
						error={approvals.error ?? actions.error}
						onRetry={retryFailedReads}
						retrying={retrying}
						title="History could not be loaded"
					/>
				</div>
			) : loading && entries.length === 0 ? (
				<div className="px-4 pb-3" role="status" aria-label="Loading history">
					<ListSkeleton />
				</div>
			) : entries.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					description={
						workspaceId !== null && filter === "all"
							? "Requests made in this workspace appear here once they are approved, rejected or expire."
							: EMPTY_COPY[filter].body
					}
					icon={
						<ClockCounterClockwise
							aria-hidden
							className="text-kumo-subtle"
							size={24}
						/>
					}
					title={
						workspaceId !== null && filter === "all"
							? "No decisions in this workspace yet"
							: EMPTY_COPY[filter].title
					}
				/>
			) : (
				<ol
					aria-label="Activity and approvals history"
					className="m-0 grid list-none p-0"
				>
					{entries.map((entry) => (
						<HistoryRow canRetry={canRetry} entry={entry} key={entry.key} />
					))}
				</ol>
			)}
			{attentionOnly && (offset > 0 || approvals.data?.pagination.hasMore) ? (
				<div className="flex gap-2 px-4 py-2">
					<Button
						disabled={offset === 0}
						onClick={() => setOffset(Math.max(0, offset - 50))}
					>
						Previous
					</Button>
					<Button
						disabled={!approvals.data?.pagination.hasMore}
						onClick={() => setOffset(offset + 50)}
					>
						Next
					</Button>
				</div>
			) : null}
			{approvalsHidden && !failed ? (
				<PartialFailure
					message="Decisions could not be loaded. Available actions are shown."
					onRetry={() => void approvals.refetch()}
					retrying={approvals.isFetching}
				/>
			) : null}
			{actionsHidden && !failed ? (
				orpcErrorCode(actions.error) === "FORBIDDEN" ? (
					<Text className="m-0 px-4 pb-3" role="label" tone="secondary">
						Your role can’t view app actions.
					</Text>
				) : (
					<PartialFailure
						message="App actions could not be loaded."
						onRetry={() => void actions.refetch()}
						retrying={actions.isFetching}
					/>
				)
			) : null}
		</div>
	);
}

function PartialFailure({
	message,
	onRetry,
	retrying,
}: {
	message: string;
	onRetry: () => void;
	retrying: boolean;
}) {
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-2 px-4 pb-3">
			<Text className="m-0 min-w-0" role="label" tone="secondary">
				{message}
			</Text>
			<Button
				aria-busy={retrying}
				disabled={retrying}
				onClick={onRetry}
				size="sm"
				variant="secondary"
			>
				{retrying ? "Trying again…" : "Retry"}
			</Button>
		</div>
	);
}

function HistoryRow({
	entry,
	canRetry,
}: {
	entry: HistoryEntry;
	canRetry: boolean;
}) {
	const title = sanitizeUntrustedText(entry.title);
	const context = [entry.who, entry.where && `in ${entry.where}`]
		.filter(Boolean)
		.join(" ");
	const queryClient = useQueryClient();
	const retry = useMutation({
		mutationFn: (id: string) => osApi.tediApprovals.retryExecution({ id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const dismiss = useMutation({
		mutationFn: (id: string) => osApi.tediApprovals.dismissExecution({ id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const failure = retry.error ?? dismiss.error;
	return (
		<li className="grid min-w-0 gap-1 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<div className="flex min-w-0 items-start gap-2">
				<span className="line-clamp-2 min-w-0 flex-1 font-medium text-kumo-default type-tedix-control">
					{title}
				</span>
				<Badge className="shrink-0" variant={entry.status.tone}>
					{entry.status.label}
				</Badge>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-kumo-subtle type-tedix-label">
				{context ? (
					<span className="min-w-0 break-words">
						{sanitizeUntrustedText(context)}
					</span>
				) : null}
				<time dateTime={entry.at} title={absoluteTime(entry.at)}>
					{relativeTime(entry.at)}
				</time>
				{entry.href ? (
					<Link className="ml-auto" href={entry.href.to}>
						{entry.href.label}
					</Link>
				) : null}
			</div>
			{entry.how ? (
				<Text as="p" className="m-0 break-words" role="label" tone="secondary">
					{sanitizeUntrustedText(entry.how)}
				</Text>
			) : null}
			{(entry.retry || entry.dismiss) && canRetry ? (
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{entry.retry ? (
						<Button
							disabled={retry.isPending || dismiss.isPending}
							icon={<ArrowCounterClockwise size={14} />}
							onClick={() => retry.mutate(entry.retry!.approvalId)}
							size="sm"
							variant="secondary"
						>
							{retry.isPending ? "Retrying…" : "Retry"}
						</Button>
					) : null}
					{entry.dismiss ? (
						<Button
							disabled={retry.isPending || dismiss.isPending}
							onClick={() => dismiss.mutate(entry.dismiss!.approvalId)}
							size="sm"
							variant="ghost"
						>
							{dismiss.isPending
								? entry.dismiss.label === "Stop"
									? "Stopping…"
									: "Dismissing…"
								: (entry.dismiss.label ?? "Dismiss")}
						</Button>
					) : null}
					{failure ? (
						<Text as="span" className="min-w-0" role="label" tone="error">
							{sanitizeUntrustedText(errorMessage(failure))}
						</Text>
					) : null}
				</div>
			) : null}
		</li>
	);
}
