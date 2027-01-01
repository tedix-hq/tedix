import { deferred } from "../deferred";
import { skipOutputValidation } from "../orpc";
import { workItemsOs } from "./work-items/work-authorization";

/** A first Work read need not evaluate handlers for unrelated actions. */
function fromModule<T>(load: () => Promise<T>) {
	return <K extends keyof T>(name: K) =>
		deferred(async () => (await load())[name]);
}

const cli = fromModule(() => import("./work-items/work-cli-projections"));
const attempts = fromModule(() => import("./work-items/work-item-attempts"));
const evidence = fromModule(() => import("./work-items/work-item-evidence"));
const channels = fromModule(() => import("./work-items/owned-channel"));
const projections = fromModule(
	() => import("./work-items/factory-projections"),
);
const cases = fromModule(() => import("./work-items/cases"));
const coordination = fromModule(() => import("./work-items/coordination-git"));
const review = fromModule(() => import("./work-items/work-item-review"));
const lifecycle = fromModule(() => import("./work-items/factory-lifecycle"));
const pools = fromModule(() => import("./work-items/work-resource-pools"));
const imports = fromModule(() => import("./work-items/task-import"));
const triage = fromModule(() => import("./work-items/triage"));
const comments = fromModule(() => import("./work-items/lifecycle-marketing"));
const files = fromModule(() => import("./work-items/task-files"));
const settlement = fromModule(
	() => import("./work-items/attempt-heartbeat-settle"),
);
const pauseResume = fromModule(
	() => import("./work-items/attempt-pause-resume"),
);
const steps = fromModule(() => import("./work-items/attempt-steps"));
const runs = fromModule(() => import("./work-items/agent-runs"));
const inspection = fromModule(
	() => import("./work-items/workstation-inspection"),
);
const preview = fromModule(() => import("./work-items/workstation-preview"));
const draft = fromModule(() => import("./work-items/repository-draft"));
const publication = fromModule(
	() => import("./work-items/repository-candidate-publication"),
);

