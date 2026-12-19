import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type * as runtimeStore from "@tedix/db/queries/skill-runtime-store/runs";
import type { listSkillRunsAwaitingReconcile } from "@tedix/db/queries/skill-runs/reports";
import { isWorkflowRetirementError } from "./workflow-retirement";

/**
 * The partition discriminator persisted on `skill_runs.runtime_environment`.
 * This is a DATA shape, not the binding type: `ENVIRONMENT` is a plain config
 * string, and past rows still carry values (like "staging") that are no longer
 * deploy targets. Deriving it from the binding type broke the moment the
 * staging env was retired, so keep the two independent.
 */
export type SkillRunEnvironment = "development" | "staging" | "production";

/**
 * Narrow a raw `ENVIRONMENT` config string to the persisted enum. Unknown
 * values fall back to "production", matching the production Worker default.
 */
export function skillRunEnvironment(value: string): SkillRunEnvironment {
	return value === "development" || value === "staging" ? value : "production";
}

export interface SkillRunRow {
	runId: string;
	skillId: string;
	tediId: string;
	orgId: string;
	instanceId: string | null;
	executionEpoch: number;
	restartRequestedAt: string | null;
	restartCommandId: string | null;
	workflowRetiredAt: string | null;
	runtimeEnvironment: SkillRunEnvironment;
	status: string;
	error: string | null;
	createdAt: string | null;
	completedAt: string | null;
	pausedAt: string | null;
}

export function skillRunEnvironmentMatches(
	stored: SkillRunEnvironment,
	current: SkillRunEnvironment,
): boolean {
	return stored === current;
}

export interface SkillRunSnapshot {
	skillId: string;
	tediId: string;
	orgId: string;
	params: unknown;
	executionEpoch: number;
	runtimeEnvironment: SkillRunEnvironment;
	admittedAt: string;
	skillSlug: string | null;
	skillRevision: number | null;
	workflowSource: string;
	skillDoc: string;
	capabilityManifest: unknown;
	resourceAccessEnvelope: OsDerivedAccessEnvelope | null;
	certification?: boolean;
	createdBy: string | null;
	workItemId: string | null;
	originTediRunId: string | null;
}

export function mapSkillRunSnapshot(
	row: Awaited<ReturnType<typeof runtimeStore.loadSkillRunSnapshotRow>>,
): SkillRunSnapshot | null {
	if (
		!row?.workflow_source ||
		!row.started_at ||
		row.workflow_retired_at != null ||
		isWorkflowRetirementError(row.error)
	) {
		return null;
	}
	return {
		skillId: row.skill_id,
		tediId: row.tedi_id,
		orgId: row.organization_id,
		params: row.params ? JSON.parse(row.params) : {},
		executionEpoch: row.execution_epoch ?? 0,
		runtimeEnvironment: row.runtime_environment,
		admittedAt: row.started_at,
		skillSlug: row.skill_slug,
		skillRevision: row.skill_revision,
		workflowSource: row.workflow_source,
		skillDoc: row.skill_doc ?? "",
		capabilityManifest: row.capability_manifest
			? JSON.parse(row.capability_manifest)
			: null,
		resourceAccessEnvelope: row.resource_access_envelope
			? JSON.parse(row.resource_access_envelope)
			: null,
		certification: row.certification === true,
		createdBy: row.created_by ?? null,
		workItemId: row.work_item_id ?? null,
		originTediRunId: row.origin_tedi_run_id ?? null,
	};
}

export function mapSkillRunRow(
	row: NonNullable<Awaited<ReturnType<typeof runtimeStore.getSkillRunRow>>>,
): SkillRunRow {
	return {
		runId: row.id,
		skillId: row.skill_id,
		tediId: row.tedi_id,
		orgId: row.organization_id,
		instanceId: row.workflow_instance_id,
		executionEpoch: row.execution_epoch ?? 0,
		restartRequestedAt: row.restart_requested_at ?? null,
		restartCommandId: row.restart_command_id ?? null,
		workflowRetiredAt: row.workflow_retired_at ?? null,
		runtimeEnvironment: row.runtime_environment,
		status: row.status,
		error: row.error,
		createdAt: row.started_at,
		completedAt: row.completed_at,
		pausedAt: row.paused_at,
	};
}

export function mapRunAwaitingReconcile(
	row: Awaited<ReturnType<typeof listSkillRunsAwaitingReconcile>>[number],
) {
	return {
		runId: row.id,
		skillId: row.skillId,
		tediId: row.tediId,
		workflowInstanceId: row.workflowInstanceId,
		organizationId: row.organizationId,
		params: row.params ?? {},
		status: row.status,
		admissionRecovery:
			row.status === "failed" &&
			(row.error?.startsWith("WORKFLOW_ADMISSION_CREATE_FAILED:") === true ||
				row.error?.startsWith("WORKFLOW_ADMISSION_PENDING:") === true),
		executionEpoch: row.executionEpoch,
		restartRequestedAt: row.restartRequestedAt ?? null,
		restartCommandId: row.restartCommandId ?? null,
		startedAt: row.startedAt ?? null,
	};
}
