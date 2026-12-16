/**
 * Kernel Route Evaluation — deterministic grader.
 *
 * `gradeKernelRoute` grades ONE settled kernel run purely from its run row
 * metadata + terminal events. No model, no I/O — entirely unit-testable.
 */

import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import { classifyToolCall } from "@tedix/mcp-client-core/tool-liveness";
import {
	classifyDelegationFailure,
	type DelegationFailureClassification,
} from "../rpc/routers/kernel/delegation-dispatch";
import {
	assessClaimVsEvidence,
	type ChildTurnEvidence,
	type ClaimVsEvidenceVerdict,
} from "./claim-vs-evidence";

// ─── Constants ───────────────────────────────────────────────────────────────

/** Lane label for production live-turn kernel evals. */
export const KERNEL_EVAL_LANE = "production";

/** Task set id for live kernel route evals. */
export const KERNEL_EVAL_TASK_SET_ID = "kernel-route-v1";

/** Task set id for the per-tedi delegation-selection eval lane. */
export const TEDI_SELECTION_TASK_SET_ID = "tedi-selection-v1";

export function parseEvalMetadata(
	value: unknown,
	label: string,
): Record<string, JsonValue> {
	const parsed = JsonValueSchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data === null ||
		typeof parsed.data !== "object" ||
		Array.isArray(parsed.data)
	) {
		throw new Error(`${label} must be a JSON object`);
	}
	return parsed.data;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface KernelRunGradeInput {
	runId: string;
	/** kernelRuntimeRuns.status at terminal time */
	status: string;
	/** kernelRuntimeRuns.metadata (JSON) */
	metadata: Record<string, unknown> | null;
	/** All kernel_runtime_events for this run */
	events: Array<{
		kind: string;
		payload: Record<string, unknown> | null;
		runId: string | null;
	}>;
	/**
	 * Delegated child turn evidence (final assistant message + observed tool
	 * calls from the child's tedi_runtime_events) for delegate_tedi runs. When
	 * present, the grader adds a `claimVsEvidence` gate: a side-effect CLAIM in
	 * the child's final message with zero potentially-mutating tool calls fails
	 * the gate (e.g. "Setting it up now" after one discovery call). Absent (non-delegated run, evidence read
	 * failed, or no final message) → the gate is not added, so existing grades
	 * are unchanged.
	 */
	childEvidence?: ChildTurnEvidence | null;
}

export interface KernelRouteGrade {
	score: number;
	gates: Record<string, boolean>;
	passed: boolean;
	/**
	 * Audit detail for the claimVsEvidence gate (claim excerpt + tool names),
	 * persisted into the eval-row metadata. Present only when the gate ran.
	 */
	claimVsEvidence?: ClaimVsEvidenceVerdict;
	/**
	 * Soft contract signal (delegate_tedi only): whether the child's evidence
	 * met the dispatch-side work-order success criteria. NEVER a gate — a
	 * pre-contract run or an evidence gap must not change any existing grade.
	 * Present only when the work order carried a contract; `criteriaMet` is
	 * null when the evidence cannot settle it either way.
	 */
	contract?: {
		criteriaMet: boolean | null;
		/** Soft Jev assessment of answer coverage, not external result proof. */
		answerCriteriaMet?: boolean | null;
	};
	/**
	 * Typed failure classification (delegate_tedi only), from the run's
	 * canonical failure envelope and/or an overclaim verdict. Present only when
	 * there is a failure signal to classify.
	 */
	delegationFailure?: DelegationFailureClassification;
}

/**
 * Execution-evidence check for a delegated child turn, using the SAME classifier
 * as the kernel proof gate (`@tedix/mcp-client-core/tool-liveness`). True when at
 * least one observed tool call is an EXECUTION call (a real `namespace.tool(...)`
 * via Code Mode, a `tedix_mcp_call_tool`, or a direct bespoke tool) — as opposed
 * to discovery-only (`search_tools` / `list_namespaces` / a `tedix_mcp_code`
 * snippet that only ran `discover.*`).
 */
