import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	type HomeRunSet,
	HomeRunSetSchema,
	type HomeRunUsage,
} from "@tedix/api-contract/schemas/kernel-runs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import { normalizeCodeResult } from "./code-result";
import { stringValue } from "./home-payload-string";
import {
	type ApprovedDelegationWorkOrder,
	approvedDelegationWorkOrderFromMetadata,
	delegationStatusFromMetadata,
	delegationWorkOrderFromMetadata,
	writeDeclinedFromMetadata,
} from "./home-run-approval";

// Terminal run statuses — a typed subset of the canonical TediRunStatus enum
// (queued/running are the only in-flight states). Typing it as TediRunStatus
// makes any contract change a typecheck error here, which kills the old
// "canceled"/"cancelled" string-drift hedge. Unknown statuses stay non-terminal
// (fail-open: keep polling).
const SETTLED_HOME_RUN_STATUSES = new Set<TediRunStatus>([
	"completed",
	"failed",
	"canceled",
	"requires_approval",
]);

export interface HomeRunSummary {
	assistantText: string;
	approvedDelegationWorkOrder?: ApprovedDelegationWorkOrder;
	childRunId?: string;
	childRunPreview?: string;
	conversationId?: string;
	delegationMode?: string;
	delegationObjective?: string;
	delegationOutputContract?: string;
	delegationReason?: string;
	delegationResolution?: string;
	delegationResolvedAt?: string;
	delegationStatus?: string;
	delegationError?: string;
	delegatedTediId?: string;
	homeRunId: string;
	kernelRoute?: Record<string, unknown>;
	progressDetail?: string;
	progressLabel?: string;
	/**
	 * PRESENTATION ONLY, never from the server: the prefix of this run's answer
	 * that the CLI's live region already promoted into the terminal's scrollback.
	 * The summary renderer drops it so the canonical message is not reprinted on
	 * top of text the user has already read.
	 */
	renderedAnswerPrefix?: string;
	status?: string;
	targetTediId?: string;
	targetTediLabel?: string;
	/**
	 * Per-run token usage from the kernel run-set; drives the panel ↓N count.
	 * Shared shape from the contract (HomeRunUsageSchema) so it can't drift.
	 */
	usage?: HomeRunUsage;
	workItemId?: string;
	/**
	 * Present when a `propose_tool_write` run COMPLETED without creating an
	 * approval card — the kernel internally declined the write (e.g. the provider
	 * connection is unconfirmed). The run row's optimistic answer text otherwise
	 * reads like the draft was made; this lets the CLI flag that nothing happened.
	 */
	writeDeclined?: { stage: string; detail?: string };
}

/** Transcript rows per page, for the same gateway-budget reason. */
export const HOME_MESSAGES_PAGE = 10;

export const HOME_RUN_SET_PAGE = 20;

function parseMcpJson(
	payload: string,
	method: string,
): { error?: unknown; result?: unknown } {
	try {
		return JSON.parse(payload) as { error?: unknown; result?: unknown };
	} catch {
		throw new Error(
			`MCP ${method} returned invalid JSON: ${payload.slice(0, 120)}`,
		);
	}
}

export function parseMcpResponsePayload(
	text: string,
	method: string,
): { error?: unknown; result?: unknown } {
	const trimmed = text.trim();
	if (!trimmed) throw new Error(`MCP ${method} returned an empty response`);
	if (trimmed.startsWith("{")) {
		return parseMcpJson(trimmed, method);
	}
	for (const event of trimmed.split(/\r?\n\r?\n/).reverse()) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (data && data !== "[DONE]" && data.startsWith("{")) {
			return parseMcpJson(data, method);
		}
	}
	throw new Error(
		`MCP ${method} returned unsupported response content: ${trimmed.slice(0, 120)}`,
	);
}

/**
 * Normalize a completed MCP tool result through the canonical Tedix pipeline.
 * Task polling and approval input remain CLI responsibilities and finish before
 * this function runs; result semantics must match every other Tedix surface.
 */
/**
 * The API rejects a forwarded access token that has expired
 * (apps/api/src/rpc/orpc.ts). It arrives as an application-level UNAUTHORIZED,
 * so it is matched on the server's own wording rather than a status code.
 */
export function isExpiredSessionError(error: unknown): boolean {
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	return /Forwarded MCP user token is expired/i.test(message);
}

export function unwrapToolResult(
	result: unknown,
	toolName = "tedix-cli.tool",
): unknown {
	return unwrapCallToolResult(result, toolName);
}

