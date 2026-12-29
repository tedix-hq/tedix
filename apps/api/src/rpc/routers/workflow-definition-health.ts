import type {
	WorkflowDefinition,
	WorkflowDefinitionDriftStatus,
	WorkflowDefinitionHealth,
	WorkflowDefinitionHealthStatus,
} from "@tedix/api-contract/contracts/workflows";
import {
	listLatestSkillRunsForSkills,
	type SkillRunSummaryRow,
} from "@tedix/db/queries/skill-runs/list";
import { getLatestWorkflowRunRecordsByTypes } from "@tedix/db/queries/workflow-runs";
import type { WorkflowRunLedger } from "@tedix/db/schema/workflow-runs";
import type { BaseContext } from "../orpc";
import { requireOrgId } from "../org-scope";
import {
	listWorkflowDefinitions,
	type WorkflowDefinitionsInput,
	workflowStatusBinding,
} from "./workflow-definitions";

type DefinitionRunEvidence = WorkflowDefinitionHealth["latestRun"];

type DefinitionHealthEvidence = {
	surfaceAvailable: boolean;
	checkedAt: string;
	latestRun: DefinitionRunEvidence;
};

/**
 * Evidence-honest health classification shared by the API handler and tests.
 * Missing history is unknown, not unhealthy; a failed dynamic run needs
 * outcome inspection because some skills intentionally expect failure.
 */
export function deriveWorkflowDefinitionHealth(
	definition: WorkflowDefinition,
	evidence: DefinitionHealthEvidence,
): WorkflowDefinitionHealth {
	const currentRevision =
		definition.kind === "dynamic_skill" ? definition.skillRevision : null;
	const lifecycleState = definition.lifecycleState ?? null;
	const executionSurface = {
		kind:
			definition.kind === "static_platform"
				? ("platform_workflow_binding" as const)
				: ("skill_runtime_service" as const),
		binding:
			definition.kind === "static_platform"
				? definition.binding
				: "SKILL_RUNTIME",
		available: evidence.surfaceAvailable,
		checkedAt: evidence.checkedAt,
	};
	const notes: string[] = [];

	let driftStatus: WorkflowDefinitionDriftStatus;
	if (
		definition.lifecycleState === "dormant" ||
		definition.lifecycleState === "archived"
	) {
		driftStatus = "not_applicable";
	} else if (!evidence.surfaceAvailable) {
		driftStatus = "missing_execution_surface";
	} else if (!evidence.latestRun) {
		driftStatus = "unobserved";
	} else if (definition.kind === "static_platform") {
		driftStatus = "in_sync";
	} else if (evidence.latestRun.observedRevision == null) {
		driftStatus = "unknown_revision";
	} else if (evidence.latestRun.observedRevision < definition.skillRevision) {
		driftStatus = "unexecuted_revision";
	} else if (evidence.latestRun.observedRevision > definition.skillRevision) {
		driftStatus = "revision_mismatch";
	} else {
		driftStatus = "in_sync";
	}

	let healthStatus: WorkflowDefinitionHealthStatus;
	if (
		definition.lifecycleState === "dormant" ||
		definition.lifecycleState === "archived"
	) {
		healthStatus = "dormant";
		notes.push("lifecycle_not_expected_to_run");
	} else if (!evidence.surfaceAvailable) {
		healthStatus = "degraded";
		notes.push("execution_surface_unavailable");
	} else if (
		definition.kind === "dynamic_skill" &&
		(definition.lifecycleState === "draft" ||
			definition.lifecycleState === "stale")
	) {
		healthStatus = "attention";
		notes.push("lifecycle_requires_operator_review");
	} else if (!evidence.latestRun) {
		healthStatus = "unknown";
		notes.push("no_durable_run_evidence");
	} else if (driftStatus === "revision_mismatch") {
		healthStatus = "degraded";
		notes.push("observed_revision_ahead_of_definition");
	} else if (driftStatus === "unexecuted_revision") {
		healthStatus = "attention";
		notes.push("current_revision_not_yet_observed");
	} else if (driftStatus === "unknown_revision") {
		healthStatus = "attention";
		notes.push("legacy_run_missing_revision_evidence");
	} else if (
		evidence.latestRun.status === "queued" ||
		evidence.latestRun.status === "running" ||
		evidence.latestRun.status === "paused"
	) {
		healthStatus = "active";
		notes.push("run_snapshot_is_non_terminal");
	} else if (evidence.latestRun.status === "completed") {
		healthStatus = "healthy";
		notes.push("latest_current_evidence_completed");
	} else {
		healthStatus = "attention";
		notes.push("latest_terminal_outcome_needs_inspection");
	}

	return {
		definitionId: definition.id,
		title: definition.title,
		kind: definition.kind,
		lifecycleState,
		currentRevision,
		healthStatus,
		driftStatus,
		executionSurface,
		latestRun: evidence.latestRun,
		notes,
	};
}

