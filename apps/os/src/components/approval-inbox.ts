import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
/**
 * One model for every decision waiting on a person, shared by the Activity
 * popover and the Approvals page: Home holds and runtime requests become
 * `ApprovalListItem`s with plain titles, inputs and consequences, and
 * `useApprovalInbox` decides them and says what happened.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	machineApprovalData,
	redactMachineApproval,
} from "@/components/machine-approval-review";
import {
	isExternalAgentEnrollment,
	isRequesterOnlyOwnerToolFailure,
	isRetryableOwnerToolExecution,
	type OwnerToolExecutionRecord,
	parseOwnerToolExecution,
} from "@tedix/api-contract/utils/owner-tool-execution";
import { useState } from "react";
import {
	type ApprovalCardData,
	approvalsForAuthority,
	approvalsFromRunSet,
	hasOsApprovalAuthority,
} from "@/components/chat-approval-card";
import { osApi, osChatMutationApi } from "@/lib/api";
import {
	appLabel,
	plainApprovalDetail,
	plainApprovalTitle,
	stripGatewayContext,
	stripRawUuids,
} from "@/lib/approval-titles";
import {
	MCP_TOOL_CALL,
	type McpApprovalContext,
	mcpApprovalContext,
	payloadText,
} from "@/lib/mcp-approval-context";
import {
	clearableExpiredApprovalsQueryOptions,
	focusedApprovalQueryOptions,
	pendingApprovalsQueryOptions,
} from "@/lib/query-options/approvals";
import {
	homeRunSetQueryOptions,
	pendingHomeDelegationsQueryOptions,
} from "@/lib/query-options/home";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { workPendingApprovalsQueryOptions } from "@/lib/query-options/work";
import { useTediNames } from "@/lib/use-tedi-names";
import {
	approvalAttentionCount,
	isDecidableWorkApproval,
} from "@/lib/work-counts";
import { workRefreshOptions } from "@/lib/work-refresh";
import { pollingBackoff } from "@/lib/polling-backoff";

const inboxRefreshOptions = {
	...workRefreshOptions,
	refetchInterval: (query: Parameters<typeof pollingBackoff>[0]) =>
		pollingBackoff(query, 120_000, 300_000),
};

function isActionableHomeApproval(approval: {
	decisionMode?: "approve_or_reject" | "no_action";
	expired?: boolean;
}): boolean {
	return (
		approval.expired !== true &&
		(approval.decisionMode ?? "approve_or_reject") === "approve_or_reject"
	);
}

type RuntimeApproval = NonNullable<
	Awaited<ReturnType<typeof osApi.tediApprovals.list>>["data"]
>[number];

type ChipTone = "secondary" | "warning" | "error";

/** One decision waiting on a person, whichever plane it belongs to. */
export type ApprovalListItem = {
	key: string;
	title: string;
	kind: string;
	tedi: { id: string; name: string } | null;
	/** The app the action would touch, when the request names one. */
	where: string | null;
	requestedAt: string | null;
	expiresAt: string | null;
	chip: { label: string; tone: ChipTone };
	/** The exact inputs that matter, as short "Label: value" parts. */
	details: string[];
	/** Plain-language consequence copy. */
	what: string;
	ifApproved: string;
	ifRejected: string;
	recommendation: "approved" | "rejected";
	recommendationReason: string;
	/** What happens next once a person approves, for the confirmation line. */
	afterApprove: string;
	technical: string | null;
	/** The exact stored request, for the technical details disclosure. */
	raw: unknown;
	conversationId: string | null;
	/** The runtime action type; null for Home holds. */
	actionType: string | null;
	mcpReview?: McpApprovalContext;
	target:
		| { plane: "home"; runId: string }
		| { plane: "runtime"; approvalId: string };
	/**
	 * A Home decision is being recorded ("recording": only a refresh helps) or
	 * a cut-off resolver recorded one ("finish": only that decision is
	 * accepted). Null when Approve and Reject both work.
	 */
	resolution: NonNullable<ApprovalCardData["resolution"]> | null;
};

/** Requests a person can approve or reject outright (no pending decision). */
export function isOpenDecision(item: ApprovalListItem): boolean {
	return item.resolution === null;
}

