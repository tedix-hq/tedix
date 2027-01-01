/**
 * oRPC Cognitive Stack Router
 *
 * Thin namespace composition over cohesive knowledge, skill catalog,
 * governance, workflow-run, and muscle-memory handler slices.
 */
import {
	skillsArchive,
	skillsArchiveMany,
	skillsRestore,
} from "./cognitive-skill-archives";
import { skipOutputValidation } from "../orpc";
import {
	knowledgeGet,
	knowledgeList,
	knowledgeOpine,
	knowledgeSynthesize,
} from "./cognitive-knowledge";
import {
	muscleCrystallize,
	muscleList,
	muscleRegister,
	muscleUsage,
} from "./cognitive-muscle";
import {
	skillsDelete,
	skillsFind,
	skillsGet,
	skillsGetForMcp,
	skillsGetRetrievalOutcomes,
	skillsListByApp,
	skillsListByOrg,
	skillsListPromotionCandidates,
	skillsListSummariesByApps,
	skillsMove,
	skillsUsage,
} from "./cognitive-skill-catalog";
import {
	skillsGetSavedVersion,
	skillsImprove,
	skillsRecord,
	skillsRestoreSavedVersion,
} from "./cognitive-skill-authoring";
import { skillsProposeFromChat } from "./cognitive-skill-chat-proposal";
import {
	skillsAuditLowQuality,
	skillsInspectDraftReadMark,
	skillsSweepDraftTtl,
} from "./cognitive-skill-hygiene";
import { skillsPreview } from "./cognitive-skill-preview";
import { skillsRepair } from "./cognitive-skill-repair";
import { skillsPromote } from "./cognitive-skill-promotion";
import {
	skillsActivateWorkflowImprovement,
	skillsInspectWorkflowImprovement,
	skillsProposeWorkflowImprovement,
} from "./skill-workflow-improvement";
import { skillsRequestDraftPromotion } from "./skill-draft-promotion";
import {
	skillsApplyWorkshop,
	skillsInspectWorkshop,
	skillsQuarantineWorkshop,
	skillsRejectWorkshop,
	skillsReviseWorkshop,
} from "./skill-workshop";
import {
	skillsAuditToolCoverage,
	skillsValidate,
} from "./cognitive-skill-governance";
import {
	skillsMineCandidates,
	skillsPortfolioBalance,
	skillsProposeWorkshop,
} from "./skill-mining";
import {
	skillsApproveWorkflow,
	skillsPauseWorkflow,
	skillsRejectWorkflow,
	skillsRestartWorkflow,
	skillsRetireUnstartedWorkflow,
	skillsResumeWorkflow,
	skillsRevokeSkillRun,
} from "./cognitive-skill-runs/lifecycle";
import {
	skillsRemoveSchedule,
	skillsPauseSchedule,
	skillsSetScheduleCover,
	skillsResumeSchedule,
	skillsUpdateSchedule,
} from "./cognitive-skill-schedule";
import {
	skillsCompareWorkflowRevisions,
	skillsGetWorkflowReliability,
	skillsGetWorkflowRevision,
	skillsListWorkflowRevisions,
	skillsListWorkflowSchedules,
} from "./cognitive-skill-runs/revisions";
import {
	skillsGetRunArtifact,
	skillsListRunArtifacts,
	skillsRecordRunEffectObservation,
	skillsGetRunUsefulness,
} from "./cognitive-skill-runs/artifacts";
import {
	skillsRunWorkflowCancel,
	skillsRunWorkflowSendEvent,
} from "./cognitive-skill-runs/run-controls";
import {
	skillsListWorkflowRetryCandidates,
	skillsRunWorkflowHistory,
} from "./cognitive-skill-runs/run-history";
import {
	skillsInspectWorkflowRun,
	skillsListWorkflowSteps,
	skillsListWorkflowToolCalls,
	skillsRunWorkflowStatus,
} from "./cognitive-skill-runs/run-reads";
import { skillsGetWorkflowRunTimeline } from "./cognitive-skill-runs/run-timeline";
import { skillsGetWorkflowStepTediActivity } from "./cognitive-skill-runs/tedi-activity";
import {
	skillsCheckWorkItemWatch,
	skillsStartWorkItemWatch,
} from "./cognitive-skill-runs/watch";
import { skillsRunWorkflow } from "./cognitive-skill-runs/run-start";
import {
	skillsListReportRecipients,
	skillsSaveScheduledReport,
} from "./cognitive-skill-report";
import {
	skillsClearRunSensitiveDataLatch,
	skillsGetRunSensitiveDataLatch,
} from "./cognitive-skill-runs/sensitive-data-latch";
import { skillsMoveToTedi } from "./cognitive-skill-ownership";
import { knowledgeOs, muscleOs, skillsOs } from "./cognitive-shared";
import {
	skillsGetWorkspaceDraftGrant,
	skillsSetWorkspaceDraftGrant,
	skillsProposeWorkspaceRevision,
	skillsGetWorkspaceDraftProposal,
	skillsListWorkspaceDraftProposals,
	skillsWithdrawWorkspaceDraftProposal,
} from "./cognitive-workspace-skill-drafts";

export const knowledgeContractRouter = knowledgeOs.router({
	synthesize: knowledgeSynthesize,
	opine: knowledgeOpine,
	list: skipOutputValidation(knowledgeList),
	get: skipOutputValidation(knowledgeGet),
});