function childTurnHasExecutionEvidence(evidence: ChildTurnEvidence): boolean {
	return evidence.toolCalls.some((call) => {
		const argsJson =
			typeof call.codeArgument === "string"
				? JSON.stringify({ code: call.codeArgument })
				: "{}";
		return classifyToolCall(call.name, argsJson) === "execution";
	});
}

// ─── Pure Grader ─────────────────────────────────────────────────────────────

/**
 * Deterministic, pure grade of one settled kernel run. No model, no I/O.
 *
 * Gates:
 * - `routeProduced`: metadata.kernelRoute is non-null AND has a routeKind.
 * - `notCorrected`: no `decision.recorded` event with `action=kernel.route_corrected`
 *   referencing THIS run as priorRunId.
 * - `outcomeSucceeded`: the route-specific outcome evidence is positive
 *   (see per-routeKind logic below).
 *
 * `passed` = AND over all gates. `score` = deterministic [0,1] blend.
 *
 * Route-specific outcome logic. Canonical route kinds are the
 * `HOME_ROUTE_KINDS` enum in `apps/api/src/rpc/routers/kernel/route-schema.ts`:
 * answer_in_home, propose_tool_write, delegate_tedi, propose_tedi_plan,
 * suggest_handoff, run_workflow, ask_human.
 * - In-home settling routes (`answer_in_home` | `suggest_handoff` |
 *   `run_workflow` | `ask_human`): the kernel terminates the
 *   turn in Home — `run.completed` present → pass.
 * - `delegate_tedi`: `subagent.completed` → pass; `subagent.failed` or
 *   neither (incomplete) → fail.
 * - `propose_tedi_plan`: a recorded `home.plan.approved` decision → pass.
 * - `propose_tool_write`: `approval.resolved` with `payload.approved === true` →
 *   pass; rejected / no resolution → fail.
 * - null routeKind or run.failed (runtime_dropped) → fail.
 * - any genuinely unknown future routeKind → fail (unscored).
 */