const RESERVED_CLASS_LABELS: Record<string, string> = {
	money: "Money",
	external_message: "Sends messages",
	public_publish: "Publishes",
	credentials: "Credentials",
	legal: "Legal",
	deletion: "Deletes data",
	delete_data: "Deletes data",
	access_change: "Access change",
	access_control: "Access change",
	production_settings: "Production settings",
};

/** The hold reason as a short chip: what kind of risk made Home stop. */
function delegationHoldChip(reason: string | null | undefined): {
	label: string;
	tone: ChipTone;
} {
	const reserved = reason?.match(/^human-reserved:\s*(.+)$/);
	if (reserved?.[1]) {
		const classes = reserved[1].split(/\s*,\s*/).filter(Boolean);
		const first = classes[0] ?? "";
		const label =
			RESERVED_CLASS_LABELS[first] ??
			first.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
		return {
			label: classes.length > 1 ? `${label} +${classes.length - 1}` : label,
			tone: "warning",
		};
	}
	if (reason && /\bhigh risk\b/i.test(reason))
		return { label: "High risk", tone: "error" };
	return { label: "Needs you", tone: "secondary" };
}

const RUNTIME_INTENT_CHIPS: Record<string, { label: string; tone: ChipTone }> =
	{
		tool_write: { label: "Change", tone: "warning" },
		browser_takeover: { label: "Sign-in", tone: "secondary" },
		workstation_attach: { label: "Workstation", tone: "secondary" },
		runtime_permission: { label: "Permission", tone: "warning" },
	};

export function homeApprovalItem(approval: ApprovalCardData): ApprovalListItem {
	const decision = approvalDecision({
		actionType: "home_request",
		review: { intent: "home_request" },
	});
	const name = approval.tediName ?? null;
	return {
		key: approval.approvalId,
		title: plainApprovalTitle(approval.requestPreview ?? approval.summary),
		kind: approval.approvalId.startsWith("home-delegation:")
			? "Delegation"
			: "Home request",
		tedi: name ? { id: approval.tediId ?? name, name } : null,
		where: approval.appSlug ? appLabel(approval.appSlug) : null,
		requestedAt: approval.requestedAt ?? null,
		expiresAt: approval.expiresAt ?? null,
		chip: delegationHoldChip(approval.detail),
		details: [],
		what: decision.what,
		ifApproved: decision.ifApproved,
		ifRejected: decision.ifRejected,
		recommendation: decision.recommendation,
		recommendationReason: decision.reason,
		afterApprove: "Home continues.",
		technical: approval.detail ?? null,
		raw: approval.args ?? null,
		conversationId: null,
		actionType: null,
		target: { plane: "home", runId: approval.runId },
		resolution: approval.resolution ?? null,
	};
}

export function runtimeApprovalItem(
	approval: RuntimeApproval,
	tediNames: Record<string, string>,
): ApprovalListItem {
	const decision = approvalDecision(approval);
	const payload = approval.payload as Record<string, unknown>;
	const toolCall = approval.actionType === MCP_TOOL_CALL;
	const mcpReview = toolCall
		? mcpApprovalContext(payload, tediNames)
		: undefined;
	// For MCP calls the queue's tedi can be the approver's anchor.
	const tediId = toolCall ? mcpReview?.tediId : approval.tediId;
	const name = tediId ? tediNames[tediId] : undefined;
	const enrollment =
		toolCall &&
		isRecord(payload.target) &&
		isExternalAgentEnrollment(payload.target);
	const fullTitle = plainApprovalTitle(
		approval.review.summary || approval.description,
		approval.payload,
	);
	// "Create factory — name: X": the inputs after the dash are listed as
	// details, so the title keeps only the action.
	const plainDetails = decision.details
		.map(plainApprovalDetail)
		.filter((part): part is string => part !== null);
	const title =
		plainDetails.length > 0 ? fullTitle.replace(/\s+—\s+.*$/, "") : fullTitle;
	const cleanedWhat = stripRawUuids(stripGatewayContext(decision.what));
	return {
		key: approval.id,
		title,
		kind: enrollment ? "Runner enrollment" : "Action",
		tedi:
			tediId && name && !isRecord(payload.requestingAgent)
				? { id: tediId, name }
				: null,
		where: appLabel(payloadText(payload, "appSlug")),
		requestedAt: approval.createdAt,
		expiresAt: approval.expiresAt,
		chip:
			payload.riskTier === "high"
				? { label: "High risk", tone: "error" }
				: (RUNTIME_INTENT_CHIPS[approval.review.intent] ?? {
						label: "Needs you",
						tone: "secondary",
					}),
		// A detail the title already states ("Create 1 Work item in X: "Task"")
		// is not repeated under it.
		details: plainDetails.filter(
			(part) => !title.includes(part.replace(/^[^:]+:\s*/, "")),
		),
		what: cleanedWhat ? `${cleanedWhat}.` : decision.what,
		ifApproved: decision.ifApproved,
		ifRejected: decision.ifRejected,
		recommendation: decision.recommendation,
		recommendationReason: decision.reason,
		afterApprove:
			payload.kind === "personal_connector_read"
				? "The same agent can retry this read once."
				: enrollment
					? "The runner will finish enrollment when it retries on the same machine."
					: payload.kind === "mcp_machine_tool_call"
						? "The same machine session must retry this call."
						: toolCall || approval.actionType === HOME_MACHINE_WRITE_ACTION
							? "It runs once now."
							: payload.kind === "home_tool_write"
								? "The change runs now."
								: "The tedi continues.",
		technical: approval.description,
		raw: {
			description: approval.description,
			payload: machineApprovalData(approval.payload)
				? redactMachineApproval(approval.payload)
				: approval.payload,
			evidence: approval.review.evidenceRefs,
		},
		conversationId: payloadText(payload, "conversationId"),
		actionType: approval.actionType,
		mcpReview,
		target: { plane: "runtime", approvalId: approval.id },
		resolution: null,
	};
}