export const skillsContractRouter = skillsOs.router({
	getWorkspaceDraftGrant: skillsGetWorkspaceDraftGrant,
	setWorkspaceDraftGrant: skillsSetWorkspaceDraftGrant,
	proposeWorkspaceRevision: skillsProposeWorkspaceRevision,
	getWorkspaceDraftProposal: skillsGetWorkspaceDraftProposal,
	listWorkspaceDraftProposals: skillsListWorkspaceDraftProposals,
	withdrawWorkspaceDraftProposal: skillsWithdrawWorkspaceDraftProposal,
	proposeFromChat: skillsProposeFromChat,
	record: skillsRecord,
	improve: skillsImprove,
	archive: skillsArchive,
	archiveMany: skillsArchiveMany,
	restore: skillsRestore,
	proposeWorkshop: skillsProposeWorkshop,
	mineCandidates: skipOutputValidation(skillsMineCandidates),
	portfolioBalance: skipOutputValidation(skillsPortfolioBalance),
	proposeWorkflowImprovement: skillsProposeWorkflowImprovement,
	inspectWorkflowImprovement: skipOutputValidation(
		skillsInspectWorkflowImprovement,
	),
	activateWorkflowImprovement: skipOutputValidation(
		skillsActivateWorkflowImprovement,
	),
	inspectWorkshop: skipOutputValidation(skillsInspectWorkshop),
	reviseWorkshop: skillsReviseWorkshop,
	applyWorkshop: skipOutputValidation(skillsApplyWorkshop),
	rejectWorkshop: skillsRejectWorkshop,
	quarantineWorkshop: skillsQuarantineWorkshop,
	delete: skillsDelete,
	get: skipOutputValidation(skillsGet),
	getSavedVersion: skillsGetSavedVersion,
	restoreSavedVersion: skillsRestoreSavedVersion,
	getRetrievalOutcomes: skillsGetRetrievalOutcomes,
	move: skillsMove,
	moveToTedi: skillsMoveToTedi,
	listByOrg: skipOutputValidation(skillsListByOrg),
	find: skipOutputValidation(skillsFind),
	listByApp: skipOutputValidation(skillsListByApp),
	listSummariesByApps: skipOutputValidation(skillsListSummariesByApps),
	listPromotionCandidates: skipOutputValidation(skillsListPromotionCandidates),
	requestDraftPromotion: skillsRequestDraftPromotion,
	auditLowQuality: skipOutputValidation(skillsAuditLowQuality),
	inspectDraftReadMark: skillsInspectDraftReadMark,
	sweepDraftTtl: skipOutputValidation(skillsSweepDraftTtl),
	getForMcp: skipOutputValidation(skillsGetForMcp),
	usage: skipOutputValidation(skillsUsage),
	validate: skillsValidate,
	auditToolCoverage: skipOutputValidation(skillsAuditToolCoverage),
	repair: skipOutputValidation(skillsRepair),
	promote: skipOutputValidation(skillsPromote),
	preview: skipOutputValidation(skillsPreview),
	runWorkflow: skillsRunWorkflow,
	recordRunEffectObservation: skillsRecordRunEffectObservation,
	getRunUsefulness: skillsGetRunUsefulness,
	runWorkflowStatus: skipOutputValidation(skillsRunWorkflowStatus),
	runWorkflowCancel: skillsRunWorkflowCancel,
	startWorkItemWatch: skillsStartWorkItemWatch,
	checkWorkItemWatch: skillsCheckWorkItemWatch,
	runWorkflowSendEvent: skillsRunWorkflowSendEvent,
	runWorkflowHistory: skillsRunWorkflowHistory,
	listWorkflowRetryCandidates: skillsListWorkflowRetryCandidates,
	inspectWorkflowRun: skipOutputValidation(skillsInspectWorkflowRun),
	getWorkflowRunTimeline: skillsGetWorkflowRunTimeline,
	getWorkflowStepTediActivity: skillsGetWorkflowStepTediActivity,
	listWorkflowSteps: skipOutputValidation(skillsListWorkflowSteps),
	listWorkflowToolCalls: skipOutputValidation(skillsListWorkflowToolCalls),
	listWorkflowRevisions: skipOutputValidation(skillsListWorkflowRevisions),
	getWorkflowRevision: skipOutputValidation(skillsGetWorkflowRevision),
	compareWorkflowRevisions: skipOutputValidation(
		skillsCompareWorkflowRevisions,
	),
	getWorkflowReliability: skipOutputValidation(skillsGetWorkflowReliability),
	listWorkflowSchedules: skillsListWorkflowSchedules,
	pauseWorkflow: skillsPauseWorkflow,
	getRunSensitiveDataLatch: skillsGetRunSensitiveDataLatch,
	clearRunSensitiveDataLatch: skillsClearRunSensitiveDataLatch,
	resumeWorkflow: skillsResumeWorkflow,
	removeSchedule: skillsRemoveSchedule,
	setScheduleCover: skillsSetScheduleCover,
	pauseSchedule: skillsPauseSchedule,
	resumeSchedule: skillsResumeSchedule,
	updateSchedule: skillsUpdateSchedule,
	listReportRecipients: skillsListReportRecipients,
	saveScheduledReport: skillsSaveScheduledReport,
	restartWorkflow: skillsRestartWorkflow,
	retireUnstartedWorkflow: skillsRetireUnstartedWorkflow,
	approveWorkflow: skillsApproveWorkflow,
	rejectWorkflow: skillsRejectWorkflow,
	getRunArtifact: skipOutputValidation(skillsGetRunArtifact),
	listRunArtifacts: skipOutputValidation(skillsListRunArtifacts),
	revokeSkillRun: skillsRevokeSkillRun,
});

export const muscleContractRouter = muscleOs.router({
	list: skipOutputValidation(muscleList),
	register: muscleRegister,
	crystallize: muscleCrystallize,
	usage: skipOutputValidation(muscleUsage),
});
