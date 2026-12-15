import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runtime";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function safeText(value: unknown): string | null {
	return typeof value === "string" && value.trim()
		? sanitizeUntrustedText(value.trim())
		: null;
}

/**
 * A running delegation can be missing from the trace until its first durable
 * event lands; the run row itself still names the branch, so the drawer can
 * show its live activity instead of "not found".
 */
export function runBranch(
	run: HomeRun,
	branchId: string,
): { childRunId: string; delegatedTediId: string } | undefined {
	return run.childRunId === branchId && run.delegatedTediId
		? { childRunId: branchId, delegatedTediId: run.delegatedTediId }
		: undefined;
}
