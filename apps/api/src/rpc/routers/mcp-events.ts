import { eventsOs } from "./mcp-event-authorization";
import {
	listUpstreamProviderEventsProcedure,
	pollUpstreamProviderEventsProcedure,
} from "./mcp-event-provider-stream";
import {
	pollFailedSkillRunsProcedure,
	pollHomeRunFinishedProcedure,
	pollMachineCommandEndedProcedure,
} from "./mcp-event-run-stream";
import {
	claimDueWebhookSubscriptionsProcedure,
	deleteWebhookSubscriptionProcedure,
	recordWebhookDeliveryProcedure,
	upsertWebhookSubscriptionProcedure,
} from "./mcp-event-webhook-subscriptions";
import {
	pollWorkApprovalRequestsProcedure,
	pollWorkCommentsProcedure,
	pollWorkInteractionRequestsProcedure,
	pollWorkInteractionResponsesProcedure,
	pollWorkLifecycleEventsProcedure,
	pollWorkStateChangesProcedure,
} from "./mcp-event-work-stream";

/** The MCP Worker's SEP-3415 event feeds read canonical records so cursors survive deploys. */
export const mcpEventsContractRouter = eventsOs.router({
	pollMachineCommandEnded: pollMachineCommandEndedProcedure,
	pollHomeRunFinished: pollHomeRunFinishedProcedure,
	pollWorkStateChanges: pollWorkStateChangesProcedure,
	pollWorkLifecycleEvents: pollWorkLifecycleEventsProcedure,
	pollWorkApprovalRequests: pollWorkApprovalRequestsProcedure,
	pollWorkComments: pollWorkCommentsProcedure,
	pollWorkInteractionRequests: pollWorkInteractionRequestsProcedure,
	pollWorkInteractionResponses: pollWorkInteractionResponsesProcedure,
	pollFailedSkillRuns: pollFailedSkillRunsProcedure,
	listUpstreamProviderEvents: listUpstreamProviderEventsProcedure,
	pollUpstreamProviderEvents: pollUpstreamProviderEventsProcedure,
	upsertWebhookSubscription: upsertWebhookSubscriptionProcedure,
	deleteWebhookSubscription: deleteWebhookSubscriptionProcedure,
	claimDueWebhookSubscriptions: claimDueWebhookSubscriptionsProcedure,
	recordWebhookDelivery: recordWebhookDeliveryProcedure,
});
