import type { DbClient } from "@tedix/db/client";
import { listHomeOperatorDecisionAuditEvents } from "@tedix/db/queries/home-reflection";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	type DecisionFact,
	type HomeReflectionBudget,
	MAX_FACTS_PER_CYCLE,
	writeFact,
} from "./home-reflection-facts";

/** Explicit operator decision actions we mine. */
const DECISION_ACTIONS = [
	"approval.approved",
	"approval.rejected",
	"kernel.run.canceled",
	"kernel.run.retried",
] as const;

type DecisionAction = (typeof DECISION_ACTIONS)[number];

/** Hard bound on the folded kernel rationale clause (chars). */
const RATIONALE_MAX_CHARS = 200;

/**
 * Clamp a free-text clause to a hard char bound and strip newlines/tabs so the
 * fact text stays single-line and bounded. Collapses interior whitespace runs.
 */
function clampClause(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? flat.slice(0, max).trimEnd() : flat;
}

/**
 * Pull the kernel's own routing rationale off a run/audit metadata record's
 * `kernelRoute` object (shape per route-schema.ts).
 * Returns the clamped, newline-stripped rationale string, or null when absent or
 * non-string (fail-soft → caller keeps the bare fact text).
 */
function extractRouteRationale(
	metadata: Record<string, unknown>,
): string | null {
	const route = metadata.kernelRoute;
	if (route == null || typeof route !== "object") return null;
	const rationale = (route as Record<string, unknown>).rationale;
	if (typeof rationale !== "string") return null;
	const clamped = clampClause(rationale, RATIONALE_MAX_CHARS);
	return clamped.length > 0 ? clamped : null;
}

/**
 * Build the "why this tedi" clause folded onto a delegation decision fact.
 * No raw actor IDs/IPs/payload — only the chosen tedi id (already a delegation
 * target, not PII) plus the kernel's clamped, sanitized rationale.
 */
function buildDelegationRationaleClause(
	delegatedTediId: string,
	metadata: Record<string, unknown>,
): string | null {
	const rationale = extractRouteRationale(metadata);
	if (!rationale) return null;
	return `Kernel delegated to tedi ${delegatedTediId} for this request because: ${rationale}`;
}

function buildDecisionContent(
	action: DecisionAction,
	metadata: Record<string, unknown>,
	resourceId: string | null,
): string | null {
	// Smoke / CLI / answerless turns: skip anything without meaningful context
	const actionType =
		typeof metadata.actionType === "string" ? metadata.actionType : null;
	// The approval path records the operator note as `resolution`; cancel uses
	// `reason`. Prefer whichever is present (kernel-runtime.ts respondApproval /
	// cancelRun audit metadata).
	const note = (() => {
		const resolution =
			typeof metadata.resolution === "string"
				? metadata.resolution.trim()
				: null;
		const reason =
			typeof metadata.reason === "string" ? metadata.reason.trim() : null;
		return resolution || reason || null;
	})();
	const delegatedTediId =
		typeof metadata.delegatedTediId === "string"
			? metadata.delegatedTediId
			: null;
	// cancel/retry audit rows carry the run id as resourceId, not in metadata;
	// approvals carry homeRunId. Use whichever identifies the run.
	const homeRunId =
		typeof metadata.homeRunId === "string"
			? metadata.homeRunId
			: typeof resourceId === "string" && resourceId.length > 0
				? resourceId
				: null;

	switch (action) {
		case "approval.approved": {
			if (!actionType) return null;
			const target = actionType.replace(/_/g, " ");
			const suffix = note ? ` (note: ${note.slice(0, 120)})` : "";
			return `Operator approved ${target}${suffix}`.slice(0, 400);
		}
		case "approval.rejected": {
			if (!actionType) return null;
			const target = actionType.replace(/_/g, " ");
			const suffix = note ? ` (reason: ${note.slice(0, 120)})` : "";
			return `Operator rejected ${target}${suffix}`.slice(0, 400);
		}
		case "kernel.run.canceled": {
			const tediLabel = delegatedTediId
				? ` delegated to tedi ${delegatedTediId}`
				: "";
			const suffix = note ? ` (reason: ${note.slice(0, 120)})` : "";
			const runSuffix = homeRunId ? ` [run ${homeRunId.slice(0, 8)}]` : "";
			// When the decision concerns a delegation, fold the kernel's own
			// routing rationale (WHY this tedi) onto the fact. Fail-soft → bare line.
			const why = delegatedTediId
				? buildDelegationRationaleClause(delegatedTediId, metadata)
				: null;
			const whySuffix = why ? `. ${why}` : "";
			return `Operator canceled a Home run${tediLabel}${suffix}${runSuffix}${whySuffix}`.slice(
				0,
				400,
			);
		}
		case "kernel.run.retried": {
			const tediLabel = delegatedTediId ? ` to tedi ${delegatedTediId}` : "";
			const runSuffix = homeRunId ? ` [run ${homeRunId.slice(0, 8)}]` : "";
			// Fold the kernel's routing rationale onto a delegation retry too.
			const why = delegatedTediId
				? buildDelegationRationaleClause(delegatedTediId, metadata)
				: null;
			const whySuffix = why ? `. ${why}` : "";
			return `Operator retried a failed Home run${tediLabel}${runSuffix}${whySuffix}`.slice(
				0,
				400,
			);
		}
	}
}

