import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	WebPushPreferencesSchema,
	WebPushSubscriptionSchema,
} from "../schemas/web-push";

export const webPushContract = oc

	.errors(baseErrors)
	.router({
		getStatus: oc
			.route({
				description: "Read web push status for the signed-in person.",
				method: "GET",
				mcp: { tool: "get_web_push_status", scope: "mcp:apps.read" },
			})
			.input(z.object({}))
			.output(
				z.object({
					enabled: z.boolean(),
					publicKey: z.string().nullable(),
					preferences: WebPushPreferencesSchema,
				}),
			),
		subscribe: oc
			.route({
				description: "Register this browser’s web push subscription.",
				method: "POST",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(WebPushSubscriptionSchema)
			.output(z.object({ enabled: z.boolean() })),
		unsubscribe: oc
			.route({
				description: "Remove this browser’s web push subscription.",
				method: "DELETE",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.admin" },
			})
			.input(z.object({ endpoint: z.string().max(2048) }))
			.output(z.object({ ok: z.literal(true) })),
		setPreferences: oc
			.route({
				description:
					"Update the signed-in person’s web push notification preferences.",
				method: "PUT",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(WebPushPreferencesSchema)
			.output(WebPushPreferencesSchema),
		sendTest: oc
			.route({
				description:
					"Send a test web push notification to the signed-in person.",
				method: "POST",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(z.object({}))
			.output(z.object({ delivered: z.number().int().min(0) })),
		setVisibility: oc
			.route({
				description:
					"Report whether this web push client is currently visible.",
				method: "PUT",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				z.object({
					clientId: z.string().uuid(),
					conversationId: z.string().min(1).max(500).nullable(),
				}),
			)
			.output(z.object({ ok: z.literal(true) })),
	});
