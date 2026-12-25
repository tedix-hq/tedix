import { JsonValueSchema } from "./common";
import * as z from "zod";
export const ProviderEventAdapterSchema = z.enum([
	"google_calendar",
	"microsoft_calendar",
	"mcp_events",
	"github_webhook",
	"gmail_inbox",
	"slack_channel",
]);
export function isNativeProviderPoll(adapter: string) {
	return adapter === "gmail_inbox" || adapter === "slack_channel";
}
export const MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR = 12;
/** Wake ceiling for an event trigger a tedi installs without an admin. */
export const MAX_SCOPED_MCP_EVENT_WAKES_PER_HOUR = 30;
// Stored alongside the provider arguments, but never passed upstream.
export const FOLLOW_UNTIL_ARGUMENT = "$tedix.followUntil";
export const FollowUntilSchema = z.strictObject({
	field: z.string().min(1).max(100),
	equals: z.string().min(1).max(200),
});
const ProviderEventArgumentsSchema = z
	.record(z.string(), JsonValueSchema)
	.refine(
		(args) => !Object.hasOwn(args, FOLLOW_UNTIL_ARGUMENT),
		"Reserved event argument",
	);

/** Draft SEP-3415 events of one connected upstream MCP app. */
export const McpEventsSubscriptionSchema = z
	.object({
		// The organization-owned app whose upstream MCP endpoint emits the event.
		appId: z.uuid(),
		eventName: z
			.string()
			.min(1)
			.max(200)
			.regex(/^[A-Za-z0-9._:/-]+$/),
		arguments: ProviderEventArgumentsSchema.default({}),
		maxWakesPerHour: z
			.number()
			.int()
			.min(1)
			.max(120)
			.default(MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR),
	})
	.strict();
