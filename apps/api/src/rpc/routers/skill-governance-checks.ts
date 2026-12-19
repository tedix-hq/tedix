/** Shared governance checks for skill proposals and lifecycle changes. */

import { updateSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import {
	type SkillValidationResult,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import { getPolicyPackById } from "@tedix/db/queries/control-plane/definitions";
import { SkillLifecycleTransitionError } from "@tedix/db/queries/skill-lifecycle";
import { SkillPaceLayerOverrideError } from "@tedix/db/queries/skill-pace-layer";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type {
	SkillEntry,
	SkillPaceLayer,
	SkillRun,
} from "@tedix/db/schema/cognitive";
import { resolvePaceLayerPolicy } from "@tedix/db/schema/control-plane";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../orpc";
import { extractMcpToolMetadata } from "./cognitive-skill-normalization";
import { isLifecycleOverrideAuthority, sha256Digest } from "./cognitive-shared";

export async function getSkillWorkshopProposal(
	context: BaseContext,
	orgId: string,
	input: { id?: string; slug?: string },
): Promise<SkillEntry> {
	if (!input.id && !input.slug) {
		throw createError(ErrorCodes.BAD_REQUEST, "Either id or slug is required");
	}
	const existing = input.id
		? await getSkillEntry(context.db, input.id, orgId)
		: await getSkillEntryBySlug(context.db, orgId, input.slug!);
	if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	if (!existing.tediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Skill Workshop actions require a tedi-scoped proposal",
		);
	}
	return existing;
}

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

export function isHumanSkillActivator(
	context: Pick<BaseContext, "authType" | "user">,
): boolean {
	return context.authType === "user" && Boolean(context.user?.sub);
}

export function isWorkflowImprovementBaselineTerminal(
	status: SkillRun["status"],
): boolean {
	return status === "completed" || status === "failed" || status === "canceled";
}

export function requireHumanSkillActivation(context: BaseContext): void {
	if (!isHumanSkillActivator(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in human operator must activate skill proposals; tedis and machine credentials may propose and test, but cannot activate",
		);
	}
}

export function requireLifecycleOverrideAuthority(context: BaseContext): void {
	if (!isLifecycleOverrideAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"force lifecycle override requires a signed-in human or an operator API key; agent-authenticated callers cannot bypass execute-to-promote gating",
		);
	}
}

/** Effective pace layer: the required stored classification. */
export function effectiveSkillPaceLayer(
	entry: Pick<SkillEntry, "paceLayer">,
): SkillPaceLayer {
	return entry.paceLayer;
}

/**
 * True when an improve payload mutates the skill's substance — its content,
 * supporting files (incl. `scripts/workflow.ts`), input schema, or export
 * format — as opposed to metadata-only edits (tags, summary, visibility…).
 * This is the mutation class the record-layer approval gate covers.
 */
export function isSkillContentMutation(input: {
	content?: unknown;
	files?: unknown;
	inputSchema?: unknown;
	agentSkillsFormat?: unknown;
}): boolean {
	return (
		input.content !== undefined ||
		input.files !== undefined ||
		input.inputSchema !== undefined ||
		input.agentSkillsFormat !== undefined
	);
}

/**
 * Resolve the record layer's approvalRequired knob from the owning tedi's
 * policy pack (`paceLayerPolicy`), falling back to the platform default
 * (true). Org-level skills have no tedi and use the default directly.
 */
export async function recordLayerApprovalRequired(
	context: BaseContext,
	entry: Pick<SkillEntry, "tediId">,
): Promise<boolean> {
	let definition: Parameters<typeof resolvePaceLayerPolicy>[0];
	if (entry.tediId) {
		const tedi = await getTediById(context.db, entry.tediId);
		if (tedi?.policyPackId) {
			const pack = await getPolicyPackById(context.db, tedi.policyPackId);
			definition = pack?.definition ?? undefined;
		}
	}
	return resolvePaceLayerPolicy(definition).record.approvalRequired;
}

/**
 * updateSkillEntry with the db-layer execute-to-promote gate surfaced as a
 * typed BAD_REQUEST instead of a 500.
 */
export async function updateSkillEntryGated(
	context: BaseContext,
	id: string,
	patch: Parameters<typeof updateSkillEntry>[2],
	options?: Parameters<typeof updateSkillEntry>[3],
): Promise<void> {
	try {
		await updateSkillEntry(context.db, id, patch, options);
		if (context.organizationId)
			invalidateSkillCaches(context, context.organizationId, "skill.updated");
	} catch (error) {
		if (
			error instanceof SkillLifecycleTransitionError ||
			error instanceof SkillPaceLayerOverrideError
		) {
			throw createErrorWithData(ErrorCodes.BAD_REQUEST, error.message, {
				code: error.code,
				...error.details,
			});
		}
		throw error;
	}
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
