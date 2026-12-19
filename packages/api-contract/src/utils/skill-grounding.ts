import { isRecord } from "./is-record";

/**
 * Grounding policy — the skill's declared standard of proof.
 *
 * ```yaml
 * capabilities:
 *   grounding:
 *     required: true        # workflow must call env.EVIDENCE.score() before finishing
 *     minCausalScore: 1.0   # every causal claim must be backed by attributable evidence
 * ```
 *
 * The runtime enforces this HOST-side: `env.EVIDENCE` labels each source and
 * computes the score in the trusted bridge, and the dispatcher records a run
 * warning when a `required: true` skill never produced a grounding receipt.
 * Tenant code can neither author a verdict nor suppress the check.
 *
 * `required: false` (the default) preserves every skill written before the
 * primitive existed.
 */
export interface GroundingPolicy {
	/** The workflow must call `env.EVIDENCE.score()` before it finishes. */
	required: boolean;
	/** Minimum grounded-causal-claim ratio, 0..1. Defaults to the strictest. */
	minCausalScore: number;
	/**
	 * What a policy violation does to the run. `"warn"` (default) seals a
	 * durable verdict at `evidence/policy.json` and moves on; `"fail"` marks
	 * the RUN failed after the verdict is sealed — which also fires the
	 * `skill.failed` alerting path. Note the honest scope: enforcement runs in
	 * the dispatcher AFTER the workflow returned, so it cannot retract side
	 * effects the workflow already performed; withholding a publish on a bad
	 * grounding score remains the workflow's job (see grounding.md). The
	 * default is "warn" so pre-existing skills are untouched; opting into
	 * "fail" is the ratchet.
	 */
	enforce: GroundingEnforcement;
}

export type GroundingEnforcement = "warn" | "fail";

interface GroundingIssue {
	code: "SKILL_GROUNDING_INVALID";
	message: string;
	path: string;
}

export const DEFAULT_GROUNDING_POLICY: GroundingPolicy = {
	required: false,
	minCausalScore: 1,
	// An older stored policy with an unreadable enforcement setting should
	// warn rather than fail the run. Authoring still rejects invalid values.
	enforce: "warn",
};

/**
 * Validate grounding at authoring time (`record_skill` / `improve_skill`).
 * Readers of persisted manifests can use the policy even when validation
 * reports issues. An invalid `minCausalScore` keeps the strictest default.
 */
export function validateGroundingPolicy(raw: unknown): {
	policy: GroundingPolicy;
	issues: GroundingIssue[];
} {
	const policy: GroundingPolicy = { ...DEFAULT_GROUNDING_POLICY };
	const issues: GroundingIssue[] = [];
	if (raw === undefined || raw === null) return { policy, issues };

	if (!isRecord(raw)) {
		issues.push({
			code: "SKILL_GROUNDING_INVALID",
			message:
				"capabilities.grounding must be a mapping, e.g. `grounding:\\n  required: true\\n  minCausalScore: 1.0`",
			path: "capabilities.grounding",
		});
		return { policy, issues };
	}

	for (const key of Object.keys(raw)) {
		if (key !== "required" && key !== "minCausalScore" && key !== "enforce") {
			issues.push({
				code: "SKILL_GROUNDING_INVALID",
				message: `capabilities.grounding.${key} is not a known grounding option (expected "required", "minCausalScore", "enforce")`,
				path: `capabilities.grounding.${key}`,
			});
		}
	}

	if (raw.enforce !== undefined) {
		if (raw.enforce === "warn" || raw.enforce === "fail") {
			policy.enforce = raw.enforce;
		} else {
			issues.push({
				code: "SKILL_GROUNDING_INVALID",
				message: `capabilities.grounding.enforce must be "warn" or "fail" (got ${JSON.stringify(raw.enforce)})`,
				path: "capabilities.grounding.enforce",
			});
		}
	}

	if (raw.required !== undefined) {
		if (typeof raw.required !== "boolean") {
			issues.push({
				code: "SKILL_GROUNDING_INVALID",
				message: `capabilities.grounding.required must be a boolean (got ${JSON.stringify(raw.required)})`,
				path: "capabilities.grounding.required",
			});
		} else {
			policy.required = raw.required;
		}
	}

	if (raw.minCausalScore !== undefined) {
		const value = raw.minCausalScore;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			issues.push({
				code: "SKILL_GROUNDING_INVALID",
				message: `capabilities.grounding.minCausalScore must be a number between 0 and 1 (got ${JSON.stringify(value)})`,
				path: "capabilities.grounding.minCausalScore",
			});
		} else if (value < 0 || value > 1) {
			issues.push({
				code: "SKILL_GROUNDING_INVALID",
				message: `capabilities.grounding.minCausalScore must be between 0 and 1 (got ${value})`,
				path: "capabilities.grounding.minCausalScore",
			});
		} else {
			policy.minCausalScore = value;
		}
	}

	return { policy, issues };
}
