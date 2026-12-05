import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	ProviderEventRegisterSchema,
	ProviderEventIdSchema,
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
			})
			.input(ProviderEventRegisterSchema)
			.output(ProviderEventStatusSchema),
		list: oc
			.route({
				method: "GET",
				path: "/subscriptions",
				summary: "List provider event subscriptions",
			})
			.input(z.object({}).strict())
			.output(z.array(ProviderEventStatusSchema)),
		get: oc
			.route({
				method: "GET",
				path: "/{id}",
				summary: "Inspect provider event subscription health",
			})
			.input(ProviderEventIdSchema)
			.output(ProviderEventStatusSchema),
		disable: oc
			.route({
				method: "POST",
				path: "/{id}/disable",
				summary: "Disable and unsubscribe provider event delivery",
			})
			.input(ProviderEventIdSchema)
			.output(ProviderEventStatusSchema),
		reconcile: oc
			.route({
				method: "POST",
				path: "/{id}/reconcile",
				summary: "Queue a selected-calendar reconciliation",
			})
			.input(ProviderEventIdSchema)
			.output(z.object({ queued: z.boolean() })),
	});
