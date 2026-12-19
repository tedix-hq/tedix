import * as z from "zod";
import type { HarnessEvalSummary } from "./harness-eval";

/**
 * Promotion lifecycle for a harness version / candidate
 * (proposed, evaluated, canary,
 * promoted, rejected, rolled_back). `active` is the pointer a runtime body
 * actually loads.
 */
export const HarnessPromotionStatusSchema = z.enum([
	"proposed",
	"evaluated",
	"canary",
	"active",
	"promoted",
	"rejected",
	"rolled_back",
]);
export type HarnessPromotionStatus = z.infer<
	typeof HarnessPromotionStatusSchema
>;

export const EvalGateDecisionSchema = z.object({
	/** True iff every required lane's latest eval passed (and at least one exists). */
	eligible: z.boolean(),
	/** Human-readable reasons a version is NOT eligible (empty when eligible). */
	reasons: z.array(z.string()),
});
export type EvalGateDecision = z.infer<typeof EvalGateDecisionSchema>;

export interface EvalGateOptions {
	/**
	 * Lanes that MUST have a passing latest eval before the version is eligible.
	 * When omitted, every lane present in the summary is required (a version is
	 * eligible iff every lane it was evaluated in currently passes).
	 */
	requiredLanes?: readonly string[];
}

/**
 * Behavioral promotion gate: maps a harness version's eval summary → whether it
 * is eligible to advance its `promotionStatus` toward `certified`.
 *
 * This is the BEHAVIORAL counterpart to `body-certification.ts`'s
 * `assertCertifiable`, which gates on declared CAPABILITY manifests
 * (session.*, events.*, isolation.* — "can this body do the thing"). Capability
 * gates prove a body *can* operate the harness; this eval gate proves the
 * harness version *actually behaves* — its latest evals pass on every required
 * lane. A harness version should only advance toward `certified` when BOTH
 * hold: the body it runs on is certifiable (capability) AND its eval ledger is
 * green (behavioral). The promotion path is expected to call this AND
 * `assertCertifiable` on the underlying body.
 *
 * Pure — no I/O. The eval RUNNER (what executes evals and writes the rows this
 * summarizes) is out of scope; this only reads the recorded ledger.
 */
export function evalGateForCertification(
	summary: HarnessEvalSummary,
	options: EvalGateOptions = {},
): EvalGateDecision {
	const reasons: string[] = [];

	if (summary.total === 0) {
		return {
			eligible: false,
			reasons: ["no eval results recorded for this harness version"],
		};
	}

	const required =
		options.requiredLanes && options.requiredLanes.length > 0
			? options.requiredLanes
			: summary.lanes;

	if (required.length === 0) {
		// total > 0 but no lanes resolved should be impossible, but guard anyway.
		reasons.push("no eval lanes present to gate on");
	}

	for (const lane of required) {
		const pass = summary.latestPassByLane[lane];
		if (pass === undefined) {
			reasons.push(`required lane "${lane}" has no eval result`);
		} else if (!pass) {
			reasons.push(`latest eval on lane "${lane}" did not pass`);
		}
	}

	return { eligible: reasons.length === 0, reasons };
}

/**
 * The lane each promotion stage gates on, and the status it advances to. A
 * version climbs: proposed --(validation passes)--> evaluated --(locked-test
 * passes)--> canary --(canary passes)--> promoted. A failing required lane sends
 * it to `rejected`. `active` (the live pointer), `promoted`, `rejected`, and
 * `rolled_back` are terminal for the automatic ladder — `active`/`rolled_back`
 * are managed by the runtime/operator, not the eval gate. Mirrors
 * `docs/engineering/cognition/runtime.md` (Evals and Promotion).
 */
export const PROMOTION_STAGE_LANE: Readonly<
	Partial<Record<HarnessPromotionStatus, string>>
> = { proposed: "validation", evaluated: "locked-test", canary: "canary" };
const PROMOTION_STAGE_NEXT: Readonly<
	Partial<Record<HarnessPromotionStatus, HarnessPromotionStatus>>
> = { proposed: "evaluated", evaluated: "canary", canary: "promoted" };

export const PromotionDecisionSchema = z.object({
	/** The status the version should move to (= current when it cannot advance). */
	nextStatus: HarnessPromotionStatusSchema,
	/** True when nextStatus differs from the current status. */
	advanced: z.boolean(),
	/** Human-readable why. */
	reasons: z.array(z.string()),
});
export type PromotionDecision = z.infer<typeof PromotionDecisionSchema>;

/**
 * Decide the next promotion status for a harness version from its eval summary.
 * PURE — no I/O. The caller persists `nextStatus` only when `advanced` (or when
 * it transitions to `rejected`). Does NOT auto-promote to `active`: clearing the
 * `canary` gate yields `promoted`; making a `promoted` version the live `active`
 * pointer is a separate runtime/operator step (single-active invariant).
 */
export function decidePromotion(
	current: HarnessPromotionStatus,
	summary: HarnessEvalSummary,
): PromotionDecision {
	const stay = (reason: string): PromotionDecision => ({
		nextStatus: current,
		advanced: false,
		reasons: [reason],
	});

	const requiredLane = PROMOTION_STAGE_LANE[current];
	if (!requiredLane)
		return stay(`status "${current}" is terminal for the eval ladder`);
	if (summary.total === 0)
		return stay("no eval results recorded for this version");

	const lanePass = summary.latestPassByLane[requiredLane];
	if (lanePass === undefined)
		return stay(
			`awaiting a "${requiredLane}" eval before leaving "${current}"`,
		);
	if (lanePass === false)
		return {
			nextStatus: "rejected",
			advanced: true,
			reasons: [`"${requiredLane}" lane failed — version rejected`],
		};

	const next = PROMOTION_STAGE_NEXT[current]!;
	return {
		nextStatus: next,
		advanced: true,
		reasons: [
			`"${requiredLane}" lane passed — advancing "${current}" → "${next}"`,
		],
	};
}
