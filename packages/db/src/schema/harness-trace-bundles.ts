import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
	HARNESS_SUBJECT_KIND_VALUES,
	TRACE_BUNDLE_OUTCOME_VALUES,
} from "./harness-enums";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

/** Evidence for one work episode, with references to canonical events, rationale, and artifacts. */
export const traceBundles = sqliteTable(
	"trace_bundles",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, {
				onDelete: "cascade",
			}),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		/** Which harness produced this episode — the join key for eval/attribution. */
		harnessVersionId: text("harness_version_id").notNull(),
		/** Refs into tedi_runtime_events (curated, ordered subset for this episode). */
		eventIds: text("event_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		/** Refs into the rationale journal (decisions made during this episode). */
		rationaleRecordIds: text("rationale_record_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		/** Refs into tedi_artifacts (files/widgets created during this episode). */
		artifactIds: text("artifact_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		/** Optional link to the eval result scored against this bundle. */
		evalResultId: text("eval_result_id"),
		/** Artifacts/R2 URI for the replayable raw evidence folder (redacted). */
		bundleUri: text("bundle_uri"),
		/** Human/navigation summary — NOT a replacement for raw trace retention. */
		summary: text("summary"),
		outcome: text("outcome", { enum: TRACE_BUNDLE_OUTCOME_VALUES }),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		// Exact index for the verified R2 copy of summary and metadata.
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: integer("archive_body_bytes"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		// Primary access pattern: all bundles for one run / one tedi.
		index("idx_trace_bundles_tedi_run").on(table.tediId, table.runId),
		index("idx_trace_bundles_tedi_created").on(table.tediId, table.createdAt),
		// Before/after comparison: all bundles produced by one harness version.
		index("idx_trace_bundles_org").on(table.orgId),
		// Standalone created_at for the retention sweep (WHERE created_at < cutoff).
		index("idx_trace_bundles_created").on(table.createdAt),
	],
);

/**
 * Subject-keyed TraceBundle ledger for non-tedi actors such as the Home Kernel.
 *
 * `trace_bundles` remains the live tedi-body table today and keeps its
 * `tedi_id NOT NULL` invariant. This table carries the same evidence envelope
 * behind an explicit `(subject_kind, subject_id)` key so kernel/router episodes
 * can be evaluated without inventing a tedi identity.
 */
export const harnessSubjectTraceBundles = sqliteTable(
	"harness_subject_trace_bundles",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind", {
			enum: HARNESS_SUBJECT_KIND_VALUES,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "cascade",
		}),
		orgId: text("org_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		harnessVersionId: text("harness_version_id").notNull(),
		eventIds: text("event_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		rationaleRecordIds: text("rationale_record_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		artifactIds: text("artifact_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		evalResultId: text("eval_result_id"),
		bundleUri: text("bundle_uri"),
		summary: text("summary"),
		outcome: text("outcome", { enum: TRACE_BUNDLE_OUTCOME_VALUES }),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: integer("archive_body_bytes"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_subject_trace_bundles_subject_run").on(
			table.subjectKind,
			table.subjectId,
			table.runId,
		),
		index("idx_harness_subject_trace_bundles_subject_created").on(
			table.subjectKind,
			table.subjectId,
			table.createdAt,
		),
		index("idx_harness_subject_trace_bundles_version").on(
			table.harnessVersionId,
		),
		index("idx_harness_subject_trace_bundles_org").on(table.orgId),
		index("idx_harness_subject_trace_bundles_tedi").on(table.tediId),
	],
);

export type TraceBundleRow = typeof traceBundles.$inferSelect;
export type NewTraceBundleRow = typeof traceBundles.$inferInsert;
export type HarnessSubjectTraceBundleRow =
	typeof harnessSubjectTraceBundles.$inferSelect;
export type NewHarnessSubjectTraceBundleRow =
	typeof harnessSubjectTraceBundles.$inferInsert;
