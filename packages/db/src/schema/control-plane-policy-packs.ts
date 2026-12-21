import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	index,
	integer,
	sqliteTable,
	text,
	unique,
} from "drizzle-orm/sqlite-core";
import { uuid4Default } from "./_sql-helpers";
import {
	CONTROL_PLANE_SCOPE_VALUES,
	CONTROL_PLANE_STATUS_VALUES,
} from "./control-plane-scope";
import { organizations } from "./organizations";

export const POLICY_PACK_TARGET_VALUES = ["tedi", "app", "shared"] as const;
export type PolicyPackTarget = (typeof POLICY_PACK_TARGET_VALUES)[number];

export interface PolicyPackDefinition {
	/** Ownerless system/shared publication only; tenant policies cannot define model authority. */
	modelCatalog?: ModelCatalogConfig;
	[key: string]: JsonValue | undefined;
	missionPolicy?: JsonValue;
	governancePolicy?: JsonValue;
	cronPolicy?: JsonValue;
	gatingPolicy?: JsonValue;
	assignmentPolicy?: JsonValue;
	catalogPolicy?: JsonValue;
	promptPolicy?: JsonValue;
	/**
	 * Pace-layer-scaled governance (flywheel remodel WS6): per strategic layer
	 * (`skill_entries.pace_layer`), how much rigor mutations/promotions carry.
	 * Resolved against DEFAULT_PACE_LAYER_POLICY via `resolvePaceLayerPolicy()`.
	 *
	 * ENFORCED TODAY: `record.approvalRequired` — content/workflow mutations to
	 * record-layer (crystallized) skills by agent-authenticated callers are
	 * rejected in `skills.improve` (apps/api cognitive router); human users and
	 * operator API keys pass (capability-mutation-gate allowlist doctrine).
	 * `evalRequired` gates promotion/layer moves against revision-pinned skill
	 * run certification; `draftTtlDays` controls the per-layer draft sweep.
	 * Both are enforced in the db skill lifecycle query owners.
	 */
	paceLayerPolicy?: {
		innovation?: PaceLayerGovernance;
		differentiation?: PaceLayerGovernance;
		record?: PaceLayerGovernance;
	};
	/**
	 * Org-level default scope patterns for the MCP tool-approval grant layer
	 * (`packages/db/src/schema/mcp-governance.ts`,
	 * `apps/mcp/src/mcp/destructive-approval.ts`'s `requireDestructiveToolApproval`).
	 * Shape mirrors `decideKernelWriteApproval`'s `writeTier.trustedTools`
	 * allowlist for a consistent mental model — `"{appSlug}:{toolId}"` exact,
	 * `"{appSlug}:*"` app-wide, or `"*:*"` global — but this is a DIFFERENT
	 * trust boundary (raw `tools/call`, not kernel write proposals) and reuses
	 * only the pattern shape, not the kernel's allowlist machinery.
	 *
	 * ADDITIVE, UNWIRED as of this field's introduction: no code path reads
	 * this key yet. It is a documented slot for a follow-up that would resolve
	 * it into an org-wide default grant (or auto-create one) instead of
	 * requiring a per-subject `createGrant` call for every tedi/user. Until
	 * that follow-up lands, setting this field has NO effect on approval
	 * behavior — the gate only ever consults `mcp_tool_approval_grants` rows.
	 */
	approvalPolicy?: {
		autoApprove?: string[];
	};
	voicePolicy?: {
		enabled: boolean;
		maxOutboundCallsPerDay: number;
		maxCallDurationMinutes: number;
		inboundPolicy: "disabled" | "allowlist" | "open";
		provider?: "azure-openai" | "gradium" | "kugel" | "openai";
		allowedOutboundPatterns?: string[];
		defaultGreeting?: string;
		ttsVoice?: string;
		azureVoice?: string;
		ttsDeployment?: string;
		realtimeDeployment?: string;
		realtimeApiVersion?: string;
		sttApiVersion?: string;
		sttDeployment?: string;
		sttFallbackDeployment?: string;
		silenceTimeoutMs?: number;
		vadThreshold?: number;
		silenceDurationMs?: number;
	};
}

/**
 * Per-layer governance knobs inside PolicyPackDefinition.paceLayerPolicy.
 * (A type alias, not an interface, so it stays assignable to the definition's
 * JsonValue index signature.)
 */
export type PaceLayerGovernance = {
	/** Mutations to skills in this layer by agent-authenticated callers require human/operator approval. */
	approvalRequired?: boolean;
	/** Promotions into/within this layer require a passing eval for the skill revision. */
	evalRequired?: boolean;
	/** Draft inactivity TTL for this layer in days; the global sweep default applies when unset. */
	draftTtlDays?: number;
};

export type ResolvedPaceLayerPolicy = Record<
	"innovation" | "differentiation" | "record",
	Required<Pick<PaceLayerGovernance, "approvalRequired" | "evalRequired">> &
		Pick<PaceLayerGovernance, "draftTtlDays">
>;

/**
 * GAIE three-tier default: innovation = automated-with-monitoring (light
 * gates, TTL discipline), differentiation = human-over-the-loop (approval +
 * eval on promotion), record = human-in-the-loop (mutation requires
 * approval + regression eval).
 */