export const GithubWebhookResourceKeySchema = z
	.string()
	.regex(/^(?!\.{1,2}\/)(?!.*\/\.{1,2}$)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const SlackChannelIdSchema = z.string().regex(/^[CG][A-Z0-9]+$/);
const eventTriggerTarget = {
	tediId: z.uuid(),
	skillId: z.uuid(),
	skillRevision: z.number().int().positive(),
	connectionInstanceId: z.uuid(),
};
export const CreateTediEventTriggerSchema = z
	.discriminatedUnion("event", [
		z.strictObject({
			...eventTriggerTarget,
			event: z.literal("pull_request_opened"),
			providerId: z.enum(["github", "github-pat-key"]),
			repository: GithubWebhookResourceKeySchema.max(1024),
		}),
		z.strictObject({
			...eventTriggerTarget,
			event: z.literal("new_email"),
		}),
		z.strictObject({
			...eventTriggerTarget,
			event: z.literal("new_channel_message"),
			channelId: SlackChannelIdSchema.max(1024),
		}),
		z.strictObject({
			tediId: eventTriggerTarget.tediId,
			// Omitted: the organization's only account of providerId.
			connectionInstanceId: eventTriggerTarget.connectionInstanceId.optional(),
			// Wake either an active workflow skill or the tedi in one conversation.
			skillId: eventTriggerTarget.skillId.optional(),
			skillRevision: eventTriggerTarget.skillRevision.optional(),
			conversationId: z.string().min(1).max(300).optional(),
			/** Switch the trigger off after its first delivered event. */
			once: z.boolean().default(false),
			/** Finish after an exact string match on a field of the stream event data. */
			followUntil: FollowUntilSchema.optional(),
			event: z.literal("mcp_event"),
			providerId: z.string().min(1).max(200),
			// Omitted: the organization's only app connected through providerId.
			appId: McpEventsSubscriptionSchema.shape.appId.optional(),
			eventName: McpEventsSubscriptionSchema.shape.eventName,
			// A tedi may only follow named resources (threads, runs, projects), never
			// an upstream-wide feed: at least one argument must select something.
			arguments: ProviderEventArgumentsSchema.refine(
				(args) =>
					Object.values(args).some((value) =>
						Array.isArray(value)
							? value.length > 0
							: typeof value === "string" && value.length > 0,
					),
				"Name the threads, runs or other resources this trigger follows",
			),
			deliveryMode: z.enum(["push", "poll"]).default("poll"),
			maxWakesPerHour: z
				.number()
				.int()
				.min(1)
				.max(MAX_SCOPED_MCP_EVENT_WAKES_PER_HOUR)
				.default(MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR),
		}),
	])
	.superRefine((input, ctx) => {
		if (input.event !== "mcp_event") return;
		// Neither names the conversation the tedi is answering in.
		const skill =
			input.skillId !== undefined || input.skillRevision !== undefined;
		if (input.followUntil && (skill || input.once))
			ctx.addIssue({
				code: "custom",
				path: ["followUntil"],
				message:
					"Following a run to completion requires a conversation trigger without once",
			});
		if (
			skill &&
			(input.skillId === undefined ||
				input.skillRevision === undefined ||
				input.conversationId !== undefined)
		)
			ctx.addIssue({
				code: "custom",
				message:
					"Name either skillId with skillRevision or a conversationId to wake",
			});
	});
export const GithubWebhookSubscriptionSchema = z
	.object({
		events: z
			.array(
				z
					.string()
					.regex(/^[a-z_]+$/)
					.max(100),
			)
			.min(1)
			.max(30),
		pullRequestOpenedOnly: z.boolean().optional(),
		maxWakesPerHour: z.number().int().min(1).max(120).default(12),
	})
	.strict();
export const PersonalSubscriptionBindingSchema = z
	.object({
		workspaceId: z.uuid(),
		resourceId: z.uuid(),
		delegationId: z.uuid(),
		toolId: z.string().min(1).max(200),
	})
	.strict();
export const ProviderEventRegisterSchema = z
	.object({
		adapter: ProviderEventAdapterSchema,
		providerId: z.string().min(1).max(200),
		connectionInstanceId: z.uuid(),
		// Calendar id or repository owner/name; MCP events use mcpEvents.eventName.
		resourceKey: z.string().min(1).max(1024).optional(),
		mcpEvents: McpEventsSubscriptionSchema.optional(),
		githubWebhook: GithubWebhookSubscriptionSchema.optional(),
		connectionScope: z.enum(["tenant", "user"]).default("tenant"),
		personalDelegation: PersonalSubscriptionBindingSchema.optional(),
		resourceDelegationIds: z.array(z.uuid()).max(20).optional(),
		tediId: z.uuid(),
		skillId: z.uuid().optional(),
		skillRevision: z.number().int().positive().optional(),
		// MCP events only: wake the tedi in this conversation instead of a skill.
		wakeConversationId: z.string().min(1).max(300).optional(),
		wakeOnce: z.boolean().optional(),
		// A provider may deny push subscriptions to shared calendars. Polling is explicit.
		deliveryMode: z.enum(["push", "poll"]).default("push"),
	})
	.strict()
	.superRefine((input, ctx) => {
		const skill =
			input.skillId !== undefined && input.skillRevision !== undefined;
		if (skill === (input.wakeConversationId !== undefined))
			ctx.addIssue({
				code: "custom",
				message:
					"Name either skillId with skillRevision or a wakeConversationId",
				path: ["skillId"],
			});
		if (
			input.wakeConversationId !== undefined &&
			input.adapter !== "mcp_events"
		)
			ctx.addIssue({
				code: "custom",
				message: "Only MCP event subscriptions can wake a conversation",
				path: ["wakeConversationId"],
			});
		if (input.adapter === "mcp_events") {
			if (!input.mcpEvents)
				ctx.addIssue({
					code: "custom",
					message: "MCP event subscriptions name an app and event",
					path: ["mcpEvents"],
				});
			if (input.resourceKey !== undefined)
				ctx.addIssue({
					code: "custom",
					message: "Use mcpEvents.eventName as the resource key",
					path: ["resourceKey"],
				});
			if (input.connectionScope !== "tenant")
				ctx.addIssue({
					code: "custom",
					message: "MCP event subscriptions use an organization connection",
					path: ["connectionScope"],
				});
		} else {
			if (!input.resourceKey)
				ctx.addIssue({
					code: "custom",
					message: "Provider subscriptions require a resource key",
					path: ["resourceKey"],
				});
			if (input.mcpEvents)
				ctx.addIssue({
					code: "custom",
					message: "Only mcp_events subscriptions take MCP event settings",
					path: ["mcpEvents"],
				});
		}
		if (input.adapter === "github_webhook") {
			if (
				!input.githubWebhook ||
				!GithubWebhookResourceKeySchema.safeParse(input.resourceKey).success
			)
				ctx.addIssue({
					code: "custom",
					message:
						"GitHub webhooks require owner/repository and event settings",
					path: ["githubWebhook"],
				});
			if (input.deliveryMode !== "push" || input.connectionScope !== "tenant")
				ctx.addIssue({
					code: "custom",
					message:
						"GitHub webhooks use push delivery and an organization connection",
					path: ["deliveryMode"],
				});
			if (
				input.githubWebhook?.pullRequestOpenedOnly &&
				(input.githubWebhook.events.length !== 1 ||
					input.githubWebhook.events[0] !== "pull_request" ||
					!["github", "github-pat-key"].includes(input.providerId))
			)
				ctx.addIssue({
					code: "custom",
					message:
						"Use a GitHub connection and only the pull_request event for newly opened pull requests",
					path: ["githubWebhook", "events"],
				});
		} else if (input.githubWebhook) {
			ctx.addIssue({
				code: "custom",
				message: "Only GitHub webhooks take GitHub settings",
				path: ["githubWebhook"],
			});
		}

		if (isNativeProviderPoll(input.adapter)) {
			const validResource =
				input.adapter === "gmail_inbox"
					? input.providerId === "google-gmail" && input.resourceKey === "INBOX"
					: input.providerId === "slack" &&
						SlackChannelIdSchema.safeParse(input.resourceKey).success;
			if (!validResource)
				ctx.addIssue({
					code: "custom",
					message: "Choose the Gmail INBOX or an exact Slack channel ID",
					path: ["resourceKey"],
				});
			if (input.deliveryMode !== "poll" || input.connectionScope !== "tenant")
				ctx.addIssue({
					code: "custom",
					message: "Gmail and Slack triggers poll an organization account",
					path: ["deliveryMode"],
				});
		}

		if (input.connectionScope === "user" && !input.personalDelegation)
			ctx.addIssue({
				code: "custom",
				message: "Personal subscriptions require exact owner consent",
				path: ["personalDelegation"],
			});
		if (
			input.connectionScope === "tenant" &&
			(input.personalDelegation || input.resourceDelegationIds?.length)
		)
			ctx.addIssue({
				code: "custom",
				message: "Personal consent is not an organization connection",
				path: ["personalDelegation"],
			});
	});
export const ProviderEventIdSchema = z.object({ id: z.uuid() }).strict();
export const ProviderEventStatusSchema = z.object({
	id: z.uuid(),
	organizationId: z.string(),
	adapter: ProviderEventAdapterSchema,
	providerId: z.string(),
	connectionInstanceId: z.string().nullable(),
	resourceKey: z.string(),
	pullRequestOpenedOnly: z.boolean().optional(),
	mcpAppId: z.string().nullable(),
	// mcp_events: the stored event filter, so a creator can confirm it. Left out
	// (eventArgumentsTruncated true) when larger than the readback bound.
	eventArguments: z.record(z.string(), JsonValueSchema).optional(),
	eventArgumentsTruncated: z.boolean().optional(),
	maxWakesPerHour: z.number().int().nullable(),
	wakeWindowStartedAt: z.string().nullable(),
	wakeWindowCount: z.number().int(),
	connectionScope: z.enum(["tenant", "user"]),
	personalOwnerUserId: z.string().nullable(),
	workspaceId: z.string().nullable(),
	workspaceResourceId: z.string().nullable(),
	delegationId: z.string().nullable(),
	executionToolId: z.string().nullable(),
	resourceDelegationIds: z.array(z.string()),
	tediId: z.string(),
	// "" and 0 when the trigger wakes a conversation instead of a skill.
	skillId: z.string(),
	skillRevision: z.number().int().nonnegative(),
	wakeConversationId: z.string().nullable().optional(),
	wakeOnce: z.boolean().optional(),
	followUntil: FollowUntilSchema.optional(),
	deliveryMode: z.enum(["push", "poll"]),
	status: z.enum(["registering", "active", "error", "disabled"]),
	expiresAt: z.string().nullable(),
	nextReconcileAt: z.string(),
	lastNotificationAt: z.string().nullable(),
	lastDispatchAt: z.string().nullable(),
	lastError: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type ProviderEventRegister = z.infer<typeof ProviderEventRegisterSchema>;

export const ProviderEventSourceSchema = z
	.object({ providerId: z.string().min(1).max(200) })
	.strict();
/** An admin's choice of the tedi that hears about every occurrence of one event. */
export const FollowProviderEventSchema = z
	.object({
		providerId: ProviderEventSourceSchema.shape.providerId,
		connectionInstanceId: z.uuid(),
		eventName: McpEventsSubscriptionSchema.shape.eventName,
		tediId: z.uuid(),
	})
	.strict();
export type FollowProviderEvent = z.infer<typeof FollowProviderEventSchema>;

/**
 * A live trigger that follows every occurrence of one event. A trigger for
 * named threads, one that switches itself off, or one limited to a run is
 * somebody's own watch, not the organization's follower.
 */
export function followsEveryEvent(
	trigger: Pick<
		z.infer<typeof ProviderEventStatusSchema>,
		| "adapter"
		| "providerId"
		| "resourceKey"
		| "status"
		| "eventArguments"
		| "eventArgumentsTruncated"
		| "followUntil"
		| "wakeOnce"
	>,
	providerId: string,
	eventName: string,
): boolean {
	return (
		trigger.adapter === "mcp_events" &&
		trigger.providerId === providerId &&
		trigger.resourceKey === eventName &&
		trigger.status !== "disabled" &&
		!trigger.wakeOnce &&
		!trigger.followUntil &&
		!trigger.eventArgumentsTruncated &&
		Object.keys(trigger.eventArguments ?? {}).length === 0
	);
}
