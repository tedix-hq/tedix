import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	PollMachineCommandEndedInputSchema,
	PollMachineCommandEndedResultSchema,
	PollHomeRunFinishedInputSchema,
	PollHomeRunFinishedResultSchema,
	ClaimDueMcpEventWebhooksInputSchema,
	ClaimDueMcpEventWebhooksResultSchema,
	DeleteMcpEventWebhookSubscriptionInputSchema,
	DeleteMcpEventWebhookSubscriptionResultSchema,
	PollWorkInteractionResponsesInputSchema,
	PollWorkInteractionResponsesResultSchema,
	PollWorkCommentsInputSchema,
	PollWorkCommentsResultSchema,
	PollWorkInteractionRequestsInputSchema,
	PollWorkInteractionRequestsResultSchema,
	PollFailedSkillRunsInputSchema,
	PollFailedSkillRunsResultSchema,
	PollWorkApprovalRequestsInputSchema,
	PollWorkApprovalRequestsResultSchema,
	PollWorkStateChangesInputSchema,
	PollWorkStateChangesResultSchema,
	ListUpstreamProviderEventsInputSchema,
	ListUpstreamProviderEventsResultSchema,
	PollUpstreamProviderEventsInputSchema,
	PollUpstreamProviderEventsResultSchema,
	PollWorkLifecycleEventsInputSchema,
	PollWorkLifecycleEventsResultSchema,
	RecordMcpEventWebhookDeliveryInputSchema,
	RecordMcpEventWebhookDeliveryResultSchema,
	UpsertMcpEventWebhookSubscriptionInputSchema,
	UpsertMcpEventWebhookSubscriptionResultSchema,
} from "../schemas/mcp-events";

/** Org-scoped ledger feeds served to the MCP Worker's `events/poll`. */
export const mcpEventsContract = oc
	.route({ tags: ["mcp-events"], prefix: "/mcp-events" })
	.errors(baseErrors)
	.router({
		pollMachineCommandEnded: oc
			.route({
				method: "POST",
				path: "/machine-command/poll",
				summary:
					"Poll completion of one background command from Workspace chat",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(PollMachineCommandEndedInputSchema)
			.output(PollMachineCommandEndedResultSchema),
		pollHomeRunFinished: oc
			.route({
				method: "POST",
				path: "/home-runs/poll",
				summary: "Poll visible Home run completion and input requests",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(PollHomeRunFinishedInputSchema)
			.output(PollHomeRunFinishedResultSchema),
		pollWorkStateChanges: oc
			.route({
				method: "POST",
				path: "/work-state-changes/poll",
				summary: "Poll Work Item state changes after a ledger cursor",
				mcp: { hidden: true, retired: true, scope: "mcp:work.read" },
			})
			.input(PollWorkStateChangesInputSchema)
			.output(PollWorkStateChangesResultSchema),
		pollWorkLifecycleEvents: oc
			.route({
				method: "POST",
				path: "/work-lifecycle-events/poll",
				summary:
					"Poll Work Items created, assigned or closed after a ledger cursor",
				mcp: { scope: "mcp:work.read" },
			})
			.input(PollWorkLifecycleEventsInputSchema)
			.output(PollWorkLifecycleEventsResultSchema),
		pollWorkApprovalRequests: oc
			.route({
				method: "POST",
				path: "/work-approval-requests/poll",
				summary: "Poll Work approval requests after a keyset cursor",
				mcp: { scope: "mcp:work.read" },
			})
			.input(PollWorkApprovalRequestsInputSchema)
			.output(PollWorkApprovalRequestsResultSchema),
		pollWorkComments: oc
			.route({
				method: "POST",
				path: "/work-comments/poll",
				summary: "Poll Work comments after a keyset cursor",
				mcp: { scope: "mcp:work.read" },
			})
			.input(PollWorkCommentsInputSchema)
			.output(PollWorkCommentsResultSchema),
		pollWorkInteractionRequests: oc
			.route({
				method: "POST",
				path: "/work-interaction-requests/poll",
				summary: "Poll Work requests (interactions) after a keyset cursor",
				mcp: { scope: "mcp:work.read" },
			})
			.input(PollWorkInteractionRequestsInputSchema)
			.output(PollWorkInteractionRequestsResultSchema),
		pollWorkInteractionResponses: oc
			.route({
				method: "POST",
				path: "/work-interaction-responses/poll",
				summary:
					"Poll Work request (interaction) responses after a keyset cursor",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(PollWorkInteractionResponsesInputSchema)
			.output(PollWorkInteractionResponsesResultSchema),
		pollFailedSkillRuns: oc
			.route({
				method: "POST",
				path: "/failed-skill-runs/poll",
				summary: "Poll failed skill workflow runs after a keyset cursor",
				mcp: { scope: "mcp:skills.read" },
			})
			.input(PollFailedSkillRunsInputSchema)
			.output(PollFailedSkillRunsResultSchema),
		listUpstreamProviderEvents: oc
			.route({
				method: "POST",
				path: "/upstream-provider-events/list",
				summary:
					"List upstream event types the caller's consumer grants expose",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(ListUpstreamProviderEventsInputSchema)
			.output(ListUpstreamProviderEventsResultSchema),
		pollUpstreamProviderEvents: oc
			.route({
				method: "POST",
				path: "/upstream-provider-events/poll",
				summary:
					"Poll re-exposed upstream provider events after a keyset cursor",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(PollUpstreamProviderEventsInputSchema)
			.output(PollUpstreamProviderEventsResultSchema),
		upsertWebhookSubscription: oc
			.route({
				method: "POST",
				path: "/webhook-subscriptions/upsert",
				summary: "Create or renew the caller's event webhook subscription",
				// SEP-3415 webhook leases: written only by the MCP edge's `events/subscribe` (which seals the credential) and read only by its service-bound deliverer.
				mcp: { audience: "service", hidden: true },
			})
			.input(UpsertMcpEventWebhookSubscriptionInputSchema)
			.output(UpsertMcpEventWebhookSubscriptionResultSchema),
		deleteWebhookSubscription: oc
			.route({
				method: "POST",
				path: "/webhook-subscriptions/delete",
				summary: "Delete the caller's event webhook subscription",
				// SEP-3415 webhook leases: written only by the MCP edge's `events/subscribe` (which seals the credential) and read only by its service-bound deliverer.
				mcp: { audience: "service", hidden: true },
			})
			.input(DeleteMcpEventWebhookSubscriptionInputSchema)
			.output(DeleteMcpEventWebhookSubscriptionResultSchema),
		claimDueWebhookSubscriptions: oc
			.route({
				method: "POST",
				path: "/webhook-subscriptions/claim-due",
				summary: "Claim due event webhook subscriptions (service binding)",
				// SEP-3415 webhook leases: written only by the MCP edge's `events/subscribe` (which seals the credential) and read only by its service-bound deliverer.
				mcp: { audience: "service", hidden: true },
			})
			.input(ClaimDueMcpEventWebhooksInputSchema)
			.output(ClaimDueMcpEventWebhooksResultSchema),
		recordWebhookDelivery: oc
			.route({
				method: "POST",
				path: "/webhook-subscriptions/record-delivery",
				summary: "Record one event webhook delivery pass (service binding)",
				// SEP-3415 webhook leases: written only by the MCP edge's `events/subscribe` (which seals the credential) and read only by its service-bound deliverer.
				mcp: { audience: "service", hidden: true },
			})
			.input(RecordMcpEventWebhookDeliveryInputSchema)
			.output(RecordMcpEventWebhookDeliveryResultSchema),
	});