function isActionableRuntimeApproval(approval: {
	review: { decisionMode: string; timeout: { expired: boolean } };
}): boolean {
	return (
		approval.review.decisionMode === "approve_or_reject" &&
		!approval.review.timeout.expired
	);
}

/** Narrow the Needs you list to one tedi and/or one tool or action. */
export type ApprovalFilter = { tedi?: string; tool?: string };

export function filterApprovalItems(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
): ApprovalListItem[] {
	return items.filter(
		(item) =>
			(!filter.tedi || item.tedi?.id === filter.tedi) &&
			(!filter.tool || item.actionType === filter.tool),
	);
}

/** Words for the confirm text, e.g. "for Scout · mcp.tool_call". */
export function describeApprovalFilter(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
): string | null {
	const parts: string[] = [];
	if (filter.tedi)
		parts.push(
			items.find((item) => item.tedi?.id === filter.tedi)?.tedi?.name ??
				filter.tedi,
		);
	if (filter.tool) parts.push(filter.tool);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/** Rows grouped by the tedi they act for, largest group first. */
export function groupApprovalItems(
	items: readonly ApprovalListItem[],
): { label: string; items: ApprovalListItem[] }[] {
	const groups = new Map<string, ApprovalListItem[]>();
	for (const item of items) {
		const label = item.tedi?.name ?? "Tedix";
		groups.set(label, [...(groups.get(label) ?? []), item]);
	}
	return [...groups.entries()]
		.map(([label, grouped]) => ({ label, items: grouped }))
		.sort(
			(a, b) =>
				b.items.length - a.items.length || a.label.localeCompare(b.label),
		);
}

/**
 * Collapse recurring display rows. An exact MCP call has its own approval
 * even if its displayed title and details match another call.
 */
export function collapseIdenticalItems(
	items: readonly ApprovalListItem[],
): ApprovalListItem[][] {
	const rows = new Map<string, ApprovalListItem[]>();
	for (const item of items) {
		const raw =
			item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
				? (item.raw as Record<string, unknown>)
				: null;
		if (
			item.actionType === MCP_TOOL_CALL ||
			machineApprovalData(raw?.payload) ||
			item.resolution
		) {
			rows.set(`single:${item.key}`, [item]);
			continue;
		}
		const key = [
			item.tedi?.id ?? "",
			item.kind,
			item.chip.label,
			item.where ?? "",
			item.title,
			item.details.join("\u0001"),
		].join("\u0000");
		rows.set(key, [...(rows.get(key) ?? []), item]);
	}
	return [...rows.values()];
}

/** Soonest expiry first; a request without a window goes last. */
export function bySoonestExpiry(
	a: { expiresAt: string | null },
	b: { expiresAt: string | null },
): number {
	const left = a.expiresAt ? Date.parse(a.expiresAt) : Number.POSITIVE_INFINITY;
	const right = b.expiresAt
		? Date.parse(b.expiresAt)
		: Number.POSITIVE_INFINITY;
	return left - right;
}

export type ApprovalChoice = "approved" | "rejected" | "recommended";

/** The confirmation a person reads after a decision is recorded. */
export type ApprovalOutcome = {
	status: "approved" | "rejected";
	count: number;
	title: string;
	message: string;
};

/**
 * What to tell the person who decided. An approved tool call ran during the
 * decision, so its recorded result ("Done" / "Failed") replaces the promise;
 * a failed platform-side run points at Activity, where it can be tried again.
 */
function approvalOutcome(
	row: readonly ApprovalListItem[],
	status: "approved" | "rejected",
	executions: readonly (OwnerToolExecutionRecord | null)[] = [],
): ApprovalOutcome {
	const item = row[0]!;
	const count = row.length;
	const subject = count > 1 ? `${count} requests: ${item.title}` : item.title;
	const base = { status, count, title: item.title };
	if (status === "rejected")
		return { ...base, message: `Rejected: ${subject}. Nothing ran.` };
	const ran = executions.filter(
		(execution): execution is OwnerToolExecutionRecord => execution !== null,
	);
	if (ran.length === 0)
		return { ...base, message: `Approved: ${subject}. ${item.afterApprove}` };
	const failed = ran.filter((execution) => execution.status === "failed");
	if (
		failed.length === 0 &&
		ran.some((execution) => execution.status !== "executed")
	)
		return {
			...base,
			message: `Approved: ${subject}. Queued or running; Tedix will retry tool limits automatically.`,
		};
	if (failed.length === 0) {
		const summary = count === 1 ? ran[0]?.summary : undefined;
		return {
			...base,
			message: `Done: ${subject}.${summary ? ` ${summary}.` : ""}`,
		};
	}
	const error = failed[0]?.error;
	const retry = failed.some(isRetryableOwnerToolExecution)
		? " Try again from Activity."
		: failed.some(isRequesterOnlyOwnerToolFailure)
			? ` ${item.tedi?.name ?? "The agent that asked"} has to send it again.`
			: " Request a new approval.";
	return {
		...base,
		message: `Failed: ${
			count > 1
				? `${failed.length} of ${count} requests: ${item.title}`
				: subject
		}.${error ? ` ${error}.` : ""}${retry}`,
	};
}

/**
 * Everything waiting on the signed-in person, with one-call decisions.
 * `conversationId` adds the Home holds of the open conversation.
 * `workspaceId` also reads what waits in that one workspace (`workspace` in
 * the result); the open conversation is taken to belong to it.
 */
export function useApprovalInbox({
	conversationId = null,
	workspaceId = null,
	focusApprovalId,
	showExpired = false,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
	focusApprovalId?: string;
	showExpired?: boolean;
} = {}) {
	const queryClient = useQueryClient();
	const tediNames = useTediNames();
	const context = useQuery(operationalContextQueryOptions());
	const authority = context.data?.authority;
	const runSet = useQuery({
		...homeRunSetQueryOptions(conversationId ?? ""),
		// The thread and realtime own this read. Global holds below also cover
		// conversations without a mounted thread.
		enabled: false,
	});
	const runtime = useQuery({
		...pendingApprovalsQueryOptions(),
		...inboxRefreshOptions,
	});
	const clearableExpired = useQuery({
		...clearableExpiredApprovalsQueryOptions(),
		...inboxRefreshOptions,
		enabled: showExpired,
	});
	const focused = useQuery({
		...focusedApprovalQueryOptions(focusApprovalId),
		...inboxRefreshOptions,
		enabled: Boolean(focusApprovalId),
	});
	const workStart = useQuery({
		...inboxRefreshOptions,
		...workPendingApprovalsQueryOptions(),
	});
	const workStartPending = (workStart.data?.data ?? []).filter(
		isDecidableWorkApproval,
	);
	const pendingHome = useQuery({
		...pendingHomeDelegationsQueryOptions(),
		...inboxRefreshOptions,
	});
	const homeApprovals = runSet.data?.runSet
		? approvalsForAuthority(
				approvalsFromRunSet(runSet.data.runSet),
				authority,
			).filter(isActionableHomeApproval)
		: [];
	const scopedRuntime = useQuery({
		...pendingApprovalsQueryOptions(workspaceId ?? undefined),
		...inboxRefreshOptions,
		enabled: workspaceId !== null,
	});
	const scopedHome = useQuery({
		...pendingHomeDelegationsQueryOptions(workspaceId ?? undefined),
		...inboxRefreshOptions,
		enabled: workspaceId !== null,
	});
	const canDecide = hasOsApprovalAuthority(authority);
	/** One list from a pending-holds read and a runtime read. */
	const collect = (
		pendingRunSet: NonNullable<typeof pendingHome.data>["runSet"] | undefined,
		runtimeData: readonly RuntimeApproval[],
	) => {
		const otherHomeApprovals = pendingRunSet
			? approvalsForAuthority(
					approvalsFromRunSet(pendingRunSet),
					authority,
				).filter(
					(approval) =>
						isActionableHomeApproval(approval) &&
						!homeApprovals.some(
							(current) => current.approvalId === approval.approvalId,
						),
				)
			: [];
		// A parked Home write is listed by both sources; show it once, as the
		// Home card that names the tool and arguments.
		const homeApprovalIds = new Set(
			[...homeApprovals, ...otherHomeApprovals].map((a) => a.approvalId),
		);
		const runtimeRows = runtimeData.filter(
			(approval) => canDecide && !homeApprovalIds.has(approval.id),
		);
		const runtimeApprovals = runtimeRows.filter(isActionableRuntimeApproval);
		return {
			items: [
				...[...homeApprovals, ...otherHomeApprovals].map(homeApprovalItem),
				...runtimeApprovals.map((approval) =>
					runtimeApprovalItem(approval, tediNames),
				),
			].sort(bySoonestExpiry),
			home: homeApprovals.length + otherHomeApprovals.length,
			runtime: runtimeApprovals.length,
		};
	};
	const pending = runtime.data?.data ?? [];
	const focusedRow = focused.data?.data[0];
	const everywhere = collect(
		pendingHome.data?.runSet,
		focusedRow && !pending.some((approval) => approval.id === focusedRow.id)
			? [...pending, focusedRow]
			: pending,
	);
	const { items } = everywhere;
	const inWorkspace =
		workspaceId === null
			? null
			: collect(scopedHome.data?.runSet, scopedRuntime.data?.data ?? []);
	const expired =
		showExpired && canDecide
			? (clearableExpired.data?.data ?? []).map((approval) =>
					runtimeApprovalItem(approval, tediNames),
				)
			: [];
	const count = approvalAttentionCount({
		home: everywhere.home,
		runtime: everywhere.runtime,
		work: workStartPending.length,
	});
	const runtimeTotal = runtime.data?.pagination?.total ?? 0;
	const runtimeShown = runtime.data?.data.length ?? 0;

	const respondHome = useMutation({
		mutationFn: ({
			runId,
			decision,
			delegateRecommendation,
		}: {
			runId: string;
			decision: "approve" | "reject";
			delegateRecommendation?: boolean;
		}) =>
			osChatMutationApi.kernelRuntime.respondApproval({
				runId,
				decision,
				delegateRecommendation,
			}),
	});
	const resolveRuntime = useMutation({
		mutationFn: ({
			id,
			status,
			delegateRecommendation,
		}: {
			id: string;
			status: "approved" | "rejected";
			delegateRecommendation?: boolean;
		}) =>
			osApi.tediApprovals.resolve({
				id,
				status,
				delegateRecommendation,
				resolution:
					status === "approved"
						? "Approved in Tedix OS after reading the request."
						: "Rejected in Tedix OS after reading the request.",
			}),
	});
	const clearExpired = useMutation({
		mutationFn: () => osApi.tediApprovals.clearExpired({}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const [pendingKeys, setPendingKeys] = useState<readonly string[]>([]);
	const [outcome, setOutcome] = useState<ApprovalOutcome | null>(null);
	const [error, setError] = useState<unknown>(null);

	async function refresh() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
			queryClient.invalidateQueries({
				queryKey: pendingHomeDelegationsQueryOptions().queryKey,
			}),
			workspaceId !== null
				? queryClient.invalidateQueries({
						queryKey: pendingHomeDelegationsQueryOptions(workspaceId).queryKey,
					})
				: null,
			conversationId !== null
				? queryClient.invalidateQueries({
						queryKey: homeRunSetQueryOptions(conversationId).queryKey,
					})
				: null,
		]);
	}

	function decideOne(item: ApprovalListItem, choice: ApprovalChoice) {
		if (item.resolution?.kind === "recording")
			return Promise.reject(
				new Error("A decision on this request is still being recorded"),
			);
		// An unfinished recorded decision can only be finished, never reversed.
		const status =
			item.resolution?.kind === "finish"
				? item.resolution.decision === "approve"
					? "approved"
					: "rejected"
				: choice === "recommended"
					? item.recommendation
					: choice;
		const delegateRecommendation =
			(choice === "recommended" && !item.resolution) || undefined;
		return item.target.plane === "home"
			? respondHome.mutateAsync({
					runId: item.target.runId,
					decision: status === "approved" ? "approve" : "reject",
					delegateRecommendation,
				})
			: resolveRuntime.mutateAsync({
					id: item.target.approvalId,
					status,
					delegateRecommendation,
				});
	}

	/**
	 * One decision for every request in `row`, in order. It stops at the first
	 * failure so the rest stay waiting rather than half-decided.
	 */
	async function decide(
		row: readonly ApprovalListItem[],
		choice: ApprovalChoice,
	): Promise<ApprovalOutcome | null> {
		if (row.length === 0) return null;
		if (row.length > 1 && row.some((item) => item.actionType === MCP_TOOL_CALL))
			return null;
		const keys = row.map((item) => item.key);
		setPendingKeys((current) => [...current, ...keys]);
		setError(null);
		const status =
			choice === "recommended"
				? (row[0]?.recommendation ?? "rejected")
				: choice;
		let decided = 0;
		// An approved tool call ran inside the decision; its result comes back
		// on the resolved request.
		const executions: (OwnerToolExecutionRecord | null)[] = [];
		try {
			for (const item of row) {
				const settled = await decideOne(item, choice);
				executions.push(
					item.target.plane === "runtime"
						? parseOwnerToolExecution(
								(settled as { payload?: Record<string, unknown> } | null)
									?.payload?.execution,
							)
						: null,
				);
				decided += 1;
			}
		} catch (failure) {
			setError(failure);
		} finally {
			setPendingKeys((current) => current.filter((key) => !keys.includes(key)));
		}
		const result =
			decided > 0
				? approvalOutcome(row.slice(0, decided), status, executions)
				: null;
		if (result) setOutcome(result);
		await refresh();
		return result;
	}

	return {
		items,
		workStartPending,
		expired,
		focusedExpired:
			canDecide && focusedRow?.review.timeout.expired
				? runtimeApprovalItem(focusedRow, tediNames)
				: null,
		count,
		/** What waits in the one workspace asked for; null without one. */
		workspace: inWorkspace && {
			items: inWorkspace.items,
			count: inWorkspace.home + inWorkspace.runtime,
			loading:
				(conversationId !== null && runSet.isLoading) ||
				scopedRuntime.isPending,
		},
		/** More runtime requests exist than one read returns. */
		hidden: Math.max(0, runtimeTotal - runtimeShown),
		tediNames,
		canDecide,
		loading:
			(conversationId !== null && runSet.isLoading) ||
			runtime.isPending ||
			workStart.isPending ||
			(Boolean(focusApprovalId) && focused.isPending),
		readError: runtime.error ?? workStart.error ?? focused.error,
		readRetrying:
			runtime.isFetching || workStart.isFetching || focused.isFetching,
		retryReads: () =>
			Promise.all([
				...(runtime.isError ? [runtime.refetch({ cancelRefetch: false })] : []),
				...(focused.isError ? [focused.refetch({ cancelRefetch: false })] : []),
				...(workStart.isError
					? [workStart.refetch({ cancelRefetch: false })]
					: []),
			]),
		error,
		outcome,
		dismissOutcome: () => setOutcome(null),
		isPending: (key: string) => pendingKeys.includes(key),
		busy: pendingKeys.length > 0,
		decide,
		/** Re-read every source; the Retry for a decision being recorded. */
		refresh,
		clearExpired,
	};
}
