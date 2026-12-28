/** Model routing, provider execution and provider events. */
import type {
	providerEventChannels as d1ProviderEventChannels,
	providerEventDeliveries as d1ProviderEventDeliveries,
	providerEventSubscriptions as d1ProviderEventSubscriptions,
} from "../../schema/provider-events";
import type { providerExecutionAttempts as d1ProviderExecutionAttempts } from "../../schema/provider-executions";
import type { providerInstallations as d1ProviderInstallations } from "../../schema/provider-installations";
import type {
	RoutingCalibrationAdjustmentRow,
	routingOutcomeSnapshots as d1RoutingOutcomeSnapshots,
} from "../../schema/routing-mode";
import { apps, organizations } from "./access";
import { apiKeys } from "./connections";
import {
	providerExecutionTransportConstraint,
	providerExecutionTransportMatches,
} from "../provider-execution-transport-check";
import { tedis } from "./tedis";
import { osWorkspaces } from "./workspaces";
import type {
	RoutingDecisionDetail,
	RoutingMode,
	RoutingModeScope,
	RoutingModeSource,
} from "@tedix/api-contract/schemas/routing-mode";
import type {
	RoutingProfilePatch,
	RoutingProfileScope,
} from "@tedix/api-contract/schemas/routing-profile";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const providerExecutionAttempts = pgTable(
	"provider_execution_attempts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id"),
		tediId: text("tedi_id"),
		source: text("source").notNull(),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		traceId: text("trace_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		settlementMode: text("settlement_mode")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["settlementMode"]
				>
			>()
			.notNull(),
		billingReservationId: text("billing_reservation_id"),
		provider: text("provider")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["provider"]
				>
			>()
			.notNull(),
		requestModel: text("request_model").notNull(),
		gatewayAccountId: text("gateway_account_id"),
		gatewayId: text("gateway_id"),
		transportKind: text("transport_kind")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["transportKind"]
				>
			>()
			.notNull(),
		apiKind: text("api_kind")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["apiKind"]
				>
			>()
			.notNull(),
		providerResource: text("provider_resource"),
		providerOrigin: text("provider_origin"),
		deployment: text("deployment"),
		deploymentScope: text("deployment_scope").notNull(),
		authorizedAt: text("authorized_at").notNull(),
		sendBefore: text("send_before").notNull(),
		origin:
			jsonb("origin").$type<
				NonNullable<(typeof d1ProviderExecutionAttempts.$inferSelect)["origin"]>
			>(),
		originHash: text("origin_hash"),
		policy:
			jsonb("policy").$type<
				NonNullable<(typeof d1ProviderExecutionAttempts.$inferSelect)["policy"]>
			>(),
		policyHash: text("policy_hash"),
		modelRouteRevisionId: text("model_route_revision_id"),
		providerKeyId: text("provider_key_id"),
		embeddedAttribution: jsonb("embedded_attribution").$type<
			NonNullable<
				(typeof d1ProviderExecutionAttempts.$inferSelect)["embeddedAttribution"]
			>
		>(),
	},
	(t) => [
		uniqueIndex("uniq_provider_execution_admission").on(
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_provider_execution_authorized").on(
			t.authorizedAt,
			t.billingReservationId,
		),
		index("idx_provider_execution_org_external")
			.on(t.organizationId, t.provider)
			.where(sql`${t.settlementMode} = 'external'`),
		check(
			providerExecutionTransportConstraint,
			sql.raw(providerExecutionTransportMatches),
		),
	],
);
export const providerInstallations = pgTable(
	"provider_installations",
	{
		id: text("id").primaryKey(),
		providerOrganizationId: text("provider_organization_id").notNull(),
		providerAppId: text("provider_app_id").notNull(),
		providerApiKeyId: text("provider_api_key_id").notNull(),
		externalTenantId: text("external_tenant_id").notNull(),
		customerOrganizationId: text("customer_organization_id").notNull(),
		primaryWorkspaceId: text("primary_workspace_id").notNull(),
		primaryTediId: text("primary_tedi_id").notNull(),
		allowedOrigin: text("allowed_origin").notNull(),
		hostTenantArgument: text("host_tenant_argument").notNull(),
		hostTenantNamespace: text("host_tenant_namespace").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderInstallations.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		provisionedBy: text("provisioned_by").notNull(),
		companyProfile:
			jsonb("company_profile").$type<
				NonNullable<
					(typeof d1ProviderInstallations.$inferSelect)["companyProfile"]
				>
			>(),
		provenance:
			jsonb("provenance").$type<
				NonNullable<(typeof d1ProviderInstallations.$inferSelect)["provenance"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		pausedAt: text("paused_at"),
	},
	(t) => [
		uniqueIndex("uniq_provider_installation_tenant").on(
			t.providerOrganizationId,
			t.providerAppId,
			t.externalTenantId,
		),
		uniqueIndex("uniq_provider_installation_credential_tenant").on(
			t.providerApiKeyId,
			t.externalTenantId,
		),
		index("idx_provider_installation_customer").on(t.customerOrganizationId),
		index("idx_provider_installation_tedi").on(t.primaryTediId),
		index("idx_provider_installation_org_updated_id").on(
			t.providerOrganizationId,
			t.updatedAt,
			t.id,
		),
		foreignKey({
			name: "provider_installations_provider_organization_id_organizations_i",
			columns: [t.providerOrganizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_provider_app_id_apps_id_fk",
			columns: [t.providerAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_provider_api_key_id_api_keys_id_fk",
			columns: [t.providerApiKeyId],
			foreignColumns: [apiKeys.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_customer_organization_id_organizations_i",
			columns: [t.customerOrganizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_primary_workspace_id_os_workspaces_id_fk",
			columns: [t.primaryWorkspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_primary_tedi_id_tedis_id_fk",
			columns: [t.primaryTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const providerModelRateVersions = pgTable(
	"provider_model_rate_versions",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		modelId: text("model_id").notNull(),
		deploymentScope: text("deployment_scope").notNull(),
		inputTokenMin: bigint("input_token_min", { mode: "number" })
			.notNull()
			.default(0),
		inputTokenMax: bigint("input_token_max", { mode: "number" }),
		effectiveFrom: text("effective_from").notNull(),
		inputMicrousdPerMillion: bigint("input_microusd_per_million", {
			mode: "number",
		}).notNull(),
		outputMicrousdPerMillion: bigint("output_microusd_per_million", {
			mode: "number",
		}).notNull(),
		cacheReadMicrousdPerMillion: bigint("cache_read_microusd_per_million", {
			mode: "number",
		}).notNull(),
		cacheWriteMicrousdPerMillion: bigint("cache_write_microusd_per_million", {
			mode: "number",
		}).notNull(),
		currency: text("currency").$type<"USD">().notNull(),
		evidenceUri: text("evidence_uri").notNull(),
		evidenceDigest: text("evidence_digest").notNull(),
		verifiedAt: text("verified_at").notNull(),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by").notNull(),
		changeReason: text("change_reason").notNull(),
		supersedesRateVersionId: text("supersedes_rate_version_id"),
	},
	(t) => [
		index("idx_provider_model_rate_lookup").on(
			t.provider,
			t.modelId,
			t.deploymentScope,
			t.effectiveFrom,
		),
		uniqueIndex("uniq_provider_model_rate_correction").on(
			t.supersedesRateVersionId,
		),
		check(
			"chk_provider_model_rate_scope",
			sql`(length(btrim(deployment_scope, chr(9) || chr(10) || chr(13) || ' ')) > 0)`,
		),
		// julianday bounds both local time and UTC. Only negative offsets can
		// advance the date. Compare whole seconds so Postgres cannot round a
		// fraction into the next year, and never assume a session time zone.
		check(
			"chk_provider_model_rate_interval",
			sql`CASE WHEN effective_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ](([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)([Zz]|[+-](0[0-9]|1[0-4]):[0-5][0-9])?)?$'
				AND pg_input_is_valid(effective_from, 'timestamp with time zone'::text)
			THEN regexp_replace(effective_from, '[.][0-9]+', '')::timestamp < timestamp '10000-01-01'
				AND (effective_from !~ '-[0-9]{2}:[0-9]{2}$'
					OR regexp_replace(effective_from, '[.][0-9]+', '')::timestamptz < timestamptz '10000-01-01 00:00:00+00')
			ELSE false END`,
		),
		check("chk_provider_model_rate_currency", sql`(currency = 'USD'::text)`),
		check(
			"chk_provider_model_rate_amounts",
			sql`(((input_microusd_per_million >= 0) AND (input_microusd_per_million <= '9007199254740991'::bigint)) AND ((output_microusd_per_million >= 0) AND (output_microusd_per_million <= '9007199254740991'::bigint)) AND ((cache_read_microusd_per_million >= 0) AND (cache_read_microusd_per_million <= '9007199254740991'::bigint)) AND ((cache_write_microusd_per_million >= 0) AND (cache_write_microusd_per_million <= '9007199254740991'::bigint)))`,
		),
		foreignKey({
			name: "provider_model_rate_versions_supersedes_rate_version_id_provide",
			columns: [t.supersedesRateVersionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const routingCalibrationAdjustments = pgTable(
	"routing_calibration_adjustments",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		route: text("route").notNull(),
		workKind: text("work_kind").notNull(),
		action: text("action")
			.$type<NonNullable<RoutingCalibrationAdjustmentRow["action"]>>()
			.notNull(),
		offset: doublePrecision("success_offset").notNull(),
		previousOffset: doublePrecision("previous_success_offset").notNull(),
		sampleCount: bigint("sample_count", { mode: "number" }).notNull(),
		meanEstimate: doublePrecision("mean_estimate"),
		actualRate: doublePrecision("actual_rate"),
		reason: text("reason").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("routing_calibration_adjustments_key_idx").on(
			t.organizationId,
			t.workKind,
			t.route,
			t.createdAt,
		),
		foreignKey({
			name: "routing_calibration_adjustments_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingDecisions = pgTable(
	"routing_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workItemId: text("work_item_id"),
		workTitle: text("work_title"),
		mode: text("mode").$type<RoutingMode>().notNull(),
		modeSource: text("mode_source").$type<RoutingModeSource>().notNull(),
		status: text("status", { enum: ["ok", "unavailable"] }).notNull(),
		executor: text("executor"),
		likelihood: doublePrecision("likelihood"),
		offered: jsonb("offered").$type<string[]>().notNull(),
		model: text("model").notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }).notNull(),
		decider: text("decider", { enum: ["Clef", "Jev"] }),
		workVersion: bigint("work_version", { mode: "number" }),
		detail: jsonb("detail").$type<RoutingDecisionDetail>(),
		fingerprint: text("fingerprint"),
		reason: text("reason"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("routing_decisions_item_created_idx").on(
			t.organizationId,
			t.workItemId,
			t.createdAt,
			t.id,
		),
		index("routing_decisions_org_created_idx").on(
			t.organizationId,
			t.createdAt,
		),
		foreignKey({
			name: "routing_decisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingModeSettings = pgTable(
	"routing_mode_settings",
	{
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<RoutingModeScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		mode: text("mode").$type<RoutingMode>().notNull(),
		economySuccessFloor: doublePrecision("economy_success_floor"),
		label: text("label"),
		updatedBy: text("updated_by"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("routing_mode_settings_scope_unique").on(
			t.organizationId,
			t.scope,
			t.scopeId,
		),
		foreignKey({
			name: "routing_mode_settings_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingOutcomeSnapshots = pgTable(
	"routing_outcome_snapshots",
	{
		organizationId: text("organization_id").notNull(),
		scopeKey: text("scope_key").notNull(),
		summary:
			jsonb("summary").$type<
				NonNullable<(typeof d1RoutingOutcomeSnapshots.$inferSelect)["summary"]>
			>(),
		sourceFinishedAt: text("source_finished_at"),
		computedAt: text("computed_at"),
		refreshingUntil: text("refreshing_until"),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.scopeKey] }),
		foreignKey({
			name: "routing_outcome_snapshots_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingProfiles = pgTable(
	"routing_profiles",
	{
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<RoutingProfileScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		patch: jsonb("patch").$type<RoutingProfilePatch>(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.scope, t.scopeId] }),
		foreignKey({
			name: "routing_profiles_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const providerEventChannels = pgTable(
	"provider_event_channels",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tokenHash: text("token_hash").notNull(),
		signingSecretCiphertext: text("signing_secret_ciphertext"),
		providerChannelId: text("provider_channel_id"),
		resourceId: text("resource_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderEventChannels.$inferSelect)["status"]>
			>()
			.notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("provider_event_channels_subscription_idx").on(t.subscriptionId),
	],
);
export const providerEventDeliveries = pgTable(
	"provider_event_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		subscriptionId: text("subscription_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderEventDeliveries.$inferSelect)["status"]>
			>()
			.notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		payload:
			jsonb("payload").$type<
				NonNullable<(typeof d1ProviderEventDeliveries.$inferSelect)["payload"]>
			>(),
		leaseUntil: text("lease_until"),
		createdAt: text("created_at").notNull(),
		sentAt: text("sent_at"),
	},
	(t) => [
		index("provider_event_deliveries_pending_idx").on(t.status, t.createdAt),
	],
);
export const providerEventSubscriptions = pgTable(
	"provider_event_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		adapter: text("adapter")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["adapter"]
				>
			>()
			.notNull(),
		providerId: text("provider_id").notNull(),
		connectionInstanceId: text("connection_instance_id"),
		resourceKey: text("resource_key").notNull(),
		mcpAppId: text("mcp_app_id"),
		mcpProtocolVersion: text("mcp_protocol_version"),
		eventArguments:
			jsonb("event_arguments").$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["eventArguments"]
				>
			>(),
		eventCursor: text("event_cursor"),
		maxWakesPerHour: bigint("max_wakes_per_hour", { mode: "number" }),
		wakeWindowStartedAt: text("wake_window_started_at"),
		wakeWindowCount: bigint("wake_window_count", { mode: "number" })
			.notNull()
			.default(0),
		connectionScope: text("connection_scope")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["connectionScope"]
				>
			>()
			.notNull()
			.default("tenant"),
		personalOwnerUserId: text("personal_owner_user_id"),
		workspaceId: text("workspace_id"),
		workspaceResourceId: text("workspace_resource_id"),
		delegationId: text("delegation_id"),
		executionToolId: text("execution_tool_id"),
		resourceDelegationIds: jsonb("resource_delegation_ids")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["resourceDelegationIds"]
				>
			>()
			.notNull()
			.default([]),
		tediId: text("tedi_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		wakeConversationId: text("wake_conversation_id"),
		wakeOnce: boolean("wake_once").notNull().default(false),
		deliveryMode: text("delivery_mode")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["deliveryMode"]
				>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["status"]
				>
			>()
			.notNull(),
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
