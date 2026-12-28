/** MCP payments, tasks, consents and tenant tool policy. */
import type {
	capabilityLinks as d1CapabilityLinks,
	orgCapabilities as d1OrgCapabilities,
} from "../../schema/capabilities";
import type { mcpEventSubscriptions as d1McpEventSubscriptions } from "../../schema/mcp-event-subscriptions";
import type {
	McpPaymentAccountStatus,
	McpPaymentCustodyMode,
	McpPaymentEventType,
	McpPaymentPolicyMode,
	McpPaymentReservationStatus,
	McpPaymentSignerProvider,
	McpPaymentStatus,
} from "../../schema/mcp-payments";
import type { mcpTasks as d1McpTasks } from "../../schema/mcp-tasks";
import type { tenantBundles as d1TenantBundles } from "../../schema/tenant-bundles";
import { apps, organizations } from "./access";
import { appTools } from "./apps";
import { skillEntries } from "./skills";
import { tedis } from "./tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const capabilityLinks = pgTable(
	"capability_links",
	{
		id: text("id").primaryKey(),
		capabilityId: text("capability_id").notNull(),
		organizationId: text("organization_id").notNull(),
		entityKind: text("entity_kind")
			.$type<
				NonNullable<(typeof d1CapabilityLinks.$inferSelect)["entityKind"]>
			>()
			.notNull(),
		entityId: text("entity_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_capability_links_target").on(
			t.capabilityId,
			t.entityKind,
			t.entityId,
		),
		index("idx_capability_links_org_entity").on(
			t.organizationId,
			t.entityKind,
			t.entityId,
		),
		foreignKey({
			name: "capability_links_capability_id_org_capabilities_id_fk",
			columns: [t.capabilityId],
			foreignColumns: [orgCapabilities.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "capability_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpEventSubscriptions = pgTable(
	"mcp_event_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerSubject: text("owner_subject").notNull(),
		mcpUrl: text("mcp_url").notNull(),
		eventName: text("event_name").notNull(),
		arguments: jsonb("arguments")
			.$type<
				NonNullable<(typeof d1McpEventSubscriptions.$inferSelect)["arguments"]>
			>()
			.notNull(),
		callbackUrl: text("callback_url").notNull(),
		sealedCredential: text("sealed_credential").notNull(),
		cursor: text("cursor").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1McpEventSubscriptions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		consecutiveFailures: bigint("consecutive_failures", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		claimToken: text("claim_token"),
		rateWindowStartedAt: text("rate_window_started_at"),
		rateWindowCount: bigint("rate_window_count", { mode: "number" })
			.notNull()
			.default(0),
		lastDeliveredAt: text("last_delivered_at"),
		lastStatus: bigint("last_status", { mode: "number" }),
		expiresAt: text("expires_at").notNull(),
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
	},
	(t) => [
		index("idx_mcp_event_subscriptions_due").on(t.status, t.nextAttemptAt),
		index("idx_mcp_event_subscriptions_org_owner").on(
			t.organizationId,
			t.ownerSubject,
		),
	],
);
export const mcpPaymentAccounts = pgTable(
	"mcp_payment_accounts",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug"),
		label: text("label").notNull(),
		network: text("network").notNull(),
		asset: text("asset").notNull().default("USDC"),
		publicAddress: text("public_address").notNull(),
		status: text("status")
			.$type<McpPaymentAccountStatus>()
			.notNull()
			.default("active"),
		custodyMode: text("custody_mode")
			.$type<McpPaymentCustodyMode>()
			.notNull()
			.default("mock"),
		signerProvider: text("signer_provider")
			.$type<McpPaymentSignerProvider>()
			.notNull()
			.default("mock"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdBy: text("created_by"),
		updatedBy: text("updated_by"),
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
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_account_target").on(
			t.organizationId,
			t.tediId,
			t.appSlug,
			t.network,
			t.asset,
			t.publicAddress,
		),
		index("idx_mcp_payment_account_tedi").on(t.tediId),
		index("idx_mcp_payment_account_app").on(t.appSlug),
		index("idx_mcp_payment_account_status").on(t.status),
		foreignKey({
			name: "mcp_payment_accounts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_accounts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpPaymentEvents = pgTable(
	"mcp_payment_events",
	{
		id: text("id").primaryKey(),
		requirementId: text("requirement_id").notNull(),
		eventType: text("event_type").$type<McpPaymentEventType>().notNull(),
		status: text("status").$type<McpPaymentStatus>().notNull(),
		protocol: text("protocol").notNull().default("x402"),
		mode: text("mode").notNull().default("mock"),
		network: text("network").notNull(),
		asset: text("asset"),
		currency: text("currency"),
		amount: text("amount").notNull(),
		recipient: text("recipient").notNull(),
		resource: text("resource"),
		appId: text("app_id"),
		appSlug: text("app_slug").notNull(),
		organizationId: text("organization_id"),
		toolRowId: text("tool_row_id"),
		toolId: text("tool_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		clientId: text("client_id"),
		authType: text("auth_type"),
		traceId: text("trace_id"),
		toolArgsHash: text("tool_args_hash"),
		settled: boolean("settled").notNull().default(false),
		requirements: jsonb("requirements").$type<Record<string, JsonValue>>(),
		paymentProof: jsonb("payment_proof").$type<Record<string, JsonValue>>(),
		paymentResponse:
			jsonb("payment_response").$type<Record<string, JsonValue>>(),
		budgetPolicy: jsonb("budget_policy").$type<Record<string, JsonValue>>(),
		budgetDecision: jsonb("budget_decision").$type<Record<string, JsonValue>>(),
		decisionRationale: text("decision_rationale"),
		auditEventId: text("audit_event_id"),
		rationaleRecordId: text("rationale_record_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_mcp_payment_requirement").on(t.requirementId),
		index("idx_mcp_payment_app").on(t.appId),
		index("idx_mcp_payment_org").on(t.organizationId),
		index("idx_mcp_payment_tedi").on(t.tediId),
		index("idx_mcp_payment_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_status").on(t.status),
		index("idx_mcp_payment_created").on(t.createdAt),
		index("idx_mcp_payment_rationale").on(t.rationaleRecordId),
		foreignKey({
			name: "mcp_payment_events_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const mcpPaymentPolicies = pgTable(
	"mcp_payment_policies",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug"),
		toolId: text("tool_id"),
		currency: text("currency").notNull().default("USDC"),
		network: text("network").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		maxAmount: text("max_amount").notNull(),
		maxTransactionAmount: text("max_transaction_amount"),
		allowedRecipients: jsonb("allowed_recipients").$type<string[]>(),
		allowedTools: jsonb("allowed_tools").$type<string[]>(),
		windowSeconds: bigint("window_seconds", { mode: "number" })
			.notNull()
			.default(86400),
		mode: text("mode")
			.$type<McpPaymentPolicyMode>()
			.notNull()
			.default("enforce"),
		createdBy: text("created_by"),
		updatedBy: text("updated_by"),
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
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_policy_target").on(
			t.organizationId,
			t.tediId,
			t.appSlug,
			t.toolId,
			t.currency,
			t.network,
		),
		index("idx_mcp_payment_policy_tedi").on(t.tediId),
		index("idx_mcp_payment_policy_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_policy_enabled").on(t.enabled),
		foreignKey({
			name: "mcp_payment_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_policies_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpPaymentReservations = pgTable(
	"mcp_payment_reservations",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		requirementId: text("requirement_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug").notNull(),
		toolId: text("tool_id").notNull(),
		accountId: text("account_id"),
		policyId: text("policy_id"),
		status: text("status")
			.$type<McpPaymentReservationStatus>()
			.notNull()
			.default("reserved"),
		protocol: text("protocol").notNull().default("x402"),
		mode: text("mode").notNull().default("mock"),
		network: text("network").notNull(),
		asset: text("asset"),
		currency: text("currency"),
		amount: text("amount").notNull(),
		recipient: text("recipient").notNull(),
		resource: text("resource"),
		expiresAt: text("expires_at").notNull(),
		settledEventId: text("settled_event_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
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
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_reservation_requirement").on(t.requirementId),
		index("idx_mcp_payment_reservation_org").on(t.organizationId),
		index("idx_mcp_payment_reservation_tedi").on(t.tediId),
		index("idx_mcp_payment_reservation_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_reservation_status").on(t.status),
		index("idx_mcp_payment_reservation_expires").on(t.expiresAt),
		foreignKey({
			name: "mcp_payment_reservations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_account_id_mcp_payment_accounts_id_fk",
			columns: [t.accountId],
			foreignColumns: [mcpPaymentAccounts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_policy_id_mcp_payment_policies_id_fk",
			columns: [t.policyId],
			foreignColumns: [mcpPaymentPolicies.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const mcpTasks = pgTable(
	"mcp_tasks",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id").notNull().unique(),
		orgId: text("org_id").notNull(),
		subjectUserId: text("subject_user_id"),
		appId: text("app_id").notNull(),
		toolId: text("tool_id"),
		toolName: text("tool_name").notNull(),
		requestId: text("request_id"),
		method: text("method").notNull().default("tools/call"),
		status: text("status")
			.$type<NonNullable<(typeof d1McpTasks.$inferSelect)["status"]>>()
			.notNull()
			.default("working"),
		ttlMs: bigint("ttl_ms", { mode: "number" }),
		pollIntervalMs: bigint("poll_interval_ms", { mode: "number" }),
		inputRequests:
			jsonb("input_requests").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["inputRequests"]>
			>(),
		inputResponses:
			jsonb("input_responses").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["inputResponses"]>
			>(),
		result:
			jsonb("result").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["result"]>
			>(),
		error:
			jsonb("error").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["error"]>
			>(),
		workflowId: text("workflow_id"),
		cancelRequestedAt: text("cancel_requested_at"),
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
		expiresAt: text("expires_at"),
	},
	(t) => [
		index("idx_mcp_tasks_org_app_status").on(t.orgId, t.appId, t.status),
		index("idx_mcp_tasks_org_subject_user").on(t.orgId, t.subjectUserId),
		index("idx_mcp_tasks_expires_at").on(t.expiresAt),
		index("idx_mcp_tasks_workflow_id").on(t.workflowId),
	],
);
export const mcpToolApprovalGrants = pgTable(
	"mcp_tool_approval_grants",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		subjectId: text("subject_id").notNull(),
		toolId: text("tool_id").notNull(),
		grantKind: text("grant_kind", { enum: ["once", "always"] }).notNull(),
		consumedAt: text("consumed_at"),
		expiresAt: text("expires_at"),
		reason: text("reason"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_mcp_tool_approval_grants_lookup").on(
			t.organizationId,
			t.subjectId,
			t.toolId,
		),
		index("idx_mcp_tool_approval_grants_expiry").on(t.expiresAt),
		foreignKey({
			name: "mcp_tool_approval_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillToolConsents = pgTable(
	"skill_tool_consents",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		tediId: text("tedi_id").notNull(),
		workflowSha256: text("workflow_sha256").notNull(),
		appSlug: text("app_slug").notNull(),
		toolId: text("tool_id").notNull(),
		namespace: text("namespace").notNull(),
		method: text("method").notNull(),
		mountDigest: text("mount_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		consentedBy: text("consented_by").notNull(),
		consentedAt: text("consented_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("idx_skill_tool_consents_scope").on(
			t.organizationId,
			t.skillId,
			t.tediId,
			t.appSlug,
			t.toolId,
		),
		foreignKey({
			name: "skill_tool_consents_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "skill_tool_consents_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		}).onDelete("cascade"),
	],
);
export const orgCapabilities = pgTable(
	"org_capabilities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentId: text("parent_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		valueStream: text("value_stream"),
		paceLayer: text("pace_layer")
			.$type<
				NonNullable<(typeof d1OrgCapabilities.$inferSelect)["paceLayer"]>
			>()
			.notNull(),
		maturityScore: doublePrecision("maturity_score"),
		status: text("status")
			.$type<NonNullable<(typeof d1OrgCapabilities.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
	},
	(t) => [
		index("idx_org_capabilities_parent").on(t.parentId),
		index("idx_org_capabilities_org_status").on(t.organizationId, t.status),
		uniqueIndex("uniq_org_capabilities_org_slug").on(t.organizationId, t.slug),
		foreignKey({
			name: "org_capabilities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "org_capabilities_parent_id_org_capabilities_id_fk",
			columns: [t.parentId],
			foreignColumns: [t.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBundles = pgTable(
	"tenant_bundles",
	{
		id: text("id").primaryKey(),
		slug: text("slug").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		r2Prefix: text("r2_prefix").notNull(),
		mainModule: text("main_module").notNull(),
		etag: text("etag").notNull(),
		modulesJson: jsonb("modules_json")
			.$type<
				NonNullable<(typeof d1TenantBundles.$inferSelect)["modulesJson"]>
			>()
			.notNull(),
		sourceRevision: text("source_revision"),
		isActive: boolean("is_active").notNull().default(false),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		deployedAt: text("deployed_at").notNull(),
		deployedBy: text("deployed_by"),
		summary: text("summary"),
	},
	(t) => [
		uniqueIndex("tenant_bundles_slug_version_unique").on(t.slug, t.version),
		index("tenant_bundles_slug_active_idx").on(t.slug, t.isActive),
	],
);
export const tenantProviderIdentityPreparations = pgTable(
	"tenant_provider_identity_preparations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerId: text("owner_id").notNull(),
		mount: jsonb("mount").$type<JsonValue>().notNull(),
		probeMount: jsonb("probe_mount").$type<JsonValue>().notNull(),
		profile: jsonb("profile").$type<JsonValue>().notNull(),
		profileDigest: text("profile_digest").notNull(),
		resourceGenerationDigest: text("resource_generation_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("tenant_provider_identity_preparations_owner_idx").on(
			t.organizationId,
			t.ownerId,
		),
		foreignKey({
			name: "tenant_provider_identity_preparations_organization_id_organizat",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantProviderIdentityProfiles = pgTable(
	"tenant_provider_identity_profiles",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		mount: jsonb("mount").$type<JsonValue>().notNull(),
		probeMount: jsonb("probe_mount").$type<JsonValue>().notNull(),
		profile: jsonb("profile").$type<JsonValue>().notNull(),
		safetyAttestation: text("safety_attestation").notNull(),
		profileDigest: text("profile_digest").notNull(),
		resourceGenerationDigest: text("resource_generation_digest").notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("tenant_provider_identity_profiles_org_idx").on(t.organizationId),
		foreignKey({
			name: "tenant_provider_identity_profiles_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicies = pgTable(
	"tenant_tool_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		appId: text("app_id").notNull(),
		rootAppId: text("root_app_id"),
		mountedToolId: text("mounted_tool_id"),
		toolRowId: text("tool_row_id").notNull(),
		toolDigest: text("tool_digest").notNull(),
		ruleDigest: text("rule_digest").notNull(),
		mountDescriptor: jsonb("mount_descriptor").$type<JsonValue>().notNull(),
		mountDigest: text("mount_digest").notNull(),
		resourceGenerationDigest: text("resource_generation_digest"),
		predicate: jsonb("predicate").$type<JsonValue>().notNull(),
		effect: jsonb("effect").$type<JsonValue>().notNull(),
		policySet: jsonb("policy_set").$type<JsonValue>().notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		uniqueIndex("tenant_tool_policies_revision_order_idx").on(
			t.organizationId,
			t.appId,
			t.toolRowId,
			t.createdAt,
		),
		foreignKey({
			name: "tenant_tool_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_tool_policies_tool_row_id_app_tools_id_fk",
			columns: [t.toolRowId],
			foreignColumns: [appTools.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyMountRevisions = pgTable(
	"tenant_tool_policy_mount_revisions",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		organizationId: text("organization_id").notNull(),
		rootAppId: text("root_app_id").notNull(),
		mountedToolId: text("mounted_tool_id").notNull(),
		policyId: text("policy_id").notNull(),
		sourceAppId: text("source_app_id"),
		sourceToolRowId: text("source_tool_row_id"),
		sourceToolId: text("source_tool_id"),
		subjectKey: text("subject_key").notNull(),
	},
	(t) => [
		index("tenant_tool_policy_mount_revision_lookup_idx").on(
			t.organizationId,
			t.rootAppId,
			t.mountedToolId,
			t.sequence,
		),
		index("tenant_tool_policy_subject_revision_lookup_idx").on(
			t.organizationId,
			t.rootAppId,
			t.mountedToolId,
			t.subjectKey,
			t.sequence,
		),
		foreignKey({
			name: "tenant_tool_policy_mount_revisions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyPreparations = pgTable(
	"tenant_tool_policy_preparations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerId: text("owner_id").notNull(),
		descriptor: jsonb("descriptor").$type<JsonValue>().notNull(),
		descriptorDigest: text("descriptor_digest").notNull(),
		sourceToolDigest: text("source_tool_digest"),
		exampleArgsDigest: text("example_args_digest"),
		resourceGenerationDigest: text("resource_generation_digest"),
		expiresAt: text("expires_at").notNull(),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("tenant_tool_policy_preparations_owner_idx").on(
			t.organizationId,
			t.ownerId,
		),
		foreignKey({
			name: "tenant_tool_policy_preparations_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyResourceGenerations = pgTable(
	"tenant_tool_policy_resource_generations",
	{
		organizationId: text("organization_id").notNull(),
		resourceKind: text("resource_kind").notNull(),
		resourceId: text("resource_id").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.resourceKind, t.resourceId],
		}),
		foreignKey({
			name: "tenant_tool_policy_resource_generations_organization_id_organiz",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