export function gradeKernelRoute(input: KernelRunGradeInput): KernelRouteGrade {
	const metadata = input.metadata ?? {};
	const route = recordOrNull(metadata.kernelRoute);
	const routeKind =
		typeof route?.routeKind === "string" ? route.routeKind : null;

	// Gate 1: routeProduced
	const routeProduced = routeKind !== null;

	// Gate 2: notCorrected — no decision.recorded event with action=kernel.route_corrected
	// that references THIS run as priorRunId
	const correctionEvent = input.events.find(
		(e) =>
			e.kind === "decision.recorded" &&
			e.payload?.action === "kernel.route_corrected" &&
			e.payload?.priorRunId === input.runId,
	);
	const notCorrected = correctionEvent === undefined;

	// Gate 3: outcomeSucceeded — route-specific
	let outcomeSucceeded = false;

	if (input.status === "failed" || !routeProduced) {
		// Hard fail: runtime dropped or no route
		outcomeSucceeded = false;
	} else if (
		routeKind === "answer_in_home" ||
		routeKind === "suggest_handoff" ||
		routeKind === "run_workflow" ||
		routeKind === "ask_human"
	) {
		// Kernel settled the turn in Home (answered, suggested a handoff,
		// dispatched a workflow, or prompted the human): run.completed = success.
		outcomeSucceeded = input.events.some((e) => e.kind === "run.completed");
	} else if (routeKind === "delegate_tedi") {
		// Delegation succeeds when the child run completed; an explicit failure
		// or no terminal yet (incomplete) fails.
		outcomeSucceeded = input.events.some(
			(e) => e.kind === "subagent.completed",
		);
	} else if (routeKind === "propose_tedi_plan") {
		outcomeSucceeded = input.events.some(
			(e) =>
				e.kind === "decision.recorded" &&
				e.payload?.action === "home.plan.approved",
		);
	} else if (routeKind === "propose_tool_write") {
		// Write proposal: approval.resolved with approved=true
		const approvalEvent = input.events.find(
			(e) => e.kind === "approval.resolved",
		);
		if (approvalEvent) {
			const approved = approvalEvent.payload?.approved;
			outcomeSucceeded = approved === true;
		} else {
			// No approval yet (still parked) or failed without one
			outcomeSucceeded = false;
		}
	} else {
		// Unknown / future route kind — treated as unscored failure
		outcomeSucceeded = false;
	}

	const gates: Record<string, boolean> = {
		routeProduced,
		notCorrected,
		outcomeSucceeded,
	};

	// Gate 4 (delegate_tedi only, when child evidence is available):
	// claimVsEvidence — the child's final message must not claim a side effect
	// its tool calls could not have performed. Only added when evidence exists,
	// so non-delegated runs and evidence-read failures grade exactly as before.
	let claimVerdict: ClaimVsEvidenceVerdict | undefined;
	if (
		routeKind === "delegate_tedi" &&
		input.childEvidence &&
		typeof input.childEvidence.finalAssistantMessage === "string" &&
		input.childEvidence.finalAssistantMessage.trim().length > 0
	) {
		claimVerdict = assessClaimVsEvidence(input.childEvidence);
		gates.claimVsEvidence = !claimVerdict.overclaim;

		// Gate 5: executionEvidence — a run that CALLED tools but produced NO
		// execution evidence (only discovery), yet returned a substantive answer,
		// is a READ-FABRICATION: the web-scrape class (discovered tavily/firecrawl,
		// never called them, then presented invented content). claimVsEvidence only
		// catches SIDE-EFFECT overclaims ("I created…"); a fabricated READ carries no
		// such verb and would otherwise grade as success. Mirrors the kernel proof
		// gate's discovery-stall so a fabrication the kernel BLOCKED also grades
		// FAILED — dragging the tedi's selection prior down (the flywheel punishment
		// that teaches it to execute, not hallucinate). Only when tools were actually
		// called: answer-only runs (zero tool calls) and executed runs are untouched.
		if (input.childEvidence.toolCalls.length > 0) {
			gates.executionEvidence = childTurnHasExecutionEvidence(
				input.childEvidence,
			);
		}
	}

	const passed = Object.values(gates).every(Boolean);

	// Deterministic [0,1] blend: each gate contributes equally
	const score =
		Object.values(gates).filter(Boolean).length / Object.keys(gates).length;

	// Contract soft signal (delegate_tedi only): when the dispatch-side work
	// order carried a contract (metadata.homeDelegation.workOrder.contract, set
	// by buildDelegationWorkOrder), report whether the child evidence met its
	// success criteria. Metadata only — never folded into gates/score, so
	// pre-contract runs grade byte-identically.
	let contract: { criteriaMet: boolean | null } | undefined;
	if (routeKind === "delegate_tedi") {
		const criteria = recoverContractSuccessCriteria(metadata);
		if (criteria.length > 0) {
			contract = {
				criteriaMet: assessContractCriteriaMet({
					outcomeSucceeded,
					childEvidence: input.childEvidence ?? null,
					overclaim: claimVerdict?.overclaim === true,
				}),
			};
		}
	}

	// Typed failure taxonomy (delegate_tedi only): classify the canonical
	// delegation failure envelope — and/or the overclaim verdict, which is a quality
	// failure even on a "completed" run — so eval rows carry a category +
	// retryability instead of a bare string.
	let delegationFailure: DelegationFailureClassification | undefined;
	if (routeKind === "delegate_tedi") {
		const failureEnvelope = recordOrNull(metadata.delegationFailure);
		const errorText =
			typeof failureEnvelope?.error === "string"
				? failureEnvelope.error.trim()
				: "";
		const overclaim = claimVerdict?.overclaim === true;
		if (errorText.length > 0 || overclaim) {
			delegationFailure = classifyDelegationFailure(
				errorText,
				overclaim ? { overclaim: true } : undefined,
			);
		}
	}

	return {
		score,
		gates,
		passed,
		...(claimVerdict ? { claimVsEvidence: claimVerdict } : {}),
		...(contract ? { contract } : {}),
		...(delegationFailure ? { delegationFailure } : {}),
	};
}

