import { dynamicSkillDefinitionId } from "@tedix/api-contract/constants/workflow-definition-keys";
import type { WorkflowDefinitionHealth } from "@tedix/api-contract/contracts/workflows";
import { humanize } from "@/lib/format";

/**
 * Definition health for the skill that owns a run. The join key comes from the
 * contract helper rather than a hand-built string, so this cannot silently stop
 * matching if the projection prefix changes. A run whose skill has no
 * definition row simply has no drift evidence to show.
 */
export function findSkillDefinitionHealth(
	health: readonly WorkflowDefinitionHealth[],
	skillId: string,
): WorkflowDefinitionHealth | undefined {
	const definitionId = dynamicSkillDefinitionId(skillId);
	return health.find((entry) => entry.definitionId === definitionId);
}

const DEFINITION_HEALTH_LABELS: Record<
	WorkflowDefinitionHealth["healthStatus"],
	string
> = {
	healthy: "Healthy",
	active: "Running now",
	attention: "Needs a look",
	unknown: "Not run yet",
	degraded: "Not working",
	dormant: "Not expected to run",
};

const DEFINITION_DRIFT_LABELS: Record<
	WorkflowDefinitionHealth["driftStatus"],
	string
> = {
	in_sync: "Latest run used the current version",
	unobserved: "No run yet",
	unexecuted_revision: "The current version has not run yet",
	unknown_revision: "Version not recorded for the latest run",
	revision_mismatch: "Latest run used a newer version than the saved one",
	missing_execution_surface: "No agent can run it right now",
	not_applicable: "Does not apply",
};

const DEFINITION_NOTE_LABELS: Record<string, string> = {
	lifecycle_not_expected_to_run:
		"This skill is paused or archived, so it is not expected to run.",
	execution_surface_unavailable: "No agent can run this skill right now.",
	lifecycle_requires_operator_review:
		"This skill is a draft or out of date and needs your review.",
	no_durable_run_evidence: "No finished run has been recorded yet.",
	observed_revision_ahead_of_definition:
		"The latest run used a newer version than the saved skill.",
	current_revision_not_yet_observed:
		"The current version of this skill has not run yet.",
	legacy_run_missing_revision_evidence:
		"An older run did not record which version it used.",
	run_snapshot_is_non_terminal: "A run is still in progress.",
	latest_current_evidence_completed:
		"The latest run of the current version finished successfully.",
	latest_terminal_outcome_needs_inspection:
		"The latest run did not finish successfully; check its steps.",
};

/** Plain-English label for a definition-health status. */
export function definitionHealthLabel(
	status: WorkflowDefinitionHealth["healthStatus"],
): string {
	return DEFINITION_HEALTH_LABELS[status] ?? humanize(status);
}

/** Plain-English label for a definition version check. */
export function definitionDriftLabel(
	status: WorkflowDefinitionHealth["driftStatus"],
): string {
	return DEFINITION_DRIFT_LABELS[status] ?? humanize(status);
}

/** Notes are server codes; unknown ones still read as words, not snake_case. */
export function definitionNoteLabel(note: string): string {
	return DEFINITION_NOTE_LABELS[note] ?? note.replaceAll("_", " ");
}
