export type DelegationFailureCategory =
	| "capability"
	| "policy"
	| "quality"
	| "runtime"
	| "transport";

export interface DelegationFailureClassification {
	category: DelegationFailureCategory;
	retryable: boolean;
}

/**
 * First match wins: a transport timeout may mention the runtime, a cold boot
 * may mention workstation capability, and a scope denial may mention a tool.
 */
const DELEGATION_FAILURE_RULES: Array<
	DelegationFailureClassification & { pattern: RegExp }
> = [
	{
		category: "transport",
		retryable: true,
		pattern:
			/timed?\s?out|timeout|dispatch_timeout|fetch failed|network|econn|socket|unreachable|\b50[234]\b/i,
	},
	{
		category: "runtime",
		retryable: true,
		pattern:
			/runtime_unavailable|runtime_dropped|runtime error|\bboot\b|\bcold\b|not running|crash|empty_assistant_message|internal error|\b500\b/i,
	},
	{
		category: "policy",
		retryable: false,
		pattern:
			/denied|approval|unauthoriz|not authorized|forbidden|\b403\b|permission|policy|scope/i,
	},
	{
		category: "capability",
		retryable: false,
		pattern:
			/capabilit|unsupported|no such tool|unknown tool|missing tool|not embodied|lacks/i,
	},
	{
		category: "quality",
		retryable: true,
		pattern: /overclaim|fabricat|criteria|partial result|unverified/i,
	},
];

/**
 * An overclaim outranks the recorded error. Unknown errors default to
 * runtime/retryable so capability and quality verdicts used in selection
 * always come from a matched signal.
 */
export function classifyDelegationFailure(
	errorText: string,
	evidence?: { overclaim?: boolean },
): DelegationFailureClassification {
	if (evidence?.overclaim === true) {
		return { category: "quality", retryable: true };
	}
	const text = (errorText ?? "").trim();
	for (const rule of DELEGATION_FAILURE_RULES) {
		if (rule.pattern.test(text)) {
			return { category: rule.category, retryable: rule.retryable };
		}
	}
	return { category: "runtime", retryable: true };
}