/**
 * Validate a read_home_run_set payload against the canonical HomeRunSetSchema.
 * The MCP payload is either the run-set directly or wrapped as `{ runSet: {…} }`.
 * Returns the typed HomeRunSet on success, or null so callers fall back to the
 * defensive findRunArray digging — never throws (fail-open). This is the same
 * contract Tedix OS consumes typed; the CLI just validates the proxied MCP payload.
 */
export function coerceHomeRunSet(payload: unknown): HomeRunSet | null {
	const candidate =
		isRecord(payload) && isRecord(payload.runSet) ? payload.runSet : payload;
	const parsed = HomeRunSetSchema.safeParse(candidate);
	if (!parsed.success && process.env.TEDIX_DEBUG) {
		// Surface contract drift (the run-set no longer matches HomeRunSetSchema)
		// without breaking — the caller falls back to defensive digging.
		console.error(
			"[coerceHomeRunSet] payload failed HomeRunSetSchema; using fallback:",
			parsed.error.issues.slice(0, 3),
		);
	}
	return parsed.success ? parsed.data : null;
}

function runFromPayload(payload: unknown): Record<string, unknown> | null {
	if (!isRecord(payload)) return null;
	const run = payload.run;
	return isRecord(run) ? run : null;
}

function runIdFromPayload(payload: unknown): string | null {
	const run = runFromPayload(payload);
	if (typeof run?.id === "string" && run.id) return run.id;
	if (isRecord(payload)) {
		const task = payload.task;
		if (isRecord(task) && typeof task.id === "string" && task.id) {
			return task.id;
		}
	}
	return null;
}

/**
 * Extract the delegated-child stop outcome a `cancel` propagated to a live child.
 * It lands in `run.metadata.delegatedChildStop` asynchronously AFTER the cancel
 * ack, so the cancel command polls the run for it. Null until it settles.
 */
export function delegatedChildStopFromPayload(
	payload: unknown,
): { outcome: string; childRunId?: string } | null {
	const normalized = normalizeCodeResult(payload);
	if (normalized.truncated) return null;
	payload = normalized.value;
	const run = runFromPayload(payload);
	const metadata = isRecord(run?.metadata) ? run.metadata : {};
	const stop = isRecord(metadata.delegatedChildStop)
		? metadata.delegatedChildStop
		: null;
	const outcome = stop ? stringValue(stop.outcome) : undefined;
	if (!outcome) return null;
	const childRunId = stop ? stringValue(stop.childRunId) : undefined;
	return { outcome, ...(childRunId ? { childRunId } : {}) };
}

function routeFromRun(run: Record<string, unknown> | null) {
	const metadata = isRecord(run?.metadata) ? run.metadata : {};
	const route = metadata.kernelRoute;
	return isRecord(route) ? route : undefined;
}

/** Recursively find the first run-like array (elements with an id) in a payload. */
function findRunArray(payload: unknown): unknown[] | null {
	if (Array.isArray(payload)) {
		return payload.some(
			(e) =>
				isRecord(e) &&
				(typeof e.id === "string" ||
					typeof e.homeRunId === "string" ||
					typeof e.runId === "string"),
		)
			? payload
			: null;
	}
	if (!isRecord(payload)) return null;
	for (const key of ["runs", "data", "items", "results"]) {
		const found = findRunArray(payload[key]);
		if (found) return found;
	}
	for (const value of Object.values(payload)) {
		const found = findRunArray(value);
		if (found) return found;
	}
	return null;
}

/**
 * Best-effort recovery of the most recent run id + status from a
 * `read_home_run_set` payload, used when a blocking `ask` stalls but the
 * durable run was created. Defensive about payload shape; null if none found.
 *
 * Tie-breaking: equal or missing timestamps → prefer the last array element
 * (newest insertion order). Missing/unparseable timestamps sort as -Infinity so
 * any real timestamp wins over them.
 */
export function latestRunFromSet(
	payload: unknown,
	clientSubmissionId?: string,
): { homeRunId: string; status?: string } | null {
	// Prefer the contract-validated run array; fall back to defensive digging.
	const arr = coerceHomeRunSet(payload)?.runs ?? findRunArray(payload);
	if (!arr || arr.length === 0) return null;
	let latest: Record<string, unknown> | null = null;
	let latestStamp = -Infinity;
	for (const entry of arr) {
		if (!isRecord(entry)) continue;
		if (clientSubmissionId) {
			const metadata = isRecord(entry.metadata) ? entry.metadata : {};
			if (metadata.clientSubmissionId !== clientSubmissionId) continue;
		}
		const rawStamp =
			stringValue(entry.createdAt) ?? stringValue(entry.startedAt);
		// Parse numerically; missing or unparseable stamps become -Infinity so
		// any real timestamp wins. On a tie, the later element wins (>=).
		const stamp = rawStamp ? Date.parse(rawStamp) : Number.NaN;
		const numStamp = Number.isNaN(stamp) ? -Infinity : stamp;
		if (latest === null || numStamp >= latestStamp) {
			latest = entry;
			latestStamp = numStamp;
		}
	}
	if (!latest) return null;
	const id =
		stringValue(latest.id) ??
		stringValue(latest.homeRunId) ??
		stringValue(latest.runId);
	if (!id) return null;
	return { homeRunId: id, status: stringValue(latest.status) };
}

