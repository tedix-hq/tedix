/**
 * Routing mode settings and Clef's tool picks.
 *
 * `routing_mode_settings` holds one mode per organization, project or Work
 * Item (Adaptive, Quality or Economy); the narrowest one applies. The
 * organization row also carries the Economy success floor.
 *
 * `routing_decisions` records every tool pick Clef made for a runner, with
 * the mode that applied and the evidence or failure reason, so owners can see
 * what was picked and why and the nightly retune can learn from it.
 *
 * Query owners: packages/db/src/queries/routing-mode/.
 */

import type { RoutingDecisionDetail } from "@tedix/api-contract/schemas/routing-mode";
import type {
	RoutingProfilePatch,
	RoutingProfileScope,
} from "@tedix/api-contract/schemas/routing-profile";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const ROUTING_MODES = ["adaptive", "quality", "economy"] as const;
export const ROUTING_MODE_SCOPES = [
	"organization",
	"project",
	"work_item",
] as const;

export const routingModeSettings = sqliteTable(
	"routing_mode_settings",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		scope: text("scope", { enum: ROUTING_MODE_SCOPES }).notNull(),
		/** The organization, project or Work Item id. */
		scopeId: text("scope_id").notNull(),
		mode: text("mode", { enum: ROUTING_MODES }).notNull(),
		/** Organization rows only: Economy's lowest acceptable success rate. */
		economySuccessFloor: real("economy_success_floor"),
		/** Project name or Work Item title when the pin was set. */
		label: text("label"),
		updatedBy: text("updated_by"),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("routing_mode_settings_scope_unique").on(
			table.organizationId,
			table.scope,
			table.scopeId,
		),
	],
);

export const routingDecisions = sqliteTable(
	"routing_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id"),
		workTitle: text("work_title"),
		mode: text("mode", { enum: ROUTING_MODES }).notNull(),
		modeSource: text("mode_source", {
			enum: ["default", ...ROUTING_MODE_SCOPES],
		}).notNull(),
		status: text("status", { enum: ["ok", "unavailable"] }).notNull(),
		executor: text("executor"),
		likelihood: real("likelihood"),
		offered: text("offered", { mode: "json" }).$type<string[]>().notNull(),
		model: text("model").notNull(),
		latencyMs: integer("latency_ms").notNull(),
		decider: text("decider", { enum: ["Clef", "Jev"] }),
		workVersion: integer("work_version"),
		detail: text("detail", { mode: "json" }).$type<RoutingDecisionDetail>(),
		fingerprint: text("fingerprint"),
		reason: text("reason"),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		index("routing_decisions_item_created_idx").on(
			table.organizationId,
			table.workItemId,
			table.createdAt,
			table.id,
		),
		index("routing_decisions_org_created_idx").on(
			table.organizationId,
			table.createdAt,
		),
	],
);

export type RoutingModeSettingRow = typeof routingModeSettings.$inferSelect;
export type RoutingDecisionRow = typeof routingDecisions.$inferSelect;

export const routingProfiles = sqliteTable(
	"routing_profiles",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		scope: text("scope").$type<RoutingProfileScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		patch: text("patch", { mode: "json" }).$type<RoutingProfilePatch>(),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.organizationId, table.scope, table.scopeId] }),
	],
);

export const ROUTING_CALIBRATION_ACTIONS = [
	"adjusted",
	"rolled_back",
	"cleared",
] as const;

/**
 * The nightly routing calibration's corrections, one appended row per change.
 * A route's expected success on a kind of Work is shifted by the latest row's
 * `offset`; earlier rows keep every previous value and the reason it changed.
 */
export const routingCalibrationAdjustments = sqliteTable(
	"routing_calibration_adjustments",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** Tool, model and effort, as `routeLabel` spells them. */
		route: text("route").notNull(),
		workKind: text("work_kind").notNull(),
		action: text("action", { enum: ROUTING_CALIBRATION_ACTIONS }).notNull(),
		/** Added to the route's estimated success, as a fraction. */
		offset: real("success_offset").notNull(),
		previousOffset: real("previous_success_offset").notNull(),
		sampleCount: integer("sample_count").notNull(),
		/** Mean estimate before calibration over the measured picks. */
		meanEstimate: real("mean_estimate"),
		actualRate: real("actual_rate"),
		reason: text("reason").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		index("routing_calibration_adjustments_key_idx").on(
			table.organizationId,
			table.workKind,
			table.route,
			table.createdAt,
		),
	],
);

export type RoutingCalibrationAdjustmentRow =
	typeof routingCalibrationAdjustments.$inferSelect;

/** One route's settled-Attempt counts, as the routing outcome summary returns it. */
export interface RoutingOutcomeSummary {
	tool: string | null;
	model: string | null;
	effort: string | null;
	provider: string | null;
	attempts: number;
	verifiedSuccesses: number;
	selfReportedSuccesses: number;
	successes: number;
	weightedAttempts: number;
	weightedSuccesses: number;
	costMicros: number;
	pricedAttempts: number;
	tokensIn: number;
	tokensOut: number;
	/** Summed wall time of the Attempts that recorded one; older snapshots omit it. */
	wallTimeMs?: number;
	/** Attempts that recorded a wall time; older snapshots omit it. */
	timedAttempts?: number;
	/** Failures kept out of `attempts`; older snapshots omit them. */
	excludedFailures?: {
		dispatch: number;
		infrastructure: number;
		unknown: number;
	};
	/** Every settled result, including the excluded failures. */
	rawAttempts?: number;
}

/**
 * The 30-day routing outcome summary for one organization and filter, so a
 * tool choice reads one row instead of aggregating `work_attempt_outcomes`.
 * A choice that finds an Attempt settled after `source_finished_at`, or a
 * stale row, clears `computed_at`; the routing-outcome-snapshots cron path
 * recomputes such rows, and `refreshing_until` lets one refresh run at a time.
 */
export const routingOutcomeSnapshots = sqliteTable(
	"routing_outcome_snapshots",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** The summary's filter: kind of Work, Checks, viewer and task features. */
		scopeKey: text("scope_key").notNull(),
		/** Null until the first refresh finishes. */
		summary: text("summary", { mode: "json" }).$type<RoutingOutcomeSummary[]>(),
		/** Latest settled Attempt's finish time the summary includes. */
		sourceFinishedAt: text("source_finished_at"),
		/** Null until a refresh finishes, and again once a choice requests one. */
		computedAt: text("computed_at"),
		refreshingUntil: text("refreshing_until"),
	},
	(table) => [primaryKey({ columns: [table.organizationId, table.scopeKey] })],
);

export type RoutingOutcomeSnapshotRow =
	typeof routingOutcomeSnapshots.$inferSelect;
