// Workspace-local memory tables keep local foreign keys. Object scope guards
// replace references to organization and tedi records in the control plane.

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	check,
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { MEMORY_ENTITY_TYPES } from "../../schema/memory-entities";
import { memoryFacts } from "./memory-graph";

export const memoryEntities = sqliteTable(
	"memory_entities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityType: text("entity_type", { enum: MEMORY_ENTITY_TYPES }).notNull(),
		displayName: text("display_name").notNull(),
		normalizedName: text("normalized_name").notNull(),
		status: text("status", {
			enum: ["active", "merged", "deprecated"],
		})
			.notNull()
			.default("active"),
		mergedIntoEntityId: text("merged_into_entity_id").references(
			(): AnySQLiteColumn => memoryEntities.id,
			{ onDelete: "restrict" },
		),
		version: integer("version").notNull().default(0),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_memory_entity_org_id").on(table.organizationId, table.id),
		index("idx_memory_entity_candidate").on(
			table.organizationId,
			table.entityType,
			table.normalizedName,
			table.status,
		),
		index("idx_memory_entity_merge_target").on(
			table.organizationId,
			table.mergedIntoEntityId,
		),
		check(
			"chk_memory_entity_name",
			sql`length(trim(${table.displayName})) > 0 AND length(${table.normalizedName}) > 0`,
		),
		check("chk_memory_entity_version", sql`${table.version} >= 0`),
		check(
			"chk_memory_entity_merge_state",
			sql`(${table.status} = 'merged' AND ${table.mergedIntoEntityId} IS NOT NULL AND ${table.mergedIntoEntityId} != ${table.id}) OR (${table.status} != 'merged' AND ${table.mergedIntoEntityId} IS NULL)`,
		),
	],
);

export const memoryEntityMentions = sqliteTable(
	"memory_entity_mentions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		occurrenceKey: text("occurrence_key").notNull(),
		sourceFactId: text("source_fact_id").references(() => memoryFacts.id, {
			onDelete: "restrict",
		}),
		sourceUri: text("source_uri"),
		sourceContentHash: text("source_content_hash"),
		sourceSessionId: text("source_session_id"),
		sourceRunId: text("source_run_id"),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		proposedType: text("proposed_type", {
			enum: MEMORY_ENTITY_TYPES,
		}).notNull(),
		charStart: integer("char_start"),
		charEnd: integer("char_end"),
		extractor: text("extractor").notNull(),
		extractorVersion: text("extractor_version").notNull(),
		modelId: text("model_id"),
		harnessVersionId: text("harness_version_id"),
		confidence: real("confidence").notNull(),
		evidence: text("evidence", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_memory_entity_mention_occurrence").on(
			table.organizationId,
			table.occurrenceKey,
		),
		index("idx_memory_entity_mention_source_fact").on(
			table.organizationId,
			table.sourceFactId,
		),
		index("idx_memory_entity_mention_candidate").on(
			table.organizationId,
			table.proposedType,
			table.normalizedForm,
			table.createdAt,
		),
		check(
			"chk_memory_entity_mention_surface",
			sql`length(trim(${table.surfaceForm})) > 0 AND length(${table.normalizedForm}) > 0`,
		),
		check(
			"chk_memory_entity_mention_confidence",
			sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`,
		),
		check(
			"chk_memory_entity_mention_span",
			sql`(${table.charStart} IS NULL AND ${table.charEnd} IS NULL) OR (${table.charStart} >= 0 AND ${table.charEnd} > ${table.charStart})`,
		),
	],
);

export const memoryEntityAliases = sqliteTable(
	"memory_entity_aliases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityId: text("entity_id")
			.notNull()
			.references(() => memoryEntities.id, { onDelete: "restrict" }),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		aliasKind: text("alias_kind", {
			enum: ["canonical", "acronym", "synonym", "former_name", "external_id"],
		}).notNull(),
		locale: text("locale").notNull().default("und"),
		confidence: real("confidence").notNull(),
		reviewStatus: text("review_status", {
			enum: ["pending", "confirmed", "rejected", "revoked"],
		})
			.notNull()
			.default("pending"),
		sourceMentionId: text("source_mention_id").references(
			() => memoryEntityMentions.id,
			{ onDelete: "restrict" },
		),
		validFrom: text("valid_from")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		validTo: text("valid_to"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_memory_entity_alias").on(
			table.organizationId,
			table.entityId,
			table.normalizedForm,
			table.locale,
		),
		index("idx_memory_entity_alias_lookup").on(
			table.organizationId,
			table.normalizedForm,
			table.reviewStatus,
		),
		check(
			"chk_memory_entity_alias_confidence",
			sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`,
		),
		check(
			"chk_memory_entity_alias_validity",
			sql`${table.validTo} IS NULL OR datetime(${table.validTo}) > datetime(${table.validFrom})`,
		),
	],
);
