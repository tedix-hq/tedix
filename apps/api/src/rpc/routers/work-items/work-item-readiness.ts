import { ScoredRoutingChoiceSchema } from "@tedix/api-contract/schemas/routing-mode";
import { hasLaneResultHold } from "@tedix/db/queries/work-items/readiness-details";
import {
	readWorkItemReadiness,
	type WorkItemReadinessResult,
	type WorkItemReadinessGateName,
} from "@tedix/db/queries/work-items/readiness";
import type { WorkAdmissionRejectionCode } from "@tedix/db/queries/work-items/admissions";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { assertTediAccess } from "../work-items-tedi-access";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { factoryOs } from "./work-authorization";
import { rethrowAttemptWriteError } from "./work-item-errors";
import { previewWorkAttempt } from "./attempt-admission";
import { requireOrgId } from "../../org-scope";
import { pinnedRouteCreditHold } from "../../../services/pinned-route-credit-hold";

export const getReadinessProcedure = factoryOs.getReadiness.handler(
	async ({ input, context }) =>
		readCallerReadiness(context, {
			orgId: requireOrgId(context),
			id: input.id,
		}),
);

/** Whether the calling person, tedi or external agent could start this Work. */
export async function readCallerReadiness(
	context: BaseContext,
	{ orgId, id }: { orgId: string; id: string },
): Promise<WorkItemReadinessResult> {
	const now = new Date().toISOString();
	const workItemId = await resolveWorkItemId(context, id);
	const snapshot = await readWorkItemReadiness(context.db, {
		orgId,
		workItemId,
		derivedAt: now,
	});
	if (!snapshot) {
		// Keep the existing missing-item and cross-organization access errors.
		await assertWorkItemAccess(context, workItemId);
		throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
	}
	const { workItem, readiness } = snapshot;
	const external = await verifiedExternalAgent(context, workItem.orgId);
	// Landed Work waits for its independent Check, not for another run, and
	// a held result keeps it off runner lists even where admission would pass.
	if (
		(!external && !context.tediId) ||
		readiness.state === "landed_verifying" ||
		hasLaneResultHold(readiness)
	)
		return creditReadiness(context, workItem, readiness);
	if (!external)
		await assertTediAccess(context, context.tediId!, workItem.orgId);
	// Admission would only say the delivery cannot run again. Show the
	// executor what that hand-in actually waits for.
	if (workItem.handedInAt && !readiness.ready) return readiness;
	try {
		const preview = external
			? await previewWorkAttempt(context.db, {
					workItem,
					executor: external.executor,
					externalSessionKey: external.externalSessionKey,
					now,
				})
			: await previewWorkAttempt(context.db, {
					workItem,
					executor: { type: "tedi", id: context.tediId! },
					now,
				});
		return await creditReadiness(
			context,
			workItem,
			executorReadiness(readiness, preview.rejection),
		);
	} catch (error) {
		rethrowAttemptWriteError(error);
	}
}

/** Hold otherwise ready Work whose pinned model's credit pool has no room. */
async function creditReadiness(
	context: Parameters<typeof pinnedRouteCreditHold>[0],
	workItem: Parameters<typeof pinnedRouteCreditHold>[1],
	readiness: WorkItemReadinessResult,
): Promise<WorkItemReadinessResult> {
	const detail = readiness.ready
		? await pinnedRouteCreditHold(context, workItem)
		: null;
	if (!detail) return readiness;
	return {
		...readiness,
		state: "budget_blocked",
		ready: false,
		reasons: [{ code: "budget_blocked", detail }],
		gates: readiness.gates.map((gate) =>
			gate.gate === "budget" ? { ...gate, evaluation: "failed", detail } : gate,
		),
	};
}

function executorReadiness(
	readiness: WorkItemReadinessResult,
	rejection: Awaited<ReturnType<typeof previewWorkAttempt>>["rejection"],
): WorkItemReadinessResult {
	// Admission does not look at the start date, so a passed preview keeps it.
	const waitsForStart = readiness.gates.find(
		(gate) => gate.gate === "not_before" && gate.evaluation === "failed",
	);
	if (!rejection)
		return {
			...readiness,
			state: waitsForStart ? "not_before" : "ready",
			ready: !waitsForStart,
			reasons: waitsForStart
				? [{ code: "not_before", detail: waitsForStart.detail }]
				: [],
			gates: readiness.gates.map((gate) =>
				gate.gate === "not_before"
					? gate
					: {
							...gate,
							evaluation: "passed",
							detail:
								gate.evaluation === "passed"
									? gate.detail
									: "Verified executor admission preview passed",
						},
			),
		};
	const gateByCode: Record<
		WorkAdmissionRejectionCode,
		WorkItemReadinessGateName
	> = {
		not_accepted: "disposition",
		stale_specification: "disposition",
		purpose_blocked: "purpose",
		dependencies_blocked: "dependencies",
		capability_blocked: "capabilities",
		approval_blocked: "approvals",
		resource_blocked: "resources",
		task_contract_blocked: "task_contract",
		budget_blocked: "budget",
		already_running: "attempt",
		evaluation_required: "resources",
	};
	const state =
		readiness.state === "terminal"
			? "terminal"
			: rejection.code === "stale_specification"
				? "evaluation_required"
				: rejection.code;
	return {
		...readiness,
		state,
		ready: false,
		reasons: [{ code: state, detail: rejection.reason }],
		gates: readiness.gates.map((gate) => {
			if (gate.gate === gateByCode[rejection.code])
				return {
					...gate,
					evaluation: state === "evaluation_required" ? "unknown" : "failed",
					detail: rejection.reason,
				};
			if (
				["capabilities", "approvals", "risk", "budget", "resources"].includes(
					gate.gate,
				)
			)
				return {
					...gate,
					evaluation: "unknown",
					detail:
						"Not established by the unsuccessful executor admission preview",
				};
			return gate;
		}),
	};
}

export function runnerCostForecast(
	metadata: Record<string, unknown> | undefined,
) {
	const routing = metadata?.routing;
	if (!routing || typeof routing !== "object" || !("clef" in routing)) return;
	const clef = routing.clef;
	if (!clef || typeof clef !== "object" || !("scoring" in clef)) return;
	const scoring = clef.scoring;
	if (
		!scoring ||
		typeof scoring !== "object" ||
		!("choices" in scoring) ||
		!Array.isArray(scoring.choices) ||
		!("executor" in routing)
	)
		return;
	const model = "model" in routing ? routing.model : null;
	const effort = "effort" in routing ? routing.effort : null;
	for (const entry of scoring.choices.slice(0, 64)) {
		const choice = ScoredRoutingChoiceSchema.safeParse(entry);
		if (!choice.success) continue;
		const scored = choice.data;
		if (
			scored.tool !== routing.executor ||
			(scored.model !== model &&
				!(
					typeof model === "string" && scored.model === model.split("/").at(-1)
				) &&
				!(scored.model?.split("/").at(-1) === model)) ||
			scored.effort !== effort
		)
			continue;
		if (
			scored.expectedCostUsd === null ||
			scored.expectedCostUsd > Number.MAX_SAFE_INTEGER / 100_000_000
		)
			return;
		return {
			expectedCostUsd: scored.expectedCostUsd,
			expectedCostSource:
				scored.costSource ??
				(scored.source === "similar"
					? "similar"
					: scored.source === "kind"
						? "measured"
						: "none"),
		};
	}
}
