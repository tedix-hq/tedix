import { getTurnMemoryRoute } from "./cognitive-runtime/turn-memory";
import { rankSkillsRoute } from "./cognitive-runtime/jev-skills";
import { rankDiscoveryRoute } from "./cognitive-runtime/jev-discovery";
/**
 * cognitive-runtime router composition.
 * Capability handlers and shared policy live in ./cognitive-runtime/.
 */
import {
	approveRoute,
	listApprovalsRoute,
} from "./cognitive-runtime/approvals";
import { enqueueMessageRoute } from "./cognitive-runtime/enqueue-message";
import { stopRunRoute } from "./cognitive-runtime/stop-run";
import {
	listConversationsRoute,
	readMessagesRoute,
} from "./cognitive-runtime/conversations";
import { getStatusRoute, getStabilityRoute } from "./cognitive-runtime/status";
import { listEventsRoute, recordEventRoute } from "./cognitive-runtime/events";
import {
	listArtifactsRoute,
	recordArtifactRoute,
	getArtifactRoute,
	createArtifactShareLinkRoute,
} from "./cognitive-runtime/artifacts";
import { emitAutomationEventRoute } from "./cognitive-runtime/automation-events";
import {
	writeDispatchIdempotencyRoute,
	patchDispatchIdempotencyRoute,
} from "./cognitive-runtime/dispatch-idempotency";
import { cognitiveRuntimeOs } from "./cognitive-runtime/events-policy";
import {
	approveArtifactReleaseRoute,
	createRedactedArtifactRevisionRoute,
	getArtifactReleaseReviewRoute,
	revokeArtifactReleaseRoute,
} from "./cognitive-runtime/artifact-releases";

export const cognitiveRuntimeContractRouter = cognitiveRuntimeOs.router({
	getTurnMemory: getTurnMemoryRoute,
	rankDiscovery: rankDiscoveryRoute,
	rankSkills: rankSkillsRoute,
	listConversations: listConversationsRoute,
	readMessages: readMessagesRoute,
	// Async dispatch path — returns quickly and lets the runtime turn complete
	// out-of-band. The runtime-assigned runId is correlated to the caller-minted
	// idempotencyKey via the
	// chat_dispatch_idempotency table when the first runtime event lands.
	enqueueMessage: enqueueMessageRoute,
	listApprovals: listApprovalsRoute,
	stopRun: stopRunRoute,
	approve: approveRoute,
	getStatus: getStatusRoute,
	getStability: getStabilityRoute,
	listEvents: listEventsRoute,
	recordEvent: recordEventRoute,
	listArtifacts: listArtifactsRoute,
	recordArtifact: recordArtifactRoute,
	getArtifact: getArtifactRoute,
	createArtifactShareLink: createArtifactShareLinkRoute,
	createRedactedArtifactRevision: createRedactedArtifactRevisionRoute,
	getArtifactReleaseReview: getArtifactReleaseReviewRoute,
	approveArtifactRelease: approveArtifactReleaseRoute,
	revokeArtifactRelease: revokeArtifactReleaseRoute,
	emitAutomationEvent: emitAutomationEventRoute,
	// Internal — service-binding only. Upserts a chat dispatch idempotency
	// mapping before the runId is known.
	writeDispatchIdempotency: writeDispatchIdempotencyRoute,
	// Internal — service-binding only. Fills in the runId for the oldest
	// queued mapping for (tediId, conversationId) that has no runId yet.
	// Bounded to a 5-minute lookback to avoid binding stale mappings.
	patchDispatchIdempotency: patchDispatchIdempotencyRoute,
});