export const DEFAULT_PACE_LAYER_POLICY: ResolvedPaceLayerPolicy = {
	innovation: {
		approvalRequired: false,
		evalRequired: false,
		draftTtlDays: 14,
	},
	differentiation: { approvalRequired: true, evalRequired: true },
	record: { approvalRequired: true, evalRequired: true },
};

/** Merge a policy pack's paceLayerPolicy over the platform defaults. */
export function resolvePaceLayerPolicy(
	definition?: PolicyPackDefinition | null,
): ResolvedPaceLayerPolicy {
	const overrides = definition?.paceLayerPolicy;
	return {
		innovation: {
			...DEFAULT_PACE_LAYER_POLICY.innovation,
			...overrides?.innovation,
		},
		differentiation: {
			...DEFAULT_PACE_LAYER_POLICY.differentiation,
			...overrides?.differentiation,
		},
		record: { ...DEFAULT_PACE_LAYER_POLICY.record, ...overrides?.record },
	};
}

export interface WorkspaceTemplateSetDefinition {
	[key: string]: JsonValue | undefined;
	files?: JsonValue;
	variables?: JsonValue;
	platformFiles?: JsonValue;
	managedFiles?: string[];
}

export const policyPacks = sqliteTable(
	"policy_packs",
	{
		id: text("id").primaryKey().default(uuid4Default()),
		organizationId: text("organization_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope", { enum: CONTROL_PLANE_SCOPE_VALUES })
			.notNull()
			.default("organization"),
		target: text("target", { enum: POLICY_PACK_TARGET_VALUES })
			.notNull()
			.default("shared"),
		status: text("status", { enum: CONTROL_PLANE_STATUS_VALUES })
			.notNull()
			.default("draft"),
		version: integer("version").notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id").references(
			(): AnySQLiteColumn => policyPacks.id,
			{ onDelete: "restrict" },
		),
		rollbackOfRevisionId: text("rollback_of_revision_id").references(
			(): AnySQLiteColumn => policyPacks.id,
			{ onDelete: "restrict" },
		),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		definition: text("definition", { mode: "json" })
			.$type<PolicyPackDefinition>()
			.notNull(),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_policy_packs_scope_slug_version").on(
			table.scope,
			table.slug,
			table.version,
		),
		index("idx_policy_packs_org").on(table.organizationId),
		index("idx_policy_packs_status").on(table.status),
		index("idx_policy_packs_target").on(table.target),
		index("idx_policy_packs_family").on(table.scope, table.slug, table.version),
	],
);

export const workspaceTemplateSets = sqliteTable(
	"workspace_template_sets",
	{
		id: text("id").primaryKey().default(uuid4Default()),
		organizationId: text("organization_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope", { enum: CONTROL_PLANE_SCOPE_VALUES })
			.notNull()
			.default("organization"),
		status: text("status", { enum: CONTROL_PLANE_STATUS_VALUES })
			.notNull()
			.default("draft"),
		version: integer("version").notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id").references(
			(): AnySQLiteColumn => workspaceTemplateSets.id,
			{ onDelete: "restrict" },
		),
		rollbackOfRevisionId: text("rollback_of_revision_id").references(
			(): AnySQLiteColumn => workspaceTemplateSets.id,
			{ onDelete: "restrict" },
		),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		templates: text("templates", { mode: "json" })
			.$type<WorkspaceTemplateSetDefinition>()
			.notNull(),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_workspace_template_sets_scope_slug_version").on(
			table.scope,
			table.slug,
			table.version,
		),
		index("idx_workspace_template_sets_org").on(table.organizationId),
		index("idx_workspace_template_sets_status").on(table.status),
		index("idx_workspace_template_sets_family").on(
			table.scope,
			table.slug,
			table.version,
		),
	],
);

export type PolicyPack = typeof policyPacks.$inferSelect;
export type NewPolicyPack = typeof policyPacks.$inferInsert;

export type WorkspaceTemplateSet = typeof workspaceTemplateSets.$inferSelect;
export type NewWorkspaceTemplateSet = typeof workspaceTemplateSets.$inferInsert;

/** Shape of a single cron template inside PolicyPackDefinition.cronPolicy.cronTemplates */
export interface PolicyPackCronTemplate {
	name: string;
	/** Cron expression string e.g. "0 *\/8 * * *" (every 8 hours) */
	schedule: string;
	/** Optional stagger in milliseconds to spread cron load */
	staggerMs?: number;
	event: string;
	message: string;
	/** v2026.4.1: per-job tool allowlist — scopes which tools the cron job can use */
	tools?: string[];
}

/** Shape of cronPolicy field inside PolicyPackDefinition */
export interface CronPolicy {
	cronTemplates?: PolicyPackCronTemplate[];
	/**
	 * Cron job NAMES the in-session `cron` tool may not remove or replace on
	 * tedis using this pack (watcher/safety-net jobs). Admin-managed here in
	 * D1; enforcement lives in the Agent runtime's cron tool (fail-closed).
	 */
	protectedCronNames?: string[];
	/** Per-tedi overrides may suppress all inherited templates. */
	disableCognitiveDefaults?: boolean;
	/** Per-tedi overrides may suppress inherited templates by name. */
	disabledCognitiveCronNames?: string[];
}