function extractTediId(
	action: DecisionAction,
	metadata: Record<string, unknown>,
): string | null {
	if (action === "approval.approved" || action === "approval.rejected") {
		const tediId = metadata.tediId;
		return typeof tediId === "string" && tediId.length > 0 ? tediId : null;
	}
	if (action === "kernel.run.canceled" || action === "kernel.run.retried") {
		const delegatedTediId = metadata.delegatedTediId;
		return typeof delegatedTediId === "string" && delegatedTediId.length > 0
			? delegatedTediId
			: null;
	}
	return null;
}

function extractChildRunId(metadata: Record<string, unknown>): string | null {
	const childRunId = metadata.childRunId;
	return typeof childRunId === "string" && childRunId.length > 0
		? childRunId
		: null;
}

export async function mineAuditDecisions(
	db: DbClient,
	{ orgId, since }: { orgId: string; since: Date },
	budget: HomeReflectionBudget,
): Promise<number> {
	// Query audit_events for explicit operator decision actions in the lookback window
	const events = await listHomeOperatorDecisionAuditEvents(db, {
		organizationId: orgId,
		actions: [...DECISION_ACTIONS],
		since,
		limit: MAX_FACTS_PER_CYCLE * 2,
	});

	for (const event of events) {
		if (budget.factsWritten >= MAX_FACTS_PER_CYCLE) {
			budget.budgetHit = true;
			break;
		}

		// Defensive: operator decisions are human-initiated. Skip service/automated
		// actors even if the query filter is bypassed (e.g. in tests).
		if (event.actorType !== "user") {
			budget.factsSkipped++;
			continue;
		}

		const metadata = (event.metadata ?? {}) as Record<string, unknown>;
		const action = event.action as DecisionAction;

		const content = buildDecisionContent(action, metadata, event.resourceId);
		if (!content) {
			budget.factsSkipped++;
			continue;
		}

		const tediId = extractTediId(action, metadata);
		const childRunId = extractChildRunId(metadata);

		const fact: DecisionFact = {
			content,
			tediId,
			childRunId,
			eventId: event.id,
			action,
		};

		try {
			const result = await writeFact(db, orgId, fact);
			if (result === "written") {
				budget.factsWritten++;
			} else {
				budget.factsSkipped++;
				if (result === "budget-exceeded") {
					budget.budgetHit = true;
					break;
				}
			}
		} catch (err) {
			console.error(
				`[home-reflection] Failed to write fact for event ${event.id}`,
				{ exception: safeExceptionTopology(err) },
			);
			budget.factsSkipped++;
		}
	}

	return events.length;
}
