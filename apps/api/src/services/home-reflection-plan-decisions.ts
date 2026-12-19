import type { DbClient } from "@tedix/db/client";
import { listHomePlanDecisionEvents } from "@tedix/db/queries/home-reflection";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	type DecisionFact,
	type HomeReflectionBudget,
	MAX_FACTS_PER_CYCLE,
	writeFact,
} from "./home-reflection-facts";

const PLAN_DECISION_ACTIONS = [
	"home.plan.approved",
	"home.plan.rejected",
] as const;

type PlanDecisionAction = (typeof PLAN_DECISION_ACTIONS)[number];

function buildPlanDecisionContent(
	action: PlanDecisionAction,
	payload: Record<string, unknown>,
): string {
	const assignments = Array.isArray(payload.assignments)
		? (payload.assignments as Array<Record<string, unknown>>)
		: [];
	const ownerIds = assignments
		.map((a) => (typeof a.ownerTediId === "string" ? a.ownerTediId : null))
		.filter((id): id is string => id !== null);
	const n = ownerIds.length;
	const tediList = ownerIds.join(", ");

	// Extract a compact objective summary from the homePlan if present.
	// HomePlan.assignments[].objective is a plain string (HomePlanAssignmentSchema).
	// Cap at 120 chars total to avoid PII/noise bleed.
	let objectiveSummary = "";
	const homePlan = payload.homePlan as
		| Record<string, unknown>
		| null
		| undefined;
	if (homePlan && Array.isArray(homePlan.assignments)) {
		const planAssignments = homePlan.assignments as Array<
			Record<string, unknown>
		>;
		const objectives = planAssignments
			.map((a) => (typeof a.objective === "string" ? a.objective.trim() : null))
			.filter((o): o is string => o !== null && o.length > 0);
		if (objectives.length > 0) {
			const joined = objectives.join("; ");
			objectiveSummary =
				joined.length > 120 ? `${joined.slice(0, 117)}...` : joined;
		}
	}

	if (action === "home.plan.approved") {
		const base = `Operator approved a plan delegating to ${n} tedi${n === 1 ? "" : "s"}: ${tediList}`;
		const suffix = objectiveSummary ? `. Objectives: ${objectiveSummary}` : "";
		return `${base}${suffix}`.slice(0, 400);
	}
	// home.plan.rejected
	const base = `Operator rejected a proposed plan with ${n} tedi${n === 1 ? "" : "s"}: ${tediList}`;
	const suffix = objectiveSummary ? `. Objectives: ${objectiveSummary}` : "";
	return `${base}${suffix}`.slice(0, 400);
}

function extractPlanTediId(
	assignments: Array<Record<string, unknown>>,
): string | null {
	const ownerIds = assignments
		.map((a) => (typeof a.ownerTediId === "string" ? a.ownerTediId : null))
		.filter((id): id is string => id !== null);
	// Tedi-scoped only when exactly one owner; multi-owner → org-scoped (null)
	return ownerIds.length === 1 ? (ownerIds[0] ?? null) : null;
}

export async function minePlanDecisions(
	db: DbClient,
	{ orgId, since }: { orgId: string; since: Date },
	budget: HomeReflectionBudget,
): Promise<number> {
	if (budget.budgetHit) return 0;

	// Plan decisions are operator-initiated; write-tier auto-approval only
	// resolves home_tool_write approvals.
	const planEvents = await listHomePlanDecisionEvents(db, {
		organizationId: orgId,
		since: since.toISOString(),
		limit: MAX_FACTS_PER_CYCLE * 2,
	});

	for (const event of planEvents) {
		if (budget.factsWritten >= MAX_FACTS_PER_CYCLE) {
			budget.budgetHit = true;
			break;
		}

		const payload = (event.payload ?? {}) as Record<string, unknown>;
		const action = payload.action as PlanDecisionAction | undefined;
		if (action !== "home.plan.approved" && action !== "home.plan.rejected") {
			budget.factsSkipped++;
			continue;
		}

		const assignments = Array.isArray(payload.assignments)
			? (payload.assignments as Array<Record<string, unknown>>)
			: [];

		const content = buildPlanDecisionContent(action, payload);
		const tediId = extractPlanTediId(assignments);

		const fact: DecisionFact = {
			content,
			tediId,
			childRunId: null,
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
				`[home-reflection] Failed to write plan-decision fact for event ${event.id}`,
				{ exception: safeExceptionTopology(err) },
			);
			budget.factsSkipped++;
		}
	}

	return planEvents.length;
}
