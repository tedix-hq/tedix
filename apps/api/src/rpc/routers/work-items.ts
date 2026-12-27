import {
	listCliProjectionProcedure,
	getCheckpointProjectionProcedure,
} from "./work-items/work-cli-projections";
import { getManyProcedure } from "./work-items/work-item-list";
import { listCommentsProcedure } from "./work-items/work-item-get";
import {
	authorizeOwnedChannelProcedure,
	revokeOwnedChannelProcedure,
} from "./work-items/owned-channel";
/**
 * work-items router composition.
 * Capability handlers and shared policy live in ./work-items/.
 */
import {
	setParentProcedure,
	removeRelationProcedure,
	addRelationProcedure,
	getByIdRoute,
	getOrgGraphHealthRoute,
	getWorkGraphHealthRoute,
	listActivityRoute,
	attachWorkItemSourceRoute,
	listWorkItemSourcesRoute,
	reconcileWorkItemSourcesRoute,
	listRelationsRoute,
	listRoute,
	runWorkGraphStewardRoute,
} from "./work-items/coordination-git";
import { createProcedure } from "./work-items/work-item-create";
import {
	addCommentProcedure,
	deleteCommentProcedure,
	editCommentProcedure,
} from "./work-items/lifecycle-marketing";
import { closeoutDelegatedProcedure } from "./work-items/delegated-closeout";
import {
	acceptTriageProcedure,
	declineProcedure,
	listTriageProcedure,
	markDuplicateProcedure,
	getProposalVerdictProcedure,
	reverseProposalVerdictProcedure,
	snoozeProcedure,
} from "./work-items/triage";
import {
	listAgentRunsProcedure,
	tellPersonAboutAgentRunProcedure,
} from "./work-items/agent-runs";
import {
	appendAttemptStepsProcedure,
	copySettledAttemptStepsProcedure,
	listAttemptStepsProcedure,
	sendAttemptMessageProcedure,
	stopAttemptProcedure,
} from "./work-items/attempt-steps";
import { issueAttemptProviderCredentialProcedure } from "./work-items/attempt-provider-credential";
import { requestWorkPlatformApprovalProcedure } from "./work-items/platform-approval";
import { requestWorkGmailDraftProcedure } from "./work-items/gmail-draft-approval";
import { readAttemptResourceProcedure } from "./work-items/resource-read-grants";
import { acceptProcedure } from "./work-items/work-item-accept";
import {
	cancelFactoryWorkItemProcedure,
	sendBackHandInProcedure,
	decideEscalatedReviewProcedure,
	openHistoricalCheckProcedure,
	restoreFilingProcedure,
	restoreWithdrawnProposalProcedure,
} from "./work-items/work-item-review";
import { completeProcedure } from "./work-items/work-item-complete";
import {
	getAdmissionSpecificationProcedure,
	replaceAdmissionSpecificationProcedure,
} from "./work-items/factory-lifecycle";
import { updateSpecificationProcedure } from "./work-items/work-item-update-specification";
import { getReadinessProcedure } from "./work-items/work-item-readiness";
import {
	heartbeatAttemptProcedure,
	settleAttemptProcedure,
} from "./work-items/attempt-heartbeat-settle";
import {
	pauseAttemptProcedure,
	resumeAttemptProcedure,
} from "./work-items/attempt-pause-resume";
import { listAttemptsProcedure } from "./work-items/attempt-list";
import { startAttemptProcedure } from "./work-items/attempt-start";
import {
	listAttemptCliProjectionProcedure,
	grantLaneAttemptProcedure,
} from "./work-items/work-item-attempts";
import {
	listEventCliProjectionProcedure,
	listEventsProcedure,
	listEvidenceCliProjectionProcedure,
	listEvidenceProcedure,
	previewEvidenceProcedure,
	submitEvidenceProcedure,
} from "./work-items/work-item-evidence";
import {
	putResourcePoolProcedure,
	putBudgetEnvelopeProcedure,
	listResourcePoolsProcedure,
	listBudgetEnvelopesProcedure,
} from "./work-items/work-resource-pools";
import { workItemsOs } from "./work-items/work-authorization";
import { fileAgentReviewProcedure } from "./work-items/agent-review";
import {
	getAgentScorecardProcedure,
	getAttemptOutcomeSummaryProcedure,
	getItemVerificationOutcomesProcedure,
	getLeadTimeProcedure,
	getVerificationOutcomesProcedure,
	listAttemptProjectionProcedure,
	listReadinessProjectionProcedure,
	listRecoveryProjectionProcedure,
} from "./work-items/factory-projections";
import {
	attachCaseWorkItemProcedure,
	detachCaseWorkItemProcedure,
	createCaseProcedure,
	getCaseProcedure,
	addCaseCommentProcedure,
	listCasesProcedure,
	updateCaseProcedure,
	reopenCaseProcedure,
	moveCaseProcedure,
} from "./work-items/cases";
import {
	inspectAttemptRepositoryProcedure,
	probeAttemptChangesProcedure,
	reportAttemptRepositoryInspectionProcedure,
} from "./work-items/workstation-inspection";
import {
	openAttemptWorkstationPreviewProcedure,
	revokeAttemptWorkstationPreviewProcedure,
} from "./work-items/workstation-preview";
import { readAttemptRepositoryProcedure } from "./work-items/repository-read";
import {
	initializeRepositoryCandidateProcedure,
	readRepositoryCandidateProcedure,
	submitRepositoryCandidateProcedure,
	sealRepositoryCandidateProcedure,
} from "./work-items/repository-draft";
import {
	applyRepositoryCandidateProcedure,
	reconcileRepositoryCandidateProcedure,
} from "./work-items/repository-candidate-publication";
import { reviewAttemptRepositoryProcedure } from "./work-items/repository-review";
import { recordDelegationAutonomyFeedbackProcedure } from "./work-items/delegation-autonomy";
import { waitProcedure } from "./work-items/wait";
import { matchRulesProcedure } from "./work-items/rules";

