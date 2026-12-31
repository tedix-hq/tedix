import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OwnerToolApprovalExecution } from "@tedix/db/queries/owner-tool-approvals/execution";
import { optionalText } from "../../../lib/optional-text";
import { organizationGatewaySlug } from "../../../lib/organization-mcp-gateway-slug";
import { isWorkPlatformApproval } from "../work-items/platform-approval";
import {
	OWNER_TOOL_CALL_KIND,
	type OwnerToolCallPayload,
} from "./owner-tool-approval-settlement";

/**
 * Structural guard. Policy rows (`resolvedBy: "policy"`) share the kind but
 * carry no fingerprint or target: they recorded a call that already ran.
 */
export function parseOwnerToolCallPayload(
	value: unknown,
): OwnerToolCallPayload | null {
	if (!isRecord(value) || value.kind !== OWNER_TOOL_CALL_KIND) return null;
	const {
		initiatedByUserId,
		appSlug,
		toolId,
		target,
		args,
		fingerprint,
		execution,
	} = value;
	if (
		((typeof initiatedByUserId !== "string" || !initiatedByUserId) &&
			!isWorkPlatformApproval(value)) ||
		typeof appSlug !== "string" ||
		!appSlug ||
		typeof toolId !== "string" ||
		!toolId ||
		typeof fingerprint !== "string" ||
		!fingerprint ||
		!isRecord(target) ||
		!isRecord(args)
	)
		return null;
	const savedExecution = parseOwnerToolExecution(execution);
	return {
		kind: OWNER_TOOL_CALL_KIND,
		initiatedByUserId:
			typeof initiatedByUserId === "string" ? initiatedByUserId : null,
		appSlug,
		toolId,
		target,
		args,
		fingerprint,
		...(isRecord(value.requestingAgent)
			? { requestingAgent: value.requestingAgent }
			: {}),
		...(isRecord(value.requestingTedi)
			? { requestingTedi: value.requestingTedi }
			: {}),
		...(typeof value.workItemId === "string"
			? { workItemId: value.workItemId }
			: {}),
		...(savedExecution ? { execution: savedExecution } : {}),
	};
}

/** The saved run of an approved call; a part of the wrong type counts as absent. */
function parseOwnerToolExecution(
	value: unknown,
): OwnerToolApprovalExecution | null {
	if (
		!isRecord(value) ||
		(value.status !== "queued" &&
			value.status !== "running" &&
			value.status !== "executed" &&
			value.status !== "failed") ||
		typeof value.startedAt !== "string"
	)
		return null;
	return {
		status: value.status,
		startedAt: value.startedAt,
		nextAttemptAt: optionalText(value.nextAttemptAt),
		finishedAt: optionalText(value.finishedAt),
		summary: optionalText(value.summary),
		error: optionalText(value.error),
		...(typeof value.retryable === "boolean"
			? { retryable: value.retryable }
			: {}),
		...(typeof value.attempt === "number" ? { attempt: value.attempt } : {}),
		retriedBy: optionalText(value.retriedBy),
		...(value.actionBy === "requester"
			? { actionBy: "requester" as const }
			: {}),
		dismissedAt: optionalText(value.dismissedAt),
		dismissedBy: optionalText(value.dismissedBy),
	};
}

/** The gateway a deferred replay uses: `connect` has no tenant surface for a service caller. */
export function ownerToolReplayAppSlug(input: {
	appSlug: string;
	organizationId: string;
	organizationSlug: string;
}): string {
	return input.appSlug === "connect"
		? organizationGatewaySlug(input.organizationSlug, input.organizationId)
		: input.appSlug;
}

/** A short sentence for people, from the tool's result. */
export function ownerToolExecutionSummary(
	toolId: string,
	data: unknown,
): string {
	const action = toolId.split("__").at(-1)!.replace(/[_-]+/g, " ").trim();
	const record = isRecord(data) ? data : undefined;
	const detail =
		record && typeof record.message === "string"
			? record.message
			: record && typeof record.id === "string"
				? `id ${record.id}`
				: null;
	const sentence = action.charAt(0).toUpperCase() + action.slice(1);
	return (detail ? `${sentence}: ${detail}` : sentence).slice(0, 200);
}

/**
 * Gateway RPC endpoints whose approved call continues under the same approval
 * until the tool reports it is complete. Each must accept `resumeAfter` and
 * report `complete`, `dryRun` and, per kind, `examined`, `remaining`,
 * `nextAfterId`, `deleted` and `skipped`, and must only narrow what it does
 * when given `resumeAfter`.
 */
export const CONTINUABLE_OWNER_TOOL_ENDPOINTS: ReadonlySet<string> = new Set([
	"osWorkspaces/workspaces/purgeArchived",
]);
/** Runs one approval may make, the first included. */
export const MAX_OWNER_TOOL_CONTINUATION_RUNS = 100;
/** Purge ids kept on the request; every run's id is also on its receipt and audit rows. */
const CONTINUATION_PURGE_ID_LIMIT = 100;

interface KindTotals {
	deleted: number;
	skipped: number;
}

