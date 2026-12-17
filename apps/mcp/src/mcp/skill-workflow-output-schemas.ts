import { skillsContract } from "@tedix/api-contract/contracts/cognitive-skills";
import { cognitiveRuntimeContract } from "@tedix/api-contract/contracts/cognitive-runtime";
import { learningFeedbackContract } from "@tedix/api-contract/contracts/learning-feedback";
import { OsScheduleListResultSchema } from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureOutputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToStructuredOutputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";

export const SKILL_WORKFLOW_OUTPUT_SCHEMAS: Record<
	string,
	ToolJsonSchema | null
> = {
	"cognitiveRuntime/recordArtifact": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(cognitiveRuntimeContract.recordArtifact),
	),
	"learningFeedback/recordInteraction": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.recordInteraction),
	),
	"learningFeedback/listInteractions": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.listInteractions),
	),
	"learningFeedback/attributeFeedback": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.attributeFeedback),
	),
	"learningFeedback/recordMeasurement": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.recordMeasurement),
	),
	"learningFeedback/getSummary": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.getSummary),
	),
	"learningFeedback/analyzeRecurringIssues": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.analyzeRecurringIssues),
	),
	"learningFeedback/proposeImprovement": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.proposeImprovement),
	),
	"learningFeedback/listImprovements": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.listImprovements),
	),
	"learningFeedback/evaluateImprovement": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(learningFeedbackContract.evaluateImprovement),
	),
	"skills/runWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.runWorkflow),
	),
	"skills/runWorkflowStatus": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.runWorkflowStatus),
	),
	"skills/runWorkflowHistory": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.runWorkflowHistory),
	),
	"skills/listWorkflowRetryCandidates": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listWorkflowRetryCandidates),
	),
	"skills/listByOrg": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listByOrg),
	),
	"skills/inspectWorkflowRun": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.inspectWorkflowRun),
	),
	"skills/getWorkflowStepTediActivity": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.getWorkflowStepTediActivity),
	),
	"skills/listWorkflowSteps": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listWorkflowSteps),
	),
	"skills/listWorkflowToolCalls": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listWorkflowToolCalls),
	),
	"skills/listWorkflowRevisions": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listWorkflowRevisions),
	),
	"skills/getWorkflowRevision": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.getWorkflowRevision),
	),
	"skills/compareWorkflowRevisions": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.compareWorkflowRevisions),
	),
	"skills/getWorkflowReliability": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.getWorkflowReliability),
	),
	"skills/listWorkflowSchedules": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listWorkflowSchedules),
	),
	"osWorkspaces/schedules/listAll": zodToStructuredOutputJsonSchema(
		OsScheduleListResultSchema,
	),
	"skills/runWorkflowCancel": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.runWorkflowCancel),
	),
	"skills/pauseWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.pauseWorkflow),
	),
	"skills/resumeWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.resumeWorkflow),
	),
	"skills/restartWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.restartWorkflow),
	),
	"skills/retireUnstartedWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.retireUnstartedWorkflow),
	),
	"skills/approveWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.approveWorkflow),
	),
	"skills/rejectWorkflow": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.rejectWorkflow),
	),
	"skills/runWorkflowSendEvent": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.runWorkflowSendEvent),
	),
	"skills/listRunArtifacts": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.listRunArtifacts),
	),
	"skills/getRunArtifact": zodToStructuredOutputJsonSchema(
		procedureOutputSchema(skillsContract.getRunArtifact),
	),
};
