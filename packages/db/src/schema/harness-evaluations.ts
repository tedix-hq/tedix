import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { HarnessEvalRunReport } from "@tedix/api-contract/schemas/harness-eval-report";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import { HARNESS_SUBJECT_KIND_VALUES } from "./harness-enums";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

/**
 * `harness_eval_results` — the leaf RECORD layer of the harness eval ledger.
 *
 * One row per scored evaluation of a harness version
 * (docs/engineering/cognition/runtime.md). Persists the api-contract `HarnessEvalResult`
 * shape. `gates` is a per-protected-metric pass map; `passed` is the AND over
 * the required gates the eval runner enforced. This table is the substrate the
 * promotion gate reads (`evalGateForCertification`) when deciding whether a
 * harness version may advance toward `certified` — it is NOT the eval runner.
 *
 * Writes are conflict-do-nothing on `id` so a retried emission is idempotent.
 */
export const harnessEvalResults = sqliteTable(
	"harness_eval_results",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, {
				onDelete: "cascade",
			}),
		/** Aggregate score (scheme-defined; higher is better unless gates say otherwise). */
		score: real("score").notNull(),
		/** Per-metric pass/fail map — protected metrics that gate promotion. */
		gates: text("gates", { mode: "json" })
			.$type<Record<string, boolean>>()
			.notNull()
			.default({}),
		/** AND over required gates the eval runner enforced. */
		passed: integer("passed", { mode: "boolean" }).notNull().default(false),
		/** Which eval lane produced this (search/validation/locked-test/canary). */
		lane: text("lane"),
		/** Task set this was scored against. */
		taskSetId: text("task_set_id"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		// Exact index for the verified R2 copy of gates and metadata.
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: integer("archive_body_bytes"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		// Before/after / promotion-gate read: all evals for one harness version.
		index("idx_harness_eval_results_version").on(table.harnessVersionId),
		// Per-tedi recency feed for Tedix OS.
		index("idx_harness_eval_results_tedi_created").on(
			table.tediId,
			table.createdAt,
		),
		index("idx_harness_eval_results_org").on(table.orgId),
		// Standalone created_at for the retention sweep (WHERE created_at < cutoff).
		index("idx_harness_eval_results_created").on(table.createdAt),
	],
);

/**
 * One execution of a task set against one harness version on one lane — the
 * grouping an eval runner produces. N
 * `harness_eval_results` roll up into one run; `eligible` is the run-level gate
 * (did the lane pass). The promotion workflow reads these + the per-version eval
 * summary. See `@tedix/api-contract` `HarnessEvalRunSchema`.
 */
export const harnessEvalRuns = sqliteTable(
	"harness_eval_runs",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, {
				onDelete: "cascade",
			}),
		/** Lane this run scored (search/validation/locked-test/canary). */
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: integer("total").notNull().default(0),
		passed: integer("passed").notNull().default(0),
		failed: integer("failed").notNull().default(0),
		meanScore: real("mean_score").notNull().default(0),
		/** Run-level gate: did the lane pass (no failing task)? */
		eligible: integer("eligible", { mode: "boolean" }).notNull().default(false),
		report: text("report", { mode: "json" }).$type<HarnessEvalRunReport>(),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_eval_runs_version").on(table.harnessVersionId),
		index("idx_harness_eval_runs_tedi_created").on(
			table.tediId,
			table.createdAt,
		),
		index("idx_harness_eval_runs_org").on(table.orgId),
		// Standalone created_at for the retention sweep (WHERE created_at < cutoff).
		index("idx_harness_eval_runs_created").on(table.createdAt),
	],
);

/**
 * `harness_subject_eval_results` — the leaf RECORD layer for non-tedi
 * harness subjects (kernel, future actor types).
 *
 * Mirrors `harness_eval_results` column-for-column except:
 * - Uses `(subject_kind, subject_id)` instead of `tedi_id NOT NULL`.
 * - `tedi_id` is nullable with NO FK (kernel rows set it null).
 * - `harness_version_id` references a `harness_subject_versions.id` (loose ref,
 *   no FK constraint).
 * - `org_id` keeps its nullable FK to organizations.
 *
 * Writes are conflict-do-nothing on `id`; callers pass a stable deterministic
 * id (e.g. `kser:{harnessVersionId}:{runId}`) so re-runs are idempotent.
 */
export const harnessSubjectEvalResults = sqliteTable(
	"harness_subject_eval_results",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind", {
			enum: HARNESS_SUBJECT_KIND_VALUES,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		/** Nullable — null for kernel rows which have no tedi identity. No FK. */
		tediId: text("tedi_id"),
		orgId: text("org_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		/** References a harness_subject_versions.id (loose — no FK constraint). */
		harnessVersionId: text("harness_version_id").notNull(),
		score: real("score").notNull(),
		gates: text("gates", { mode: "json" })
			.$type<Record<string, boolean>>()
			.notNull()
			.default({}),
		passed: integer("passed", { mode: "boolean" }).notNull().default(false),
		lane: text("lane"),
		taskSetId: text("task_set_id"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_subject_eval_results_subject").on(
			table.subjectKind,
			table.subjectId,
			table.createdAt,
		),
		index("idx_harness_subject_eval_results_org").on(table.orgId),
		index("idx_harness_subject_eval_results_version").on(
			table.harnessVersionId,
		),
		index("idx_harness_subject_eval_results_created").on(table.createdAt),
	],
);

/**
 * `harness_subject_eval_runs` — one execution of a task set against one
 * subject harness version on one lane.
 *
 * Mirrors `harness_eval_runs` column-for-column with the same subject-keyed
 * substitutions as `harness_subject_eval_results` above.
 */
export const harnessSubjectEvalRuns = sqliteTable(
	"harness_subject_eval_runs",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind", {
			enum: HARNESS_SUBJECT_KIND_VALUES,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		/** Nullable — null for kernel rows. No FK. */
		tediId: text("tedi_id"),
		orgId: text("org_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		/** References a harness_subject_versions.id (loose — no FK constraint). */
		harnessVersionId: text("harness_version_id").notNull(),
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: integer("total").notNull().default(0),
		passed: integer("passed").notNull().default(0),
		failed: integer("failed").notNull().default(0),
		meanScore: real("mean_score").notNull().default(0),
		eligible: integer("eligible", { mode: "boolean" }).notNull().default(false),
		report: text("report", { mode: "json" }).$type<HarnessEvalRunReport>(),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_subject_eval_runs_subject").on(
			table.subjectKind,
			table.subjectId,
			table.createdAt,
		),
		index("idx_harness_subject_eval_runs_org").on(table.orgId),
		index("idx_harness_subject_eval_runs_version").on(table.harnessVersionId),
		index("idx_harness_subject_eval_runs_created").on(table.createdAt),
	],
);

export type HarnessEvalResultRow = typeof harnessEvalResults.$inferSelect;
export type NewHarnessEvalResultRow = typeof harnessEvalResults.$inferInsert;
export type HarnessEvalRunRow = typeof harnessEvalRuns.$inferSelect;
export type NewHarnessEvalRunRow = typeof harnessEvalRuns.$inferInsert;
export type HarnessSubjectEvalResultRow =
	typeof harnessSubjectEvalResults.$inferSelect;
export type NewHarnessSubjectEvalResultRow =
	typeof harnessSubjectEvalResults.$inferInsert;
export type HarnessSubjectEvalRunRow =
	typeof harnessSubjectEvalRuns.$inferSelect;
export type NewHarnessSubjectEvalRunRow =
	typeof harnessSubjectEvalRuns.$inferInsert;
