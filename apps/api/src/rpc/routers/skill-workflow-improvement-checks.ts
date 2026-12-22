import {
	type SkillValidationResult,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import type { SkillEntry, SkillRun } from "@tedix/db/schema/cognitive";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { sha256Digest } from "./cognitive-shared";
import { extractMcpToolMetadata } from "./cognitive-skill-normalization";

export const WORKFLOW_IMPROVEMENT_TAG = "workflow-improvement";
export const BASELINE_RUN_TAG_PREFIX = "baseline-run:";
export const BASELINE_WORKFLOW_TAG_PREFIX = "baseline-workflow:";
export const CANDIDATE_WORKFLOW_TAG_PREFIX = "candidate-workflow:";

function taggedValue(
	tags: string[] | null | undefined,
	prefix: string,
): string | null {
	return (
		tags?.find((tag) => tag.startsWith(prefix))?.slice(prefix.length) ?? null
	);
}

export function assertWorkflowImprovementProposal(entry: SkillEntry): void {
	if (!entry.tags?.includes(WORKFLOW_IMPROVEMENT_TAG) || !entry.sourceSkillId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Skill is not a workflow improvement proposal",
		);
	}
}

export function isWorkflowImprovementBaselineTerminal(
	status: SkillRun["status"],
): boolean {
	return status === "completed" || status === "failed" || status === "canceled";
}

type WorkflowCertificationArtifact = {
	path: string;
	outcome: "pending" | "success" | "failure";
};

/**
 * A failed tool call that was never made good. Mirrors the eval gate in
 * `@tedix/db/queries/skill-lifecycle`: a failure does not count once a later
 * attempt of the same step succeeded.
 */
function isFailedWorkflowToolCall(
	artifact: WorkflowCertificationArtifact,
	artifacts: WorkflowCertificationArtifact[],
): boolean {
	if (artifact.outcome !== "failure") return false;
	const call =
		/^(?:(.*\/attempts\/)(\d+)\/|(?:.*\/)?)calls\/(?:run|compensate)\/\d+\.json$/.exec(
			artifact.path,
		);
	if (!call) return false;
	const [, step, attempt] = call;
	if (step === undefined) return true;
	return !artifacts.some((other) => {
		if (other.outcome !== "success" || !other.path.startsWith(step))
			return false;
		const later = /^(\d+)\.json$/.exec(other.path.slice(step.length));
		return later !== null && Number(later[1]) > Number(attempt);
	});
}

export function workflowCertificationPassed(
	result: unknown,
	artifacts: WorkflowCertificationArtifact[] = [],
): boolean {
	if (!result || typeof result !== "object" || Array.isArray(result))
		return false;
	if (
		artifacts.some((artifact) => isFailedWorkflowToolCall(artifact, artifacts))
	)
		return false;
	const certification = (result as Record<string, unknown>).certification;
	if (
		!certification ||
		typeof certification !== "object" ||
		Array.isArray(certification)
	) {
		return false;
	}
	const record = certification as Record<string, unknown>;
	return (
		record.status === "passed" ||
		record.passed === true ||
		record.overallStatus === "passed"
	);
}

export async function validateWorkflowImprovementEntry(
	context: BaseContext,
	entry: SkillEntry,
): Promise<SkillValidationResult> {
	return validateSkillInput(
		context.db,
		{
			title: entry.title,
			description: entry.description ?? undefined,
			summary: entry.summary ?? undefined,
			content: entry.content,
			files: entry.files ?? null,
			toolSlugs: extractMcpToolMetadata(entry.content),
			metadataToolSlugs: extractMcpToolMetadata(entry.content),
		},
		entry.appId ?? null,
	);
}

export async function workflowImprovementGovernance(
	proposal: SkillEntry,
	state: "pending_activation" | "activated",
	certificationRunId: string | null = null,
) {
	assertWorkflowImprovementProposal(proposal);
	const candidateSource = proposal.files?.["scripts/workflow.ts"];
	const baselineRunId = taggedValue(proposal.tags, BASELINE_RUN_TAG_PREFIX);
	const baselineHash = taggedValue(proposal.tags, BASELINE_WORKFLOW_TAG_PREFIX);
	if (!candidateSource || !baselineRunId || !baselineHash) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Workflow improvement proposal is missing immutable baseline provenance",
		);
	}
	return {
		state,
		baselineRunId,
		baselineSkillId: proposal.sourceSkillId!,
		baselineRevision: proposal.sourceRevision ?? 0,
		baselineWorkflowSha256: baselineHash,
		candidateWorkflowSha256: await sha256Digest(candidateSource),
		certificationRunId,
		certificationPassed: certificationRunId !== null,
	};
}