/** What `$.continuation` holds on a continuing request. */
export interface OwnerToolContinuation {
	/** Runs finished so far. */
	runs: number;
	/** The arguments the owner approved; `$.args` holds the narrowed ones. */
	approvedArgs: Record<string, unknown>;
	totals: Record<string, KindTotals>;
	purgeIds: string[];
}

export function isContinuableCall(payload: OwnerToolCallPayload): boolean {
	return (
		payload.target.transport === "rpc" &&
		typeof payload.target.endpoint === "string" &&
		CONTINUABLE_OWNER_TOOL_ENDPOINTS.has(payload.target.endpoint) &&
		payload.args.dryRun === false
	);
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

export function parseOwnerToolContinuation(
	value: unknown,
): OwnerToolContinuation | null {
	if (
		!isRecord(value) ||
		typeof value.runs !== "number" ||
		!isRecord(value.approvedArgs)
	)
		return null;
	const totals: Record<string, KindTotals> = {};
	if (isRecord(value.totals))
		for (const [kind, total] of Object.entries(value.totals))
			if (isRecord(total))
				totals[kind] = {
					deleted: count(total.deleted),
					skipped: count(total.skipped),
				};
	return {
		runs: value.runs,
		approvedArgs: value.approvedArgs,
		totals,
		purgeIds: Array.isArray(value.purgeIds)
			? value.purgeIds.filter((id): id is string => typeof id === "string")
			: [],
	};
}

type ContinuationStep =
	| { kind: "continue"; args: Record<string, unknown> }
	| { kind: "done"; reason: string | null };

/**
 * The state after one run of a continuable call, and whether and with which
 * arguments it runs again. Arguments only ever narrow: kinds that finished
 * are dropped and each kind left resumes after the last item it examined.
 */
export function nextOwnerToolContinuation(input: {
	args: Record<string, unknown>;
	prior: OwnerToolContinuation | null;
	data: unknown;
	approvalExpiresAt: string;
	now: number;
}): { state: OwnerToolContinuation; step: ContinuationStep } {
	const { args, prior, data } = input;
	const runs = (prior?.runs ?? 0) + 1;
	const totals = { ...(prior?.totals ?? {}) };
	const purgeIds = [...(prior?.purgeIds ?? [])];
	const record = isRecord(data) ? data : {};
	if (
		typeof record.purgeId === "string" &&
		purgeIds.length < CONTINUATION_PURGE_ID_LIMIT
	)
		purgeIds.push(record.purgeId);
	const kinds = Array.isArray(args.kinds)
		? args.kinds.filter((kind): kind is string => typeof kind === "string")
		: [];
	const priorResume = isRecord(args.resumeAfter) ? args.resumeAfter : {};
	const left: string[] = [];
	const resumeAfter: Record<string, string> = {};
	let examined = 0;
	for (const kind of kinds) {
		const result = isRecord(record[kind]) ? record[kind] : null;
		if (result) {
			const total = totals[kind] ?? { deleted: 0, skipped: 0 };
			totals[kind] = {
				deleted: total.deleted + count(result.deleted),
				skipped: total.skipped + count(result.skipped),
			};
			examined += count(result.examined);
		}
		if (result && count(result.remaining) === 0) continue;
		left.push(kind);
		const after =
			result && typeof result.nextAfterId === "string"
				? result.nextAfterId
				: priorResume[kind];
		if (typeof after === "string" && after) resumeAfter[kind] = after;
	}
	const state: OwnerToolContinuation = {
		runs,
		approvedArgs: prior?.approvedArgs ?? args,
		totals,
		purgeIds,
	};
	const reason =
		record.dryRun !== false
			? "not a deleting run"
			: record.complete === true || left.length === 0
				? null
				: examined === 0 && record.stoppedBy !== "database_busy"
					? "stopped: the last run could not check any item"
					: runs >= MAX_OWNER_TOOL_CONTINUATION_RUNS
						? `stopped after ${runs} runs; approve a new purge for the rest`
						: Date.parse(input.approvalExpiresAt) <= input.now
							? "stopped: the approval expired; approve a new purge for the rest"
							: undefined;
	if (reason !== undefined) return { state, step: { kind: "done", reason } };
	return {
		state,
		step: {
			kind: "continue",
			args: {
				...args,
				kinds: left,
				...(Object.keys(resumeAfter).length > 0 ? { resumeAfter } : {}),
			},
		},
	};
}

/** "Deleted 34 workspaces, 120 outputs over 3 runs", for the request and Activity. */
export function ownerToolContinuationSummary(
	state: OwnerToolContinuation,
	note: string | null,
): string {
	const parts = Object.entries(state.totals).map(
		([kind, total]) =>
			`${total.deleted} ${kind}${total.skipped ? ` (${total.skipped} skipped)` : ""}`,
	);
	const runs = `${state.runs} run${state.runs === 1 ? "" : "s"}`;
	return `Deleted ${parts.join(", ") || "nothing"} over ${runs}${note ? `; ${note}` : ""}`.slice(
		0,
		200,
	);
}