/**
 * Recover the work-order contract's success criteria from run metadata. The
 * contract rides as an extra JSON key on `homeDelegation.workOrder` (no
 * api-contract schema field), so read it defensively: anything malformed →
 * empty list → the contract signal is simply not reported.
 */
export function recoverContractSuccessCriteria(
	metadata: Record<string, unknown>,
): string[] {
	const homeDelegation = recordOrNull(metadata.homeDelegation);
	const workOrder = recordOrNull(homeDelegation?.workOrder);
	const contract = recordOrNull(workOrder?.contract);
	const criteria = contract?.successCriteria;
	if (!Array.isArray(criteria)) return [];
	return criteria.filter(
		(item): item is string =>
			typeof item === "string" && item.trim().length > 0,
	);
}

/**
 * Every derived criteria set demands the result cite the tool calls that
 * produced it (read: the facts; write: the mutation), so the deterministic
 * check is evidence-shaped, not text-shaped:
 * - no evidence / no final message → null (indeterminable, fail-soft);
 * - route outcome failed, overclaimed, or zero observed tool calls → false;
 * - otherwise → true.
 */
function assessContractCriteriaMet(input: {
	outcomeSucceeded: boolean;
	childEvidence: ChildTurnEvidence | null;
	overclaim: boolean;
}): boolean | null {
	const evidence = input.childEvidence;
	const finalMessage =
		typeof evidence?.finalAssistantMessage === "string"
			? evidence.finalAssistantMessage.trim()
			: "";
	if (!evidence || finalMessage.length === 0) return null;
	if (!input.outcomeSucceeded) return false;
	if (input.overclaim) return false;
	if (evidence.toolCalls.length === 0) return false;
	return true;
}

export function recordOrNull(val: unknown): Record<string, unknown> | null {
	if (val && typeof val === "object" && !Array.isArray(val)) {
		return val as Record<string, unknown>;
	}
	return null;
}

/**
 * Resolve the delegated target tedi id for a delegate_tedi run from the run
 * metadata, in precedence order: the top-level `delegatedTediId` stamp (set on
 * auto-dispatch turns), then the constructed work order's `targetTediId`
 * (nested under `homeDelegation`), then the route's own `targetTediId`. Returns
 * null when none resolve (e.g. a plan-only delegation with no single target) —
 * such runs are skipped by the tedi-selection write.
 */
export function resolveDelegatedTediId(
	metadata: Record<string, unknown> | null | undefined,
): string | null {
	if (!metadata) return null;
	const top = metadata.delegatedTediId;
	if (typeof top === "string" && top.trim()) return top.trim();

	const homeDelegation = recordOrNull(metadata.homeDelegation);
	const workOrder = recordOrNull(homeDelegation?.workOrder);
	const woTarget = workOrder?.targetTediId;
	if (typeof woTarget === "string" && woTarget.trim()) return woTarget.trim();

	const route = recordOrNull(metadata.kernelRoute);
	const routeTarget = route?.targetTediId;
	if (typeof routeTarget === "string" && routeTarget.trim()) {
		return routeTarget.trim();
	}
	return null;
}

export function routerVersionFromMetadata(
	metadata: Record<string, unknown> | null | undefined,
): string | null {
	if (!metadata) return null;
	const top = metadata.routerVersion;
	if (typeof top === "string" && top) return top;
	const route = recordOrNull(metadata.kernelRoute);
	const nested = route?.routerVersion;
	return typeof nested === "string" && nested ? nested : null;
}
