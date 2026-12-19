import { sql } from "drizzle-orm";
import { index, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export type OptimizationSignalType =
	| "repeated_correction"
	| "understanding_gap"
	| "efficiency_regression"
	| "confidence_mismatch"
	| "judgment_override"
	| "error_rate_increase"
	| "unused_capability"
	| "cross_tedi_delta"
	| "compiled_pattern"
	| "approval_fatigue";

export const OPTIMIZATION_SIGNAL_TYPES = [
	"repeated_correction",
	"understanding_gap",
	"efficiency_regression",
	"confidence_mismatch",
	"judgment_override",
	"error_rate_increase",
	"unused_capability",
	"cross_tedi_delta",
	"compiled_pattern",
	"approval_fatigue",
] as const;

export type OptimizationSignalSource =
	| "self_detected"
	| "human_feedback"
	| "cross_tedi"
	| "metric_alert"
	| "atlas_compilation";

export const OPTIMIZATION_SIGNAL_SOURCES = [
	"self_detected",
	"human_feedback",
	"cross_tedi",
	"metric_alert",
	"atlas_compilation",
] as const;

export type OptimizationSignalStatus =
	| "detected"
	| "proposed"
	| "approved"
	| "executing"
	| "completed"
	| "dismissed";

export const OPTIMIZATION_SIGNAL_STATUSES = [
	"detected",
	"proposed",
	"approved",
	"executing",
	"completed",
	"dismissed",
] as const;

export const tediOptimizationSignals = sqliteTable(
	"tedi_optimization_signals",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),

		type: text("type", {
			enum: [
				"repeated_correction",
				"understanding_gap",
				"efficiency_regression",
				"confidence_mismatch",
				"judgment_override",
				"error_rate_increase",
				"unused_capability",
				"cross_tedi_delta",
				"compiled_pattern",
				"approval_fatigue",
			],
		}).notNull(),

		source: text("source", {
			enum: [
				"self_detected",
				"human_feedback",
				"cross_tedi",
				"metric_alert",
				"atlas_compilation",
			],
		}).notNull(),

		domain: text("domain").notNull(),
		evidence: text("evidence", { mode: "json" }).$type<string[]>().notNull(),
		suggestedAction: text("suggested_action").notNull(),

		estimatedImpact: real("estimated_impact").notNull().default(0.5),
		estimatedEffort: real("estimated_effort").notNull().default(0.5),
		roi: real("roi").notNull().default(1.0),

		status: text("status", {
			enum: [
				"detected",
				"proposed",
				"approved",
				"executing",
				"completed",
				"dismissed",
			],
		})
			.notNull()
			.default("detected"),

		resolvedAt: text("resolved_at"),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_optimization_signals_tedi").on(table.tediId),
		index("idx_optimization_signals_org").on(table.organizationId),
		index("idx_optimization_signals_status").on(table.status),
		index("idx_optimization_signals_roi").on(table.roi),
	],
);

export type TediOptimizationSignal =
	typeof tediOptimizationSignals.$inferSelect;
export type NewTediOptimizationSignal =
	typeof tediOptimizationSignals.$inferInsert;
