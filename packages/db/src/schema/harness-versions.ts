import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
	HARNESS_PROMOTION_STATUS_VALUES,
	HARNESS_SUBJECT_KIND_VALUES,
} from "./harness-enums";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

/** Content-hashed snapshot of a tedi's harness config, with its promotion status and lineage. */
export const harnessVersions = sqliteTable(
	"harness_versions",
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
		/** Monotonic int or semver, as a string — caller picks the scheme. */
		version: text("version").notNull(),
		/** Runtime body class this version targets, if pinned (isolate/container). */
		runtimeKind: text("runtime_kind"),
		/** component-name → content-hash | version string (open record). */
		components: text("components", { mode: "json" })
			.$type<Record<string, string>>()
			.notNull()
			.default({}),
		/** Previous version this was forked/bumped from — lineage for diff/rollback. */
		parentVersionId: text("parent_version_id"),
		/** Why the version was bumped ("directive promoted", "model swap"). */
		reason: text("reason"),
		/** Artifacts commit SHA for the replayable source tree. */
		artifactCommitSha: text("artifact_commit_sha"),
		/** Trace-safety policy in force for trace writers under this version. */
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status", {
			enum: HARNESS_PROMOTION_STATUS_VALUES,
		})
			.notNull()
			.default("proposed"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_versions_tedi_created").on(
			table.tediId,
			table.createdAt,
		),
		// Per-tedi active-pointer lookup: filter by (tedi_id, promotion_status).
		index("idx_harness_versions_tedi_status").on(
			table.tediId,
			table.promotionStatus,
		),
		index("idx_harness_versions_org").on(table.orgId),
	],
);

/**
 * Forward subject-keyed harness version ledger for actors that are not tedis.
 *
 * `harness_versions` remains the live tedi-body table today. This table carries
 * the same version envelope behind an explicit `(subject_kind, subject_id)` key
 * so the Home Kernel can be versioned without fabricating a tedi row. For kernel
 * rows, `subject_id = kernel:{orgId}` and `tedi_id` is null.
 */
export const harnessSubjectVersions = sqliteTable(
	"harness_subject_versions",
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
		version: text("version").notNull(),
		runtimeKind: text("runtime_kind"),
		components: text("components", { mode: "json" })
			.$type<Record<string, string>>()
			.notNull()
			.default({}),
		parentVersionId: text("parent_version_id"),
		reason: text("reason"),
		artifactCommitSha: text("artifact_commit_sha"),
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status", {
			enum: HARNESS_PROMOTION_STATUS_VALUES,
		})
			.notNull()
			.default("proposed"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_harness_subject_versions_subject_created").on(
			table.subjectKind,
			table.subjectId,
			table.createdAt,
		),
		index("idx_harness_subject_versions_subject_status").on(
			table.subjectKind,
			table.subjectId,
			table.promotionStatus,
		),
		index("idx_harness_subject_versions_org").on(table.orgId),
		index("idx_harness_subject_versions_tedi").on(table.tediId),
	],
);

export type HarnessVersionRow = typeof harnessVersions.$inferSelect;
export type NewHarnessVersionRow = typeof harnessVersions.$inferInsert;
export type HarnessSubjectVersionRow =
	typeof harnessSubjectVersions.$inferSelect;
export type NewHarnessSubjectVersionRow =
	typeof harnessSubjectVersions.$inferInsert;
