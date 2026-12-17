import type {
	SkillRun,
	SkillRunSummary,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import type { SkillWorkflowToolCall } from "@tedix/api-contract/schemas/skill-move-schemas";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { relativeTime } from "@/lib/time";

export const TERMINAL = new Set(["completed", "failed", "canceled"]);

/**
 * The newest finished run of the live revision. The server grounds a draft
 * in exactly this run; without one it refuses with "Baseline advanced".
 */
export function findBaselineRun(
	runs: readonly SkillRunSummary[],
	revision: number,
): SkillRunSummary | null {
	const finished = runs
		.filter((run) => TERMINAL.has(run.status) && run.skillRevision === revision)
		.sort((a, b) =>
			(b.completedAt ?? b.startedAt ?? "").localeCompare(
				a.completedAt ?? a.startedAt ?? "",
			),
		);
	return finished[0] ?? null;
}

export function isBaselineConflict(error: unknown): boolean {
	return (
		orpcErrorCode(error) === "CONFLICT" ||
		/baseline advanced|execute the current revision/i.test(
			errorMessage(error, ""),
		)
	);
}

export type CertificationVerdict = {
	state: "running" | "passed" | "blocked" | "failed" | "none";
	title: string;
	detail: string;
};

function callLabel(call: SkillWorkflowToolCall): string {
	const name =
		call.namespace && call.method
			? `${call.namespace}.${call.method}`
			: call.name;
	return call.attempt && call.attempt > 1
		? `${name} (try ${call.attempt})`
		: name;
}

function callError(call: SkillWorkflowToolCall): string {
	const error = call.error;
	if (typeof error === "string") return error;
	if (error && typeof error === "object") {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string") return message;
	}
	return "";
}

/**
 * Plain-English reading of a test run, following the same rule the server
 * applies at activation: the run must complete, report certification passed,
 * and have no failed call at all.
 */
export function describeCertification(
	run: SkillRun | null | undefined,
	artifacts: readonly { path: string; outcome: string }[] = [],
	toolCalls: readonly SkillWorkflowToolCall[] = [],
): CertificationVerdict {
	if (!run)
		return {
			state: "none",
			title: "Not tested yet",
			detail: "Test the draft before adopting it.",
		};
	if (!TERMINAL.has(run.status))
		return {
			state: "running",
			title: "Testing…",
			detail: run.startedAt
				? `Started ${relativeTime(run.startedAt)}. This page refreshes on its own.`
				: "Waiting for the run to start.",
		};
	if (run.status !== "completed")
		return {
			state: "failed",
			title: run.status === "failed" ? "Test failed" : "Test was canceled",
			detail: run.error
				? `The run stopped with: ${run.error}`
				: "The run did not finish. Fix the draft and test again.",
		};
	const failedCalls = toolCalls.filter((call) => call.outcome === "failure");
	const failedArtifacts = artifacts.filter(
		(artifact) =>
			artifact.outcome === "failure" &&
			/(?:^|\/)calls\/(?:run|compensate)\/\d+\.json$/.test(artifact.path),
	);
	if (failedCalls.length > 0 || failedArtifacts.length > 0) {
		const named = failedCalls.map(
			(call) =>
				`${callLabel(call)}${callError(call) ? `: ${callError(call)}` : ""}`,
		);
		const count = Math.max(failedCalls.length, failedArtifacts.length);
		return {
			state: "blocked",
			title: `Test finished, but ${count === 1 ? "one call" : `${count} calls`} failed`,
			detail: `${
				named.length > 0
					? `Failed: ${named.join("; ")}. `
					: `Failed call receipts: ${failedArtifacts.map((artifact) => artifact.path).join(", ")}. `
			}Tedix only adopts a draft whose test had no failed call, even when the workflow reported itself as passed. Fix the draft and test again.`,
		};
	}
	const result =
		run.result && typeof run.result === "object" && !Array.isArray(run.result)
			? (run.result as Record<string, unknown>)
			: null;
	const certification =
		result?.certification &&
		typeof result.certification === "object" &&
		!Array.isArray(result.certification)
			? (result.certification as Record<string, unknown>)
			: null;
	const passed =
		certification?.status === "passed" ||
		certification?.passed === true ||
		certification?.overallStatus === "passed";
	if (passed)
		return {
			state: "passed",
			title: "Test passed",
			detail: `${toolCalls.length === 0 ? "No call" : `${toolCalls.length} call${toolCalls.length === 1 ? "" : "s"}, none`} failed and the workflow reported that the test passed. You can adopt this draft.`,
		};
	return {
		state: "blocked",
		title: certification
			? "Test finished without passing"
			: "Test finished without a test result",
		detail: certification
			? "The workflow reported the test as not passed. Read the run, fix the draft and test again."
			: "The workflow did not return a passing test result. Update the draft to report whether its checks passed, then test again.",
	};
}
