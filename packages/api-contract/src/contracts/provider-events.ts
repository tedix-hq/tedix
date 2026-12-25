import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	FollowProviderEventSchema,
	ProviderEventRegisterSchema,
	ProviderEventIdSchema,
	ProviderEventSourceSchema,
	ProviderEventStatusSchema,
} from "../schemas/provider-events";
export const providerEventsContract = oc
	.route({ tags: ["provider-events"], prefix: "/provider-events" })
	.errors(baseErrors)
	.router({
		register: oc
			.route({
				method: "POST",
				path: "/subscriptions",
				summary: "Run a tedi skill when an external event happens",
				description:
					"Use the exact connected organization account and an active workflow skill owned by the tedi. For a newly opened GitHub pull request, use github_webhook, the owner/repository resource key, events [pull_request] and pullRequestOpenedOnly true. For new Gmail inbox mail, use gmail_inbox with resourceKey INBOX and deliveryMode poll. For new Slack channel messages, use slack_channel with the channel ID and deliveryMode poll. A trigger is ready when the returned status is active.",
				mcp: {
					tool: "register_provider_event_subscription",
					kind: "destructive",
					scope: "mcp:settings.admin",
				},
			})
			.input(ProviderEventRegisterSchema)
			.output(ProviderEventStatusSchema),
		prepareSource: oc
			.route({
				method: "POST",
				path: "/sources",
				summary: "Prepare a connected MCP server to send events",
				// Needs a signed-in admin; agents use register.
				mcp: { hidden: true },
			})
			.input(ProviderEventSourceSchema)
			.output(z.object({ appId: z.string() })),
		follow: oc
			.route({
				method: "POST",
				path: "/followers",
				summary: "Choose the tedi that follows every occurrence of an event",
				mcp: { hidden: true },
			})
			.input(FollowProviderEventSchema)
			.output(ProviderEventStatusSchema),
		list: oc
			.route({
				method: "GET",
				path: "/subscriptions",
				summary: "List provider event subscriptions",
				mcp: {
					tool: "list_provider_event_subscriptions",
					kind: "read",
					scope: "mcp:settings.write",
				},
			})
			.input(z.object({}).strict())
			.output(z.array(ProviderEventStatusSchema)),
		get: oc
			.route({
				method: "GET",
				path: "/{id}",
				summary: "Inspect provider event subscription health",
				mcp: {
					tool: "get_provider_event_subscription",
					kind: "read",
					scope: "mcp:settings.write",
				},
			})
			.input(ProviderEventIdSchema)
			.output(ProviderEventStatusSchema),
		disable: oc
			.route({
				method: "POST",
				path: "/{id}/disable",
				summary: "Disable and unsubscribe provider event delivery",
				mcp: {
					tool: "disable_provider_event_subscription",
					kind: "destructive",
					scope: "mcp:settings.admin",
				},
			})
			.input(ProviderEventIdSchema)
			.output(ProviderEventStatusSchema),
		reconcile: oc
			.route({
				method: "POST",
				path: "/{id}/reconcile",
				summary: "Queue a selected-calendar reconciliation",
				mcp: {
					tool: "reconcile_provider_event_subscription",
					kind: "destructive",
					scope: "mcp:settings.admin",
				},
			})
			.input(ProviderEventIdSchema)
			.output(z.object({ queued: z.boolean() })),
	});
