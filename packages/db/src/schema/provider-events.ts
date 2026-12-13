import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sqliteTable, text, index, integer } from "drizzle-orm/sqlite-core";
export const providerEventSubscriptions = sqliteTable(
	"provider_event_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		adapter: text("adapter", {
			enum: [
				"google_calendar",
				"microsoft_calendar",
				"mcp_events",
				"github_webhook",
				"gmail_inbox",
				"slack_channel",
			],
		}).notNull(),
		providerId: text("provider_id").notNull(),
		connectionInstanceId: text("connection_instance_id"),
		// The selected calendar, upstream event name, or repository owner/name.
		resourceKey: text("resource_key").notNull(),
		// mcp_events: the organization's connected upstream MCP app and its event filter.
		mcpAppId: text("mcp_app_id"),
		// Negotiated version of the last successful MCP event registration or poll.
		mcpProtocolVersion: text("mcp_protocol_version"),
		eventArguments: text("event_arguments", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		// Opaque upstream events/poll cursor; advanced only after events are queued.
		eventCursor: text("event_cursor"),
		// Wake budget per rolling hour; null keeps the platform default.
		maxWakesPerHour: integer("max_wakes_per_hour"),
		wakeWindowStartedAt: text("wake_window_started_at"),
		wakeWindowCount: integer("wake_window_count").notNull().default(0),
		connectionScope: text("connection_scope", { enum: ["tenant", "user"] })
			.notNull()
			.default("tenant"),
		personalOwnerUserId: text("personal_owner_user_id"),
		workspaceId: text("workspace_id"),
		workspaceResourceId: text("workspace_resource_id"),
		delegationId: text("delegation_id"),
		executionToolId: text("execution_tool_id"),
		resourceDelegationIds: text("resource_delegation_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		tediId: text("tedi_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: integer("skill_revision").notNull(),
		// Set instead of a skill (skillId "" and skillRevision 0): the trigger
		// wakes the tedi in this conversation.
		wakeConversationId: text("wake_conversation_id"),
		// Switch the trigger off after its first dispatched event.
		wakeOnce: integer("wake_once", { mode: "boolean" })
			.notNull()
			.default(false),
		deliveryMode: text("delivery_mode", { enum: ["push", "poll"] }).notNull(),
		status: text("status", {
			enum: ["registering", "active", "error", "disabled"],
		}).notNull(),
		expiresAt: text("expires_at"),
		nextReconcileAt: text("next_reconcile_at").notNull(),
		lastNotificationAt: text("last_notification_at"),
		lastDispatchAt: text("last_dispatch_at"),
		lastError: text("last_error"),
		leaseUntil: text("lease_until"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("provider_event_subscriptions_org_idx").on(t.organizationId),
		index("provider_event_subscriptions_due_idx").on(t.nextReconcileAt),
	],
);
// Callback capabilities are one-way hashes, not OAuth credentials.
export const providerEventChannels = sqliteTable(
	"provider_event_channels",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tokenHash: text("token_hash").notNull(),
		// Signed-webhook secrets, AES-GCM encrypted per organization.
		signingSecretCiphertext: text("signing_secret_ciphertext"),
		providerChannelId: text("provider_channel_id"),
		resourceId: text("resource_id"),
		status: text("status", {
			enum: ["pending", "active", "stopped"],
		}).notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("provider_event_channels_subscription_idx").on(t.subscriptionId),
	],
);
export const providerEventDeliveries = sqliteTable(
	"provider_event_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		subscriptionId: text("subscription_id").notNull(),
		// Event payloads start as `admitting` until the wake budget admits
		// them; the dispatcher only ever reads `pending`.
		status: text("status", {
			enum: ["admitting", "pending", "sent", "discarded"],
		}).notNull(),
		attempts: integer("attempts").notNull().default(0),
		// mcp_events: the received event, already wrapped as untrusted content.
		payload: text("payload", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		leaseUntil: text("lease_until"),
		createdAt: text("created_at").notNull(),
		sentAt: text("sent_at"),
	},
	(t) => [
		index("provider_event_deliveries_pending_idx").on(t.status, t.createdAt),
	],
);
export type ProviderEventSubscriptionRow =
	typeof providerEventSubscriptions.$inferSelect;
export type ProviderEventChannelRow = typeof providerEventChannels.$inferSelect;
