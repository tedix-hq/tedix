import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ModelGenerationPolicy } from "@tedix/api-contract/schemas/model-generation";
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

export interface TtsPolicy {
	auto?: "off" | "always" | "inbound" | "tagged";
	provider?: "azure-openai" | "gradium" | "kugel" | "openai";
	voiceId?: string;
	modelId?: string;
	languageCode?: string;
	voice?: string;
	ttsDeployment?: string;
	realtimeDeployment?: string;
	sttApiVersion?: string;
	sttDeployment?: string;
	sttFallbackDeployment?: string;
	voiceSettings?: {
		stability?: number;
		similarityBoost?: number;
		style?: number;
		speed?: number;
	};
}

/**
 * Evolution strategy governs how a tedi allocates effort between innovation,
 * optimization, and repair.
 * - "balanced" — 50% innovation, 30% optimization, 20% repair (default for new tedis)
 * - "harden"  — 20% innovation, 40% optimization, 40% repair (production steady-state)
 * - "repair-only" — 0% innovation, 20% optimization, 80% repair (incident recovery)
 */
export type EvolutionStrategy = "balanced" | "harden" | "repair-only";

/**
 * Chat/reasoning model selection for a runtime profile — the config-driven home
 * for per-role model choice (e.g. kernel=cheap/fast, CTO=full-power, CFO=small).
 * Each ref is a `provider/model-id` ref validated against the cognition
 * model catalog: `azure-openai/gpt-5.6-terra` (Azure credits) or
 * `workers-ai/@cf/meta/llama-3.1-8b-instruct` (Cloudflare credits). Absent → the
 * runtime's env default. Switching a role's provider is a one-field change here.
 *
 * Every stored policy carries explicit chat, cron, and observer refs. The
 * migration to the adaptive default backfilled missing slots before the
 * optional-field compatibility path was removed. The distinct slots exist because
 * scheduled background work (cognitive crons) and the post-turn observer are a
 * large share of token spend and tolerate a smaller model, while the SAME tedi
 * must keep a frontier model for interactive turns.
 */
export interface ModelPolicy {
	/** Explicit per-round settings for ordinary chat and scheduled turns. */
	generation?: ModelGenerationPolicy;
	/** Interactive/default chat ref for the role. */
	chatModelRef: string;
	/** Tool-free workflow reviews. Absent preserves the interactive model. */
	synthesisModelRef?: string;
	/** Scheduled (cron / trusted-scheduler) turns. Absent → `chatModelRef`. */
	cronModelRef: string;
	/**
	 * Post-turn observer + reflector. Absent → the runtime's observer env
	 * default. Deliberately does NOT inherit `chatModelRef`: the observer path
	 * has always had its own deployment that `chatModelRef` never steered.
	 */
	observerModelRef: string;
}

export interface RuntimeProfileConfig {
	[key: string]: JsonValue | undefined;
	/** Stored as JSON; read via `config.modelPolicy as ModelPolicy | undefined`. */
	modelPolicy?: JsonValue;
	pluginPolicy?: JsonValue;
	channelPolicy?: JsonValue;
	runtimePolicy?: JsonValue;
	ttsPolicy?: JsonValue;
	evolutionStrategy?: EvolutionStrategy;
}

export const runtimeProfiles = sqliteTable(
	"runtime_profiles",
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
		/** Prior revision in this `(scope, slug)` family. Null at the retained root. */
		supersedesRevisionId: text("supersedes_revision_id").references(
			(): AnySQLiteColumn => runtimeProfiles.id,
			{ onDelete: "restrict" },
		),
		/** Older revision whose snapshot was restored by this revision. */
		rollbackOfRevisionId: text("rollback_of_revision_id").references(
			(): AnySQLiteColumn => runtimeProfiles.id,
			{ onDelete: "restrict" },
		),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		config: text("config", { mode: "json" })
			.$type<RuntimeProfileConfig>()
			.notNull(),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_runtime_profiles_scope_slug_version").on(
			table.scope,
			table.slug,
			table.version,
		),
		index("idx_runtime_profiles_org").on(table.organizationId),
		index("idx_runtime_profiles_status").on(table.status),
		index("idx_runtime_profiles_family").on(
			table.scope,
			table.slug,
			table.version,
		),
	],
);

export type RuntimeProfile = typeof runtimeProfiles.$inferSelect;
export type NewRuntimeProfile = typeof runtimeProfiles.$inferInsert;
