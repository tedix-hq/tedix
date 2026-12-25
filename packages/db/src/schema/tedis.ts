import type { AgentRequestProposal } from "@tedix/api-contract/schemas/agent-requests";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	sqliteTable,
	text,
	unique,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "./control-plane";
import { organizations } from "./organizations";
import type {
	BackupHandles,
	ChannelsConfig,
	QuietHours,
	RepoConfig,
	SelfImprovementPolicy,
	TediBudgets,
	TediGovernanceOverride,
	ToolPolicy,
} from "./tedi-config";
import {
	BODY_GENERATION_STATUS_VALUES,
	BODY_KIND_VALUES,
	MCP_CAPABILITY_PROFILE_VALUES,
	RUNTIME_STATE_VALUES,
	RUNTIME_STATUS_VALUES,
	TEDI_BILLING_STATE_VALUES,
	TEDI_STATUS_VALUES,
} from "./tedi-status";

export const tedis = sqliteTable(
	"tedis",
	{
		id: text("id").primaryKey(),

		// Organization ownership (multi-tenant)
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),

		// Ownership
		ownerUserId: text("owner_user_id"), // Canonical organization member user id
		ownerTeam: text("owner_team"),
		justification: text("justification"),
		dataSensitivity:
			text("data_sensitivity").$type<AgentRequestProposal["dataSensitivity"]>(),
		scope: text("scope", {
			enum: ["personal", "organization"],
		}).default("personal"),

		// Identity
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		displayName: text("display_name"), // Friendly name like "Tedi"
		descopeUserId: text("descope_user_id"), // Descope user ID (V2 auth — tedi as first-class identity)
		descopeMcpResourceId: text("descope_mcp_resource_id"), // Descope AIH MCP Server ID for per-tedi OAuth
		externalRef: text("external_ref"), // Customer-owned worker ID from external systems
		tags: text("tags", { mode: "json" }).$type<string[]>(), // Lightweight labels for filtering/slicing
		personality: text("personality"), // SOUL.md content
		avatar: text("avatar"), // URL or emoji
		timezone: text("timezone"),
		language: text("language"),

		// Extensions (JSON arrays)
		installedSkills: text("installed_skills", { mode: "json" }).$type<
			string[]
		>(),
		installedPlugins: text("installed_plugins", { mode: "json" }).$type<
			string[]
		>(),

		// Retirement (soft delete). `tedis.delete` retires the worker instead of
		// destroying its row: every tediId-scoped FK is ON DELETE CASCADE, so a
		// real DELETE takes memory_facts, tedi_rationale_records, tedi_artifacts,
		// tedi_runtime_events, skill_entries/runs, tedi_expertise,
		// tedi_growth_snapshots and tedi_entrustment_grants with it — the exact
		// customer-owned cognitive state that must survive.
		// Retiring keeps the parent row alive so the cascade never fires and the
		// memory stays queryable by tediId.
		retiredAt: text("retired_at"),
		// The slug the worker answered to before retirement. Retirement renames
		// `slug` (both `uniq_tedi_slug` and `uniq_tedi_org_slug` are permanent
		// uniqueness, and the retired row now holds its name forever) so a
		// replacement worker can reuse the name; this column keeps the original
		// identity readable for audit and recovery.
		retiredSlug: text("retired_slug"),

		// Deployment info
		status: text("status", {
			enum: [...TEDI_STATUS_VALUES],
		}).default("provisioning"),
		billingState: text("billing_state", {
			enum: [...TEDI_BILLING_STATE_VALUES],
		}).default("cold"),
		workerName: text("worker_name"), // CF Worker deployment name
		r2BucketName: text("r2_bucket_name"), // R2 bucket for this tedi's data

		// MCP capability profile — determines which scope groups this tedi gets
		mcpCapabilityProfile: text("mcp_capability_profile", {
			enum: [...MCP_CAPABILITY_PROFILE_VALUES],
		})
			.notNull()
			.default("standard"),

		// Governance config (JSON columns)
		toolPolicy: text("tool_policy", { mode: "json" }).$type<ToolPolicy>(),
		selfImprovementPolicy: text("self_improvement_policy", {
			mode: "json",
		}).$type<SelfImprovementPolicy>(),
		budgets: text("budgets", { mode: "json" }).$type<TediBudgets>(),
		quietHours: text("quiet_hours", { mode: "json" }).$type<QuietHours>(),
		/**
		 * Per-tedi governance override. When set, the `requiresApproval` field
		 * wins over the policy pack governance in `deriveRequiresApproval`. This
		 * lets a delegated CTO flip a gated tedi to autonomous (or back) without
		 * mutating shared policy packs. Set via `updateTediGovernance`.
		 * Null means "no override — fall through to policy pack".
		 */
		governanceOverride: text("governance_override", {
			mode: "json",
		}).$type<TediGovernanceOverride>(),

		// Control plane references (optional — falls back to system defaults when null)
		runtimeProfileId: text("runtime_profile_id").references(
			() => runtimeProfiles.id,
			{ onDelete: "set null" },
		),
		policyPackId: text("policy_pack_id").references(() => policyPacks.id, {
			onDelete: "set null",
		}),
		workspaceTemplateSetId: text("workspace_template_set_id").references(
			() => workspaceTemplateSets.id,
			{ onDelete: "set null" },
		),

		// Per-tedi runtime override payload.
		runtimeOverrides: text("runtime_overrides", {
			mode: "json",
		}).$type<Record<string, JsonValue>>(),

		// Channel config
		channels: text("channels", { mode: "json" }).$type<ChannelsConfig>(),

		// Repository config (coding agent workload)
		repoConfig: text("repo_config", { mode: "json" }).$type<RepoConfig>(),

		// Runtime state tier (active/standby/archived)
		runtimeState: text("runtime_state", {
			enum: [...RUNTIME_STATE_VALUES],
		})
			.notNull()
			.default("standby"),

		// Idle detection signals
		lastActivityAt: text("last_activity_at"), // Last meaningful activity timestamp
		lastHeartbeatAt: text("last_heartbeat_at"), // Last runtime heartbeat
		idleSince: text("idle_since"), // When the tedi became idle

		// Runtime status updated by heartbeat from the tedi Worker.
		runtimeStatus: text("runtime_status", {
			enum: [...RUNTIME_STATUS_VALUES],
		}).default("unknown"),
		// Runtime binary version is observed live and persisted to
		// tedi_runtime_snapshots; tedis rows do not store it.
		lastSeenAt: text("last_seen_at"),
		lastSyncAt: text("last_sync_at"),
		lastSyncResult: text("last_sync_result", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		lastBackupHandles: text("last_backup_handles", {
			mode: "json",
		}).$type<BackupHandles>(),

		// Runtime placement ID (persisted across Worker isolate recycles).
		// Physical column stays placement_id for the current production table.
		placementId: text("placement_id"),

		// Ephemeral runtime body generation. The tedi row is durable; the
		// Cloudflare DO/Sandbox/container generation is replaceable and must prove
		// possession of this short-lived credential before being considered ready.
		bodyGenerationId: text("body_generation_id"),
		bodyGenerationKind: text("body_generation_kind", {
			enum: [...BODY_KIND_VALUES],
		}),
		bodyGenerationStatus: text("body_generation_status", {
			enum: [...BODY_GENERATION_STATUS_VALUES],
		}),
		bodyGenerationTokenHash: text("body_generation_token_hash"),
		bodyGenerationTokenExpiresAt: text("body_generation_token_expires_at"),
		bodyGenerationExternalId: text("body_generation_external_id"),
		bodyGenerationHeartbeatAt: text("body_generation_heartbeat_at"),

		// Runtime kind. All tedis use the Cloudflare Agents with native Pi Agent runtime;
		// workstation capability is an additive lease, not a runtime kind.
		runtimeKind: text("runtime_kind", {
			enum: ["agent"],
		})
			.notNull()
			.default("agent"),

		// DO instance name for Agent-runtime tedis. Derived from slug when null.
		isolateAgentId: text("isolate_agent_id"),

		// Timestamps
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_tedi_org_slug").on(table.organizationId, table.slug),
		unique("uniq_tedi_slug").on(table.slug),
		index("idx_tedis_slug").on(table.slug),
		index("tedis_descope_user_id_idx").on(table.descopeUserId),
		uniqueIndex("tedis_body_generation_token_hash_idx").on(
			table.bodyGenerationTokenHash,
		),
	],
);

// Core Postgres requires a profile even though the SQLite copy permits null.
export type Tedi = typeof tedis.$inferSelect;
export type NewTedi = typeof tedis.$inferInsert & { runtimeProfileId: string };