function staticRunEvidence(
	run: WorkflowRunLedger | undefined,
): DefinitionRunEvidence {
	if (!run) return null;
	return {
		id: run.workflowId,
		status: run.status,
		startedAt: run.startedAt,
		completedAt: run.completedAt ?? null,
		observedRevision: null,
		lastReconciledAt: null,
		source: "workflow_run_ledger",
	};
}

function dynamicRunEvidence(
	run: SkillRunSummaryRow | undefined,
): DefinitionRunEvidence {
	if (!run || run.status === "skipped") return null;
	return {
		id: run.id,
		status: run.status,
		startedAt: run.startedAt,
		completedAt: run.completedAt,
		observedRevision: run.skillRevision,
		lastReconciledAt: run.lastReconciledAt,
		source: "skill_runs_snapshot",
	};
}

export async function probeSkillRuntimeSurface(
	binding?: Pick<Fetcher, "fetch">,
): Promise<boolean> {
	if (!binding) return false;
	const signal = AbortSignal.timeout(3_000);
	try {
		return await Promise.race([
			binding
				.fetch("https://skill-runtime/health", { signal })
				.then(async (response) => {
					if (!response.ok) return false;
					const payload = (await response.json()) as { ok?: unknown };
					return payload.ok === true;
				}),
			// A stalled binding must not hold up the caller even if it ignores abort.
			new Promise<false>((resolve) => {
				signal.addEventListener("abort", () => resolve(false), { once: true });
			}),
		]);
	} catch {
		return false;
	}
}

export async function listWorkflowDefinitionHealth(
	input: WorkflowDefinitionsInput,
	context: BaseContext,
) {
	const orgId = requireOrgId(context);
	const catalog = await listWorkflowDefinitions(input, context);
	const evaluatedAt = new Date().toISOString();
	const staticDefinitions = catalog.definitions.filter(
		(
			definition,
		): definition is Extract<WorkflowDefinition, { kind: "static_platform" }> =>
			definition.kind === "static_platform",
	);
	const dynamicDefinitions = catalog.definitions.filter(
		(
			definition,
		): definition is Extract<WorkflowDefinition, { kind: "dynamic_skill" }> =>
			definition.kind === "dynamic_skill",
	);

	const [staticRuns, dynamicRuns, dynamicSurfaceAvailable] = await Promise.all([
		getLatestWorkflowRunRecordsByTypes(
			context.db,
			staticDefinitions.map((definition) => definition.workflowType),
		),
		listLatestSkillRunsForSkills(
			context.db,
			orgId,
			dynamicDefinitions.map((definition) => definition.skillId),
			context.env.ENVIRONMENT,
		),
		dynamicDefinitions.length > 0
			? probeSkillRuntimeSurface(context.env.SKILL_RUNTIME)
			: Promise.resolve(false),
	]);
	const staticRunsByType = new Map(
		staticRuns.map((run) => [run.workflowType, run]),
	);
	const dynamicRunsBySkill = new Map(
		dynamicRuns.map((run) => [run.skillId, run]),
	);

	const health = catalog.definitions.map((definition) =>
		deriveWorkflowDefinitionHealth(definition, {
			surfaceAvailable:
				definition.kind === "static_platform"
					? workflowStatusBinding(context.env, definition.binding) != null
					: dynamicSurfaceAvailable,
			checkedAt: evaluatedAt,
			latestRun:
				definition.kind === "static_platform"
					? staticRunEvidence(staticRunsByType.get(definition.workflowType))
					: dynamicRunEvidence(dynamicRunsBySkill.get(definition.skillId)),
		}),
	);
	const pageCounts: Record<WorkflowDefinitionHealthStatus, number> = {
		healthy: 0,
		active: 0,
		attention: 0,
		unknown: 0,
		degraded: 0,
		dormant: 0,
	};
	for (const entry of health) pageCounts[entry.healthStatus]++;

	return {
		health,
		definitionCounts: catalog.counts,
		pageCounts,
		evaluatedAt,
		offset: catalog.offset,
		limit: catalog.limit,
		truncated: catalog.truncated,
		nextOffset: catalog.nextOffset,
	};
}
