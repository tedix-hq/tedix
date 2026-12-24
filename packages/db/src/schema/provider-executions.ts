import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { ProviderExecutionOrigin } from "@tedix/api-contract/schemas/provider-execution-origin";
import type { ProviderExecutionPolicy } from "@tedix/api-contract/schemas/provider-execution-policy";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** Immutable tenant admission evidence; identifiers survive referenced lifecycle changes. */
export const providerExecutionAttempts = sqliteTable(
	"provider_execution_attempts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		source: text("source").notNull(),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		traceId: text("trace_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		settlementMode: text("settlement_mode", {
			enum: ["managed", "external", "disabled"],
		}).notNull(),
		billingReservationId: text("billing_reservation_id"),
		provider: text("provider", {
			enum: [
				"azure-openai",
				"aws-bedrock",
				"workers-ai",
				"typesafe",
				"tenant",
				"local-openai",
				"anthropic",
				"openai",
				"google-ai-studio",
			],
		}).notNull(),
		requestModel: text("request_model").notNull(),
		gatewayAccountId: text("gateway_account_id"),
		gatewayId: text("gateway_id"),
		transportKind: text("transport_kind", {
			enum: [
				"gateway-https",
				"gateway-binding",
				"workers-ai-binding",
				"cloudflare-ai-https",
				"direct-https",
				"loopback",
			],
		}).notNull(),
		apiKind: text("api_kind", {
			enum: [
				"azure-chat",
				"azure-responses",
				"bedrock-messages",
				"bedrock-converse",
				"workers-ai-chat",
				"typesafe-systemone",
				"tenant-chat",
				"local-openai-chat",
				"anthropic-messages",
				"openai-responses",
				"google-generate-content",
			],
		}).notNull(),
		providerResource: text("provider_resource"),
		providerOrigin: text("provider_origin"),
		deployment: text("deployment"),
		deploymentScope: text("deployment_scope").notNull(),
		authorizedAt: text("authorized_at").notNull(),
		sendBefore: text("send_before").notNull(),
		origin: text("origin", { mode: "json" }).$type<ProviderExecutionOrigin>(),
		originHash: text("origin_hash"),
		policy: text("policy", { mode: "json" }).$type<ProviderExecutionPolicy>(),
		policyHash: text("policy_hash"),
		/**
		 * The organization model-route `policy_packs` revision that admitted
		 * this call. Model-route packs are no longer accepted; older rows keep it.
		 */
		modelRouteRevisionId: text("model_route_revision_id"),
		/** The organization key instance that paid for this execution. */
		providerKeyId: text("provider_key_id"),
		embeddedAttribution: text("embedded_attribution", {
			mode: "json",
		}).$type<EmbeddedUsageAttribution>(),
		// Keep the column order from the append-only logs migrations.
		userId: text("user_id"),
	},
	(table) => [
		uniqueIndex("uniq_provider_execution_admission").on(
			table.organizationId,
			table.idempotencyKey,
		),
		index("idx_provider_execution_authorized").on(
			table.authorizedAt,
			table.billingReservationId,
		),
		check(
			"chk_provider_execution_window",
			sql`julianday(${table.authorizedAt}) IS NOT NULL AND julianday(${table.sendBefore}) IS NOT NULL AND julianday(${table.sendBefore}) > julianday(${table.authorizedAt})`,
		),
		check(
			"chk_provider_execution_reservation",
			sql`(${table.settlementMode} = 'managed' AND ${table.billingReservationId} IS NOT NULL) OR (${table.settlementMode} IN ('external','disabled') AND ${table.billingReservationId} IS NULL)`,
		),
		check(
			"chk_provider_execution_provider",
			sql`(${table.provider} = 'azure-openai' AND ${table.providerResource} IS NOT NULL AND ${table.providerOrigin} IS NOT NULL AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} IN ('azure-chat','azure-responses') AND ${table.transportKind} IN ('gateway-https','gateway-binding')) OR (${table.provider} = 'aws-bedrock' AND ${table.providerResource} IS NOT NULL AND ${table.providerOrigin} IS NOT NULL AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} IN ('bedrock-messages','bedrock-converse') AND (${table.transportKind} IN ('gateway-https','gateway-binding') OR (${table.transportKind} = 'direct-https' AND ${table.gatewayAccountId} IS NULL AND ${table.gatewayId} IS NULL AND ${table.settlementMode} = 'external' AND ${table.providerKeyId} IS NOT NULL))) OR (${table.provider} = 'workers-ai' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} IS NULL AND ${table.deployment} IS NULL AND ${table.apiKind} = 'workers-ai-chat' AND ${table.transportKind} IN ('gateway-https','gateway-binding','workers-ai-binding')) OR (${table.provider} = 'workers-ai' AND ${table.providerResource} IS NOT NULL AND ${table.providerOrigin} = 'https://api.cloudflare.com' AND ${table.deployment} IS NULL AND ${table.apiKind} = 'workers-ai-chat' AND ${table.transportKind} = 'direct-https' AND ${table.gatewayAccountId} IS NULL AND ${table.gatewayId} IS NULL AND ${table.settlementMode} = 'external') OR (${table.provider} = 'typesafe' AND ${table.providerResource} IS NULL AND ${table.deployment} IS NULL AND ${table.apiKind} = 'typesafe-systemone' AND ((${table.requestModel} = 'typesafe/jev' AND ${table.transportKind} = 'cloudflare-ai-https' AND ${table.providerOrigin} IS NULL) OR (${table.requestModel} = 'jev-1.13.0' AND ${table.transportKind} = 'direct-https' AND ${table.providerOrigin} IS NOT NULL AND ${table.providerOrigin} = 'https://api.typesafe.ai' AND ${table.gatewayAccountId} IS NULL AND ${table.gatewayId} IS NULL))) OR (${table.provider} = 'tenant' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} IS NOT NULL AND ${table.deployment} IS NOT NULL AND ${table.apiKind} = 'tenant-chat' AND ${table.transportKind} = 'direct-https' AND ${table.gatewayAccountId} IS NULL AND ${table.gatewayId} IS NULL)
			OR (${table.provider} = 'local-openai' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} IS NOT NULL AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} = 'local-openai-chat' AND ${table.transportKind} = 'loopback' AND ${table.gatewayAccountId} IS NULL AND ${table.gatewayId} IS NULL AND ${table.settlementMode} = 'disabled')
			OR (${table.provider} = 'anthropic' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} = 'https://api.anthropic.com' AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} = 'anthropic-messages' AND ${table.transportKind} IN ('gateway-https','gateway-binding') AND ${table.settlementMode} = 'external')
			OR (${table.provider} = 'openai' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} = 'https://api.openai.com' AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} = 'openai-responses' AND ${table.transportKind} IN ('gateway-https','gateway-binding') AND ${table.settlementMode} = 'external')
			OR (${table.provider} = 'google-ai-studio' AND ${table.providerResource} IS NULL AND ${table.providerOrigin} = 'https://generativelanguage.googleapis.com' AND ${table.deployment} IS NOT NULL AND ${table.deployment} = ${table.requestModel} AND ${table.apiKind} = 'google-generate-content' AND ${table.transportKind} IN ('gateway-https','gateway-binding') AND ${table.settlementMode} = 'external')`,
		),
		check(
			"chk_provider_execution_identity",
			sql`(${table.transportKind} IN ('direct-https','loopback') OR (${table.gatewayAccountId} IS NOT NULL AND length(trim(${table.gatewayAccountId})) > 0 AND ((${table.gatewayId} IS NOT NULL AND length(trim(${table.gatewayId})) > 0) OR (${table.gatewayId} IS NULL AND ${table.transportKind} = 'workers-ai-binding' AND ${table.settlementMode} = 'disabled')))) AND length(trim(${table.requestModel})) > 0 AND length(trim(${table.deploymentScope})) > 0 AND length(trim(${table.organizationId})) > 0`,
		),
	],
);
export type ProviderExecutionAttemptRow =
	typeof providerExecutionAttempts.$inferSelect;
export type NewProviderExecutionAttemptRow =
	typeof providerExecutionAttempts.$inferInsert;
