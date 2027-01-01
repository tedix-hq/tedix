/**
 * kernel-runtime router composition.
 * Capability handlers and shared policy live in ./kernel-runtime/. Each route
 * loads when it is first called, so listing chats on a new API instance does
 * not also evaluate plan approval, model selection and message dispatch.
 */
import { deferred } from "../deferred";
import { kernelRuntimeOs } from "./kernel-runtime/procedures";

export const kernelRuntimeContractRouter = kernelRuntimeOs.router({
	readOperatorRecords: deferred(
		async () =>
			(await import("./kernel-runtime/operator-records"))
				.readOperatorRecordsRoute,
	),
	sweepDelegationAutonomy: deferred(
		async () =>
			(await import("./kernel-runtime/delegation-autonomy-sweep"))
				.sweepDelegationAutonomyRoute,
	),
	listConversationCapabilities: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.listConversationCapabilitiesRoute,
	),
	attachConversationCapability: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.attachConversationCapabilityRoute,
	),
	detachConversationCapability: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.detachConversationCapabilityRoute,
	),
	listConversationArtifactPins: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.listConversationArtifactPinsRoute,
	),
	attachConversationArtifactPin: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.attachConversationArtifactPinRoute,
	),
	detachConversationArtifactPin: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.detachConversationArtifactPinRoute,
	),
	uploadAttachment: deferred(
		async () =>
			(await import("./kernel-runtime/attachments")).uploadAttachmentRoute,
	),
	readAttachment: deferred(
		async () =>
			(await import("./kernel-runtime/attachments")).readAttachmentRoute,
	),
	listConversations: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-list-route"))
				.listConversationsRoute,
	),
	renameConversation: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-manage-routes"))
				.renameConversationRoute,
	),
	deleteConversation: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-manage-routes"))
				.deleteConversationRoute,
	),
	pinConversation: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-manage-routes"))
				.pinConversationRoute,
	),
	archiveConversation: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-manage-routes"))
				.archiveConversationRoute,
	),
	readMessages: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-event-reads"))
				.readMessagesRoute,
	),
	readRunSet: deferred(
		async () =>
			(await import("./kernel-runtime/run-set-reads")).readRunSetRoute,
	),
	readConversationCharges: deferred(
		async () =>
			(await import("./kernel-runtime/run-set-reads"))
				.readConversationChargesRoute,
	),
	listConversationWaits: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-waits"))
				.listConversationWaitsRoute,
	),
	stopConversationWait: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-waits"))
				.stopConversationWaitRoute,
	),
	readConversationEvents: deferred(
		async () =>
			(await import("./kernel-runtime/conversation-event-reads"))
				.readConversationEventsRoute,
	),
	listPendingHomeDelegations: deferred(
		async () =>
			(await import("./kernel-runtime/run-set-reads"))
				.listPendingHomeDelegationsRoute,
	),
	readChildRunEvidence: deferred(
		async () =>
			(await import("./kernel-runtime/child-run-reads"))
				.readChildRunEvidenceRoute,
	),
	readChildRunTree: deferred(
		async () =>
			(await import("./kernel-runtime/child-run-reads")).readChildRunTreeRoute,
	),
	resolveDelegationWorkOrder: deferred(
		async () =>
			(await import("./kernel-runtime/child-run-reads"))
				.resolveDelegationWorkOrderRoute,
	),
	approvePlanAssignments: deferred(
		async () =>
			(await import("./kernel-runtime/conversations-reads"))
				.approvePlanAssignmentsRoute,
	),
	readRun: deferred(
		async () => (await import("./kernel-runtime/child-run-reads")).readRunRoute,
	),
	readRunTrace: deferred(
		async () =>
			(await import("./kernel-runtime/child-run-reads")).readRunTraceRoute,
	),
	readRunEvents: deferred(
		async () =>
			(await import("./kernel-runtime/run-events-route")).readRunEventsRoute,
	),
	cancelRun: deferred(
		async () =>
			(await import("./kernel-runtime/run-steering-routes")).cancelRunRoute,
	),
	steerRun: deferred(
		async () =>
			(await import("./kernel-runtime/run-steering-routes")).steerRunRoute,
	),
	controlRunSteering: deferred(
		async () =>
			(await import("./kernel-runtime/run-steering-routes"))
				.controlRunSteeringRoute,
	),
	// THE Home approval surface: the caller supplies a homeRunId (never a raw
	// approval UUID) and a decision; the pending target is resolved FROM THE
	// RUN — a parked home_tool_write approval card or a proposed Home plan.
	respondApproval: deferred(
		async () =>
			(await import("./kernel-runtime/approval-response-route"))
				.respondApprovalRoute,
	),
	retryRun: deferred(
		async () => (await import("./kernel-runtime/retry-routes")).retryRunRoute,
	),
	retryDelegation: deferred(
		async () =>
			(await import("./kernel-runtime/retry-routes")).retryDelegationRoute,
	),
	enqueueMessage: deferred(
		async () =>
			(await import("./kernel-runtime/message-enqueue")).enqueueMessageRoute,
	),
	executeReadOnlyTool: deferred(
		async () =>
			(await import("./kernel-runtime/direct-read")).executeReadOnlyToolRoute,
	),
	listReadOnlyTools: deferred(
		async () =>
			(await import("./kernel-runtime/direct-read")).listReadOnlyToolsRoute,
	),
	readToolResult: deferred(
		async () =>
			(await import("./kernel-runtime/tool-results")).readToolResultRoute,
	),
	startGoalLoop: deferred(
		async () =>
			(await import("./kernel-runtime/execution-proposals")).startGoalLoopRoute,
	),
	proposeRepoCommit: deferred(
		async () =>
			(await import("./kernel-runtime/execution-proposals"))
				.proposeRepoCommitRoute,
	),
	proposeCodemodeExecute: deferred(
		async () =>
			(await import("./kernel-runtime/execution-proposals"))
				.proposeCodemodeExecuteRoute,
	),
});