export const workItemsContractRouter = workItemsOs.router({
	recordDelegationAutonomyFeedback: recordDelegationAutonomyFeedbackProcedure,
	fileAgentReview: fileAgentReviewProcedure,
	listCliProjection: listCliProjectionProcedure,
	getCheckpointProjection: getCheckpointProjectionProcedure,
	listAttemptCliProjection: listAttemptCliProjectionProcedure,
	listEvidenceCliProjection: listEvidenceCliProjectionProcedure,
	listEventCliProjection: listEventCliProjectionProcedure,
	authorizeOwnedChannel: authorizeOwnedChannelProcedure,
	revokeOwnedChannel: revokeOwnedChannelProcedure,
	create: createProcedure,
	list: listRoute,
	listReadinessProjection: listReadinessProjectionProcedure,
	createCase: createCaseProcedure,
	listCases: listCasesProcedure,
	getCase: getCaseProcedure,
	addCaseComment: addCaseCommentProcedure,
	updateCase: updateCaseProcedure,
	reopenCase: reopenCaseProcedure,
	moveCase: moveCaseProcedure,
	attachCaseWorkItem: attachCaseWorkItemProcedure,
	detachCaseWorkItem: detachCaseWorkItemProcedure,

	getById: getByIdRoute,
	listComments: listCommentsProcedure,
	getMany: getManyProcedure,
	getWorkGraphHealth: getWorkGraphHealthRoute,
	runWorkGraphSteward: runWorkGraphStewardRoute,
	getOrgGraphHealth: getOrgGraphHealthRoute,
	listRelations: listRelationsRoute,
	listActivity: listActivityRoute,
	getAgentScorecard: getAgentScorecardProcedure,
	getAttemptOutcomeSummary: getAttemptOutcomeSummaryProcedure,
	getItemVerificationOutcomes: getItemVerificationOutcomesProcedure,
	getLeadTime: getLeadTimeProcedure,
	getVerificationOutcomes: getVerificationOutcomesProcedure,
	listAttemptProjection: listAttemptProjectionProcedure,
	listRecoveryProjection: listRecoveryProjectionProcedure,
	attachWorkItemSource: attachWorkItemSourceRoute,

	listWorkItemSources: listWorkItemSourcesRoute,
	reconcileWorkItemSources: reconcileWorkItemSourcesRoute,
	updateSpecification: updateSpecificationProcedure,
	decideEscalatedReview: decideEscalatedReviewProcedure,
	openHistoricalCheck: openHistoricalCheckProcedure,
	restoreFiling: restoreFilingProcedure,
	restoreWithdrawnProposal: restoreWithdrawnProposalProcedure,
	replaceAdmissionSpecification: replaceAdmissionSpecificationProcedure,
	grantLaneAttempt: grantLaneAttemptProcedure,
	getAdmissionSpecification: getAdmissionSpecificationProcedure,
	readAttemptResource: readAttemptResourceProcedure,
	putResourcePool: putResourcePoolProcedure,
	putBudgetEnvelope: putBudgetEnvelopeProcedure,
	listResourcePools: listResourcePoolsProcedure,
	listBudgetEnvelopes: listBudgetEnvelopesProcedure,
	accept: acceptProcedure,
	getReadiness: getReadinessProcedure,
	matchRules: matchRulesProcedure,
	cancel: cancelFactoryWorkItemProcedure,
	decline: declineProcedure,
	acceptTriage: acceptTriageProcedure,
	markDuplicate: markDuplicateProcedure,
	getProposalVerdict: getProposalVerdictProcedure,
	reverseProposalVerdict: reverseProposalVerdictProcedure,
	snooze: snoozeProcedure,
	listTriage: listTriageProcedure,
	complete: completeProcedure,
	sendBackHandIn: sendBackHandInProcedure,
	closeoutDelegated: closeoutDelegatedProcedure,
	addComment: addCommentProcedure,
	editComment: editCommentProcedure,
	deleteComment: deleteCommentProcedure,
	setParent: setParentProcedure,
	removeRelation: removeRelationProcedure,
	addRelation: addRelationProcedure,
	startAttempt: startAttemptProcedure,
	heartbeatAttempt: heartbeatAttemptProcedure,
	pauseAttempt: pauseAttemptProcedure,
	resumeAttempt: resumeAttemptProcedure,
	issueAttemptProviderCredential: issueAttemptProviderCredentialProcedure,
	requestPlatformApproval: requestWorkPlatformApprovalProcedure,
	requestGmailDraft: requestWorkGmailDraftProcedure,
	appendAttemptSteps: appendAttemptStepsProcedure,
	listAttemptSteps: listAttemptStepsProcedure,
	copySettledAttemptSteps: copySettledAttemptStepsProcedure,
	sendAttemptMessage: sendAttemptMessageProcedure,
	stopAttempt: stopAttemptProcedure,
	listAgentRuns: listAgentRunsProcedure,
	tellPersonAboutAgentRun: tellPersonAboutAgentRunProcedure,
	settleAttempt: settleAttemptProcedure,
	listAttempts: listAttemptsProcedure,
	inspectAttemptRepository: inspectAttemptRepositoryProcedure,
	probeAttemptChanges: probeAttemptChangesProcedure,
	reportAttemptRepositoryInspection: reportAttemptRepositoryInspectionProcedure,
	openAttemptWorkstationPreview: openAttemptWorkstationPreviewProcedure,
	revokeAttemptWorkstationPreview: revokeAttemptWorkstationPreviewProcedure,
	readAttemptRepository: readAttemptRepositoryProcedure,
	initializeRepositoryCandidate: initializeRepositoryCandidateProcedure,
	readRepositoryCandidate: readRepositoryCandidateProcedure,
	submitRepositoryCandidate: submitRepositoryCandidateProcedure,
	sealRepositoryCandidate: sealRepositoryCandidateProcedure,
	applyRepositoryCandidate: applyRepositoryCandidateProcedure,
	reconcileRepositoryCandidate: reconcileRepositoryCandidateProcedure,
	reviewAttemptRepository: reviewAttemptRepositoryProcedure,
	submitEvidence: submitEvidenceProcedure,
	listEvidence: listEvidenceProcedure,
	previewEvidence: previewEvidenceProcedure,
	listEvents: listEventsProcedure,
	wait: waitProcedure,
});