function assistantTextFromPayload(payload: unknown): string {
	if (!isRecord(payload)) return "";
	const assistantMessage = payload.assistantMessage;
	if (isRecord(assistantMessage)) {
		const content = stringValue(assistantMessage.content);
		if (content) return content;
	}
	const run = runFromPayload(payload);
	const route = routeFromRun(run);
	const metadata = isRecord(run?.metadata) ? run.metadata : {};
	// For routes whose durable route answer is null, the rendered operator-facing
	// text is in run.metadata.bodyExecutionResult.summary (written by the turn
	// body). It is the only authoritative answer on the poll path because:
	// (a) ask initial ack has assistantMessage:undefined when dispatched async to DO
	// (b) read_home_run never includes assistantMessage
	// (c) delegate/direct routes can have route.answer === null.
	const bodyResultSummary = stringValue(
		isRecord(metadata.bodyExecutionResult)
			? metadata.bodyExecutionResult.summary
			: undefined,
	);
	return (
		stringValue(route?.answer) ??
		stringValue(route?.clarifyingQuestion) ??
		bodyResultSummary ??
		stringValue(metadata.childRunPreview) ??
		""
	);
}

export function summarizeHomePayload(payload: unknown): HomeRunSummary | null {
	const normalized = normalizeCodeResult(payload);
	if (normalized.truncated) return null;
	payload = normalized.value;
	const run = runFromPayload(payload);
	const homeRunId = runIdFromPayload(payload);
	if (!homeRunId) return null;
	const status = stringValue(run?.status);
	const route = routeFromRun(run);
	const progress = isRecord(run?.progress) ? run.progress : {};
	const metadata = isRecord(run?.metadata) ? run.metadata : {};
	const homeDelegation = isRecord(metadata.homeDelegation)
		? metadata.homeDelegation
		: {};
	const delegationDecision = isRecord(homeDelegation.decision)
		? homeDelegation.decision
		: {};
	const delegationWorkOrder = delegationWorkOrderFromMetadata(
		metadata,
		homeDelegation,
	);
	const cancelReason = stringValue(metadata.cancelReason);
	const assistantText =
		status === "canceled"
			? cancelReason
				? `Home run canceled by operator: ${cancelReason}`
				: "Home run canceled by operator."
			: assistantTextFromPayload(payload);
	return {
		homeRunId,
		status,
		conversationId: stringValue(run?.conversationId),
		delegatedTediId: stringValue(run?.delegatedTediId),
		childRunId:
			stringValue(run?.childRunId) ?? stringValue(metadata.childRunId),
		delegationError: stringValue(metadata.delegationError),
		delegationMode: stringValue(delegationDecision.mode),
		delegationObjective: stringValue(delegationWorkOrder.objective),
		delegationOutputContract: stringValue(delegationWorkOrder.outputContract),
		delegationReason: stringValue(delegationDecision.reason),
		delegationResolution: stringValue(homeDelegation.resolution),
		delegationResolvedAt: stringValue(homeDelegation.resolvedAt),
		delegationStatus: delegationStatusFromMetadata(metadata, homeDelegation),
		progressLabel: stringValue(progress.label),
		progressDetail: stringValue(progress.detail),
		kernelRoute: route,
		approvedDelegationWorkOrder: approvedDelegationWorkOrderFromMetadata(
			metadata,
			homeDelegation,
		),
		childRunPreview: stringValue(metadata.childRunPreview),
		assistantText,
		targetTediId: stringValue(route?.targetTediId),
		targetTediLabel: stringValue(route?.targetTediLabel),
		workItemId: stringValue(metadata.workItemId),
		...writeDeclinedFromMetadata(metadata),
	};
}

export function isSettledHomeStatus(status: string | undefined): boolean {
	return (
		status !== undefined &&
		(SETTLED_HOME_RUN_STATUSES as ReadonlySet<string>).has(status)
	);
}