export const workItemsContractRouter = workItemsOs.router({
	getById: deferred(async () =>
		skipOutputValidation(
			(await import("./work-items/work-item-get")).getByIdProcedure,
		),
	),
	list: deferred(async () =>
		skipOutputValidation(
			(await import("./work-items/work-item-list")).listProcedure,
		),
	),
	setCompletedArchive: deferred(
		async () =>
			(await import("./work-items/work-item-archive"))
				.setCompletedArchiveProcedure,
	),
	searchContent: deferred(
		async () =>
			(await import("./work-items/work-item-list")).searchContentProcedure,
	),
	listComments: deferred(
		async () =>
			(await import("./work-items/work-item-get")).listCommentsProcedure,
	),
	getMany: deferred(
		async () => (await import("./work-items/work-item-list")).getManyProcedure,
	),
	listCliProjection: cli("listCliProjectionProcedure"),
	getCheckpointProjection: cli("getCheckpointProjectionProcedure"),
	listAttemptCliProjection: attempts("listAttemptCliProjectionProcedure"),
	listEvidenceCliProjection: evidence("listEvidenceCliProjectionProcedure"),
	listEventCliProjection: evidence("listEventCliProjectionProcedure"),
	recordDelegationAutonomyFeedback: deferred(
		async () =>
			(await import("./work-items/delegation-autonomy"))
				.recordDelegationAutonomyFeedbackProcedure,
	),
	fileAgentReview: deferred(
		async () =>
			(await import("./work-items/agent-review")).fileAgentReviewProcedure,
	),
	authorizeOwnedChannel: channels("authorizeOwnedChannelProcedure"),
	revokeOwnedChannel: channels("revokeOwnedChannelProcedure"),
	create: deferred(
		async () => (await import("./work-items/work-item-create")).createProcedure,
	),
	importTasks: imports("importTasksProcedure"),
	findImportedTasks: imports("findImportedTasksProcedure"),
	listTaskImports: imports("listTaskImportsProcedure"),
	undoTaskImport: imports("undoTaskImportProcedure"),
	listReadinessProjection: projections("listReadinessProjectionProcedure"),
	createCase: cases("createCaseProcedure"),
	listCases: cases("listCasesProcedure"),
	getCase: cases("getCaseProcedure"),
	addCaseComment: cases("addCaseCommentProcedure"),
	updateCase: cases("updateCaseProcedure"),
	reopenCase: cases("reopenCaseProcedure"),
	moveCase: cases("moveCaseProcedure"),
	attachCaseWorkItem: cases("attachCaseWorkItemProcedure"),
	detachCaseWorkItem: cases("detachCaseWorkItemProcedure"),
	getWorkGraphHealth: coordination("getWorkGraphHealthRoute"),
	runWorkGraphSteward: coordination("runWorkGraphStewardRoute"),
	getOrgGraphHealth: coordination("getOrgGraphHealthRoute"),
	listRelations: coordination("listRelationsRoute"),
	listActivity: coordination("listActivityRoute"),
	getAgentScorecard: projections("getAgentScorecardProcedure"),
	getAttemptOutcomeSummary: projections("getAttemptOutcomeSummaryProcedure"),
	getItemVerificationOutcomes: projections(
		"getItemVerificationOutcomesProcedure",
	),
	getLeadTime: projections("getLeadTimeProcedure"),
	getVerificationOutcomes: projections("getVerificationOutcomesProcedure"),
	listAttemptProjection: projections("listAttemptProjectionProcedure"),
	listRecoveryProjection: projections("listRecoveryProjectionProcedure"),
	attachWorkItemSource: coordination("attachWorkItemSourceRoute"),
	removeWorkItemSource: coordination("removeWorkItemSourceRoute"),
	listWorkItemSources: coordination("listWorkItemSourcesRoute"),
	reconcileWorkItemSources: coordination("reconcileWorkItemSourcesRoute"),
	updateSpecification: deferred(
		async () =>
			(await import("./work-items/work-item-update-specification"))
				.updateSpecificationProcedure,
	),
	decideEscalatedReview: review("decideEscalatedReviewProcedure"),
	openHistoricalCheck: review("openHistoricalCheckProcedure"),
	restoreFiling: review("restoreFilingProcedure"),
	reopenTask: review("reopenTaskProcedure"),
	restoreWithdrawnProposal: review("restoreWithdrawnProposalProcedure"),
	replaceAdmissionSpecification: lifecycle(
		"replaceAdmissionSpecificationProcedure",
	),
	grantLaneAttempt: attempts("grantLaneAttemptProcedure"),
	getAdmissionSpecification: lifecycle("getAdmissionSpecificationProcedure"),
	readAttemptResource: deferred(
		async () =>
			(await import("./work-items/resource-read-grants"))
				.readAttemptResourceProcedure,
	),
	putResourcePool: pools("putResourcePoolProcedure"),
	putBudgetEnvelope: pools("putBudgetEnvelopeProcedure"),
	listResourcePools: pools("listResourcePoolsProcedure"),
	listBudgetEnvelopes: pools("listBudgetEnvelopesProcedure"),
	accept: deferred(
		async () => (await import("./work-items/work-item-accept")).acceptProcedure,
	),
	getReadiness: deferred(
		async () =>
			(await import("./work-items/work-item-readiness")).getReadinessProcedure,
	),
	matchRules: deferred(
		async () => (await import("./work-items/rules")).matchRulesProcedure,
	),
	listTaskTedis: deferred(
		async () =>
			(await import("./work-items/task-tedis")).listTaskTedisProcedure,
	),
	cancel: review("cancelFactoryWorkItemProcedure"),
	decline: triage("declineProcedure"),
	acceptTriage: triage("acceptTriageProcedure"),
	markDuplicate: triage("markDuplicateProcedure"),
	getProposalVerdict: triage("getProposalVerdictProcedure"),
	reverseProposalVerdict: triage("reverseProposalVerdictProcedure"),
	snooze: triage("snoozeProcedure"),
	listTriage: triage("listTriageProcedure"),
	complete: deferred(
		async () =>
			(await import("./work-items/work-item-complete")).completeProcedure,
	),
	repeat: deferred(
		async () => (await import("./work-items/repeating-task")).repeatProcedure,
	),
	handOffRepeat: deferred(
		async () =>
			(await import("./work-items/repeating-task")).handOffRepeatProcedure,
	),
	listRepeatRuns: deferred(
		async () =>
			(await import("./work-items/repeating-task")).listRepeatRunsProcedure,
	),
	sendBackHandIn: review("sendBackHandInProcedure"),
	handInHumanTask: review("handInHumanTaskProcedure"),
	closeoutDelegated: deferred(
		async () =>
			(await import("./work-items/delegated-closeout"))
				.closeoutDelegatedProcedure,
	),
	requestTaskFileUpload: files("requestTaskFileUploadProcedure"),
	confirmTaskFileUpload: files("confirmTaskFileUploadProcedure"),
	getTaskFile: files("getTaskFileProcedure"),
	removeTaskFile: files("removeTaskFileProcedure"),
	addComment: comments("addCommentProcedure"),
	editComment: comments("editCommentProcedure"),
	deleteComment: comments("deleteCommentProcedure"),
	setParent: coordination("setParentProcedure"),
	removeRelation: coordination("removeRelationProcedure"),
	addRelation: coordination("addRelationProcedure"),
	startAttempt: deferred(
		async () =>
			(await import("./work-items/attempt-start")).startAttemptProcedure,
	),
	heartbeatAttempt: settlement("heartbeatAttemptProcedure"),
	pauseAttempt: pauseResume("pauseAttemptProcedure"),
	resumeAttempt: pauseResume("resumeAttemptProcedure"),
	issueAttemptProviderCredential: deferred(
		async () =>
			(await import("./work-items/attempt-provider-credential"))
				.issueAttemptProviderCredentialProcedure,
	),
	requestPlatformApproval: deferred(
		async () =>
			(await import("./work-items/platform-approval"))
				.requestWorkPlatformApprovalProcedure,
	),
	requestGmailDraft: deferred(
		async () =>
			(await import("./work-items/gmail-draft-approval"))
				.requestWorkGmailDraftProcedure,
	),
	appendAttemptSteps: steps("appendAttemptStepsProcedure"),
	listAttemptSteps: steps("listAttemptStepsProcedure"),
	copySettledAttemptSteps: steps("copySettledAttemptStepsProcedure"),
	sendAttemptMessage: steps("sendAttemptMessageProcedure"),
	stopAttempt: steps("stopAttemptProcedure"),
	listAgentRuns: runs("listAgentRunsProcedure"),
	tellPersonAboutAgentRun: runs("tellPersonAboutAgentRunProcedure"),
	settleAttempt: settlement("settleAttemptProcedure"),
	listAttempts: deferred(
		async () =>
			(await import("./work-items/attempt-list")).listAttemptsProcedure,
	),
	inspectAttemptRepository: inspection("inspectAttemptRepositoryProcedure"),
	probeAttemptChanges: inspection("probeAttemptChangesProcedure"),
	reportAttemptRepositoryInspection: inspection(
		"reportAttemptRepositoryInspectionProcedure",
	),
	openAttemptWorkstationPreview: preview(
		"openAttemptWorkstationPreviewProcedure",
	),
	revokeAttemptWorkstationPreview: preview(
		"revokeAttemptWorkstationPreviewProcedure",
	),
	readAttemptRepository: deferred(
		async () =>
			(await import("./work-items/repository-read"))
				.readAttemptRepositoryProcedure,
	),
	initializeRepositoryCandidate: draft(
		"initializeRepositoryCandidateProcedure",
	),
	readRepositoryCandidate: draft("readRepositoryCandidateProcedure"),
	submitRepositoryCandidate: draft("submitRepositoryCandidateProcedure"),
	sealRepositoryCandidate: draft("sealRepositoryCandidateProcedure"),
	applyRepositoryCandidate: publication("applyRepositoryCandidateProcedure"),
	reconcileRepositoryCandidate: publication(
		"reconcileRepositoryCandidateProcedure",
	),
	reviewAttemptRepository: deferred(
		async () =>
			(await import("./work-items/repository-review"))
				.reviewAttemptRepositoryProcedure,
	),
	submitEvidence: evidence("submitEvidenceProcedure"),
	listEvidence: evidence("listEvidenceProcedure"),
	previewEvidence: evidence("previewEvidenceProcedure"),
	listEvents: evidence("listEventsProcedure"),
	wait: deferred(async () => (await import("./work-items/wait")).waitProcedure),
});
