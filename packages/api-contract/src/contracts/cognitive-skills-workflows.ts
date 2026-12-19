import { createSkillWorkflowDispatchProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-drafts-and-certification";
import { createSkillWorkflowEventProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-moves-and-connections";
import {
	createSkillUsageProcedures,
	createSkillWorkflowRunProcedures,
	createSkillWorkflowRunHistoryProcedures,
} from "@tedix/api-contract/contracts/cognitive-skills-workflows-runs";
import {
	createSkillWorkflowRunEvidenceProcedures,
	createSkillWorkflowRunArtifactProcedures,
} from "@tedix/api-contract/contracts/cognitive-skills-workflows-run-evidence";
import {
	createSkillWorkflowScheduleListProcedures,
	createSkillWorkflowScheduleControlProcedures,
} from "@tedix/api-contract/contracts/cognitive-skills-workflows-schedules";
import {
	createSkillWorkflowRunPauseResumeProcedures,
	createSkillWorkflowRunControlProcedures,
} from "@tedix/api-contract/contracts/cognitive-skills-workflows-run-controls";

export function createSkillWorkflowProcedures() {
	return {
		...createSkillUsageProcedures(),
		...createSkillWorkflowDispatchProcedures(),
		...createSkillWorkflowRunProcedures(),
		...createSkillWorkflowEventProcedures(),
		...createSkillWorkflowRunHistoryProcedures(),
		...createSkillWorkflowRunEvidenceProcedures(),
		...createSkillWorkflowScheduleListProcedures(),
		...createSkillWorkflowRunPauseResumeProcedures(),
		...createSkillWorkflowScheduleControlProcedures(),
		...createSkillWorkflowRunControlProcedures(),
		...createSkillWorkflowRunArtifactProcedures(),
	};
}
