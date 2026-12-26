import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { type HomeRunSummary, summarizeHomePayload } from "./home-payload";
import { stringValue } from "./home-payload-string";
import { isPendingHomeApproval } from "./home-run-approval";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult } from "./code-result";
import {
	dutyProblemText,
	RUNNER_DISABLED_PROBLEM,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";

/**
 * Compact operator dashboard built purely from already-fetched gateway reads.
 *
 * The orchestrator fetches a `read_home_run_set` payload (and optionally a
 * `read_child_run_tree` payload) via `TedixHomeClient` and hands the raw,
 * unwrapped payload objects to these PURE functions — there is no network here.
 * Every field access is guarded; a malformed payload yields empty buckets
 * rather than a throw (fail-soft, with a console.error diagnostic).
 */
export interface StatusReport {
	workQueue?: Array<{ id: string; title: string; priority: string }>;
	errors?: string[];
	runnersOff?: string[];
	runnerProblems?: Array<{
		id: string;
		executor: string;
		reason: string;
		restartInSeconds?: number;
	}>;
	conversationId: string;
	activeRuns: Array<{
		homeRunId: string;
		status: string;
		label?: string;
		targetTedi?: string;
	}>;
	pendingApprovals: Array<{ homeRunId: string; summary?: string }>;
	recentDelegations: Array<{
		tedi: string;
		/** The run a person reads with `tedix run <id>`. */
		homeRunId?: string;
		childRunId: string;
		status?: string;
		preview?: string;
	}>;
}

/**
 * Terminal/settled run statuses. Re-derived locally rather than reusing
 * `isSettledHomeStatus`: that helper counts `requires_approval` as settled, but
 * an operator dashboard wants approval-blocked runs to surface as ACTIVE (they
 * still need a human). A run is active when it carries a non-empty status that
 * is not one of these terminal values (so queued / running / requires_approval
 * / waiting / active all qualify).
 */
export const TERMINAL_STATUSES = new Set<TediRunStatus>([
	"completed",
	"failed",
	"canceled",
]);

function isActiveStatus(status: string | undefined): boolean {
	return (
		status !== undefined &&
		!(TERMINAL_STATUSES as ReadonlySet<string>).has(status)
	);
}

/**
 * Recursively locate the run array inside a `read_home_run_set` payload. The
 * canonical shape is `{ runSet: { runs: [...], activeRunIds: [...] } }`, but we
 * tolerate a flatter `{ runs: [...] }` or common container keys, mirroring the
 * defensiveness of `latestRunFromSet`. Returns only record entries.
 */
function findRunsArray(payload: unknown): Record<string, unknown>[] {
	if (Array.isArray(payload)) {
		const records = payload.filter(isRecord);
		return records.some(
			(entry) =>
				"id" in entry ||
				"homeRunId" in entry ||
				"runId" in entry ||
				"status" in entry,
		)
			? records
			: [];
	}
	if (!isRecord(payload)) return [];
	for (const key of ["runs", "data", "items", "results"]) {
		const found = findRunsArray(payload[key]);
		if (found.length > 0) return found;
	}
	for (const value of Object.values(payload)) {
		const found = findRunsArray(value);
		if (found.length > 0) return found;
	}
	return [];
}

/** Flatten a `read_child_run_tree` payload into a flat list of nodes. */
function flattenTreeNodes(payload: unknown): Record<string, unknown>[] {
	const root = isRecord(payload) ? payload : {};
	const tree = isRecord(root.tree) ? root.tree : root;
	const nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
	const out: Record<string, unknown>[] = [];
	const walk = (list: unknown[]) => {
		for (const node of list) {
			if (!isRecord(node)) continue;
			out.push(node);
			if (Array.isArray(node.children)) walk(node.children);
		}
	};
	walk(nodes);
	return out;
}

function nodePreview(node: Record<string, unknown>): string | undefined {
	const metadata = isRecord(node.metadata) ? node.metadata : {};
	const progress = isRecord(metadata.progress) ? metadata.progress : {};
	return (
		stringValue(metadata.preview) ??
		stringValue(progress.detail) ??
		stringValue(progress.label)
	);
}

function targetTediOf(summary: HomeRunSummary): string | undefined {
	return (
		summary.targetTediLabel ?? summary.targetTediId ?? summary.delegatedTediId
	);
}

function routeKindOf(summary: HomeRunSummary): string | undefined {
	return isRecord(summary.kernelRoute)
		? stringValue(summary.kernelRoute.routeKind)
		: undefined;
}

/**
 * Pure: parse a `read_home_run_set` payload (+ optional `read_child_run_tree`
 * payload) into a {@link StatusReport}. Never throws — any unexpected failure
 * yields empty buckets with a console.error diagnostic.
 */
export function buildStatusReport(input: {
	conversationId: string;
	runSet: unknown;
	childTree?: unknown;
	errors?: string[];
	duties?: SupervisorDutyStatus[];
	workspace?: string;
	organization?: string;
	now?: number;
}): StatusReport {
	const conversationId = input.conversationId;
	const now = input.now ?? Date.now();
	const runnersOff: string[] = [];
	const runnerProblems: NonNullable<StatusReport["runnerProblems"]> = [];
	for (const duty of input.duties ?? []) {
		if (
			duty.kind !== "service" ||
			duty.workspace !== input.workspace ||
			duty.organization !== input.organization ||
			now - Date.parse(duty.observedAt) >= 120_000
		)
			continue;
		if (duty.lastProblem === RUNNER_DISABLED_PROBLEM) {
			if (duty.state === "stopped") runnersOff.push(duty.executor);
			continue;
		}
		if (!duty.lastProblem) continue;
		runnerProblems.push({
			id: duty.id,
			executor: duty.executor,
			reason: dutyProblemText(duty),
			...(duty.state === "waiting" && duty.retryAt
				? {
						restartInSeconds: Math.max(
							0,
							Math.ceil((Date.parse(duty.retryAt) - now) / 1000),
						),
					}
				: {}),
		});
	}
	const runnerStatus = {
		...(runnersOff.length ? { runnersOff } : {}),
		...(runnerProblems.length ? { runnerProblems } : {}),
	};
	try {
		// Both reads run as Code Mode, so a payload may still be the gateway
		// envelope `{ executionId, result }`, and an oversized result is a
		// truncation preview. A preview holds no runs; treating it as an empty
		// conversation is what made `tedix status` report nothing in flight while
		// a delegated run was in progress, so it is an error, never silence.
		const errors = [...(input.errors ?? [])];
		const runSet = normalizeCodeResult(input.runSet);
		if (runSet.truncated)
			errors.push(
				`Runs: ${runSet.truncationHint ?? "result truncated by the Code Mode gateway"}`,
			);
		const childTree = normalizeCodeResult(input.childTree);
		if (childTree.truncated)
			errors.push(
				`Delegations: ${childTree.truncationHint ?? "result truncated by the Code Mode gateway"}`,
			);

		// Wrap each row in the run envelope expected by summarizeHomePayload.
		const summaries: HomeRunSummary[] = [];
		for (const row of findRunsArray(runSet.truncated ? null : runSet.value)) {
			const summary = summarizeHomePayload({ run: row });
			if (summary) summaries.push(summary);
		}

		const activeRuns: StatusReport["activeRuns"] = [];
		const pendingApprovals: StatusReport["pendingApprovals"] = [];
		for (const summary of summaries) {
			const pendingApproval = isPendingHomeApproval(summary);
			if (isActiveStatus(summary.status) || pendingApproval) {
				const target = targetTediOf(summary);
				activeRuns.push({
					homeRunId: summary.homeRunId,
					// Project a live operator decision as an approval gate.
					status: pendingApproval
						? "requires_approval"
						: (summary.status ?? ""),
					...(pendingApproval
						? { label: "Awaiting approval" }
						: summary.progressLabel
							? { label: summary.progressLabel }
							: {}),
					...(target ? { targetTedi: target } : {}),
				});
			}
			if (pendingApproval) {
				const text =
					summary.delegationObjective ??
					summary.progressLabel ??
					(summary.assistantText || undefined) ??
					routeKindOf(summary);
				pendingApprovals.push({
					homeRunId: summary.homeRunId,
					...(text ? { summary: text } : {}),
				});
			}
		}

		// Delegations: prefer the child-tree projection (per-tedi child runs) when
		// it carries any; otherwise fall back to run rows carrying both a
		// delegatedTediId and a childRunId. A present-but-empty tree falls through
		// so run-level delegations are not hidden.
		const treeDelegations: StatusReport["recentDelegations"] = [];
		for (const node of flattenTreeNodes(
			childTree.truncated ? undefined : childTree.value,
		)) {
			const childRunId = stringValue(node.childRunId);
			if (!childRunId) continue;
			const preview = nodePreview(node);
			const homeRunId = stringValue(node.homeRunId);
			treeDelegations.push({
				tedi:
					stringValue(node.label) ??
					stringValue(node.delegatedTediId) ??
					"unknown",
				...(homeRunId ? { homeRunId } : {}),
				childRunId,
				...(stringValue(node.status)
					? { status: stringValue(node.status) }
					: {}),
				...(preview ? { preview } : {}),
			});
		}

		const runDelegations: StatusReport["recentDelegations"] = [];
		for (const summary of summaries) {
			if (!summary.delegatedTediId || !summary.childRunId) continue;
			const preview =
				summary.childRunPreview ?? (summary.assistantText || undefined);
			runDelegations.push({
				tedi: summary.targetTediLabel ?? summary.delegatedTediId,
				homeRunId: summary.homeRunId,
				childRunId: summary.childRunId,
				...(summary.status ? { status: summary.status } : {}),
				...(preview ? { preview } : {}),
			});
		}

		const recentDelegations =
			treeDelegations.length > 0 ? treeDelegations : runDelegations;

		return {
			conversationId,
			activeRuns,
			pendingApprovals,
			recentDelegations,
			...runnerStatus,
			...(errors.length ? { errors } : {}),
		};
	} catch (error) {
		console.error("[status] failed to build status report:", error);
		return {
			conversationId,
			errors: [...(input.errors ?? []), "Could not interpret status data"],
			activeRuns: [],
			pendingApprovals: [],
			recentDelegations: [],
			...runnerStatus,
		};
	}
}

export { renderStatusReport } from "./status-render";
