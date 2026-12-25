/**
 * Local agent session status board.
 *
 * One row per local coding-agent session (Claude Code, Codex) that a human
 * runs on their own machine. The Tedix plugin reports the session's state at
 * each turn boundary so the human can see which sessions need them. Rows are
 * private to the reporting user inside one organization; the board derives
 * `idle` from age when it is read, so nothing here is swept. A session bound to
 * a Work project is also listed among that project's contributors.
 */

import type { WorkAgentSessionHarnessSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { z } from "zod";
import { sql } from "drizzle-orm";
import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export type WorkAgentSessionHarness = z.infer<
	typeof WorkAgentSessionHarnessSchema
>;

export const WORK_AGENT_SESSION_STATE_VALUES = [
	"needs_you",
	"error",
	"done",
	"working",
	"ended",
] as const;
export type WorkAgentSessionState =
	(typeof WORK_AGENT_SESSION_STATE_VALUES)[number];

export interface LaneTelemetry {
	executor: WorkAgentSessionHarness;
	model: string | null;
	provider: string | null;
	reasoningEffort: string | null;
	brief: string;
	startedAt: string;
	finishedAt: string | null;
	heartbeatAt: string;
	outcome: "succeeded" | "stopped" | "failed" | null;
	finalMessage: string;
	tools: Record<string, number>;
	usage: {
		input: number;
		cached: number;
		output: number;
		reasoning: number;
	} | null;
	usageSamples?: Array<{
		model: string;
		granularity?: "request" | "aggregate";
		input: number;
		cached: number;
		output: number;
		reasoning: number;
		cacheWrite: number;
	}>;
	shas: string[];
	workItems: string[];
	corrections: string[];
	source: "wrapper" | "hook" | "import" | "runtime";
	rateScope?: string;
	estimatedCostUsd: number | null;
	rateVersionId: string | null;
	rateVersionIds?: string[];
	estimatedAt?: string;
	lesson: string | null;
	lessonStatus: "pending" | "extracted" | "unavailable";
}

/**
 * True for every session: `last_event_at` is text and never null, and no text
 * sorts before the empty string. It is the WHERE of
 * idx_work_agent_sessions_org_project_last_event and of the one read that uses
 * it, word for word. SQLite offers a partial index only to a query that states
 * the index's condition, so no other read of sessions can be planned onto it.
 * The unary plus stops SQLite from taking this as the start of a range.
 */
export const anyWorkAgentSessionReport = sql`+last_event_at >= ''`;

export const workAgentSessions = sqliteTable(
	"work_agent_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** Canonical Tedix user id of the human who runs the session. */
		userId: text("user_id").notNull(),
		harness: text("harness").$type<WorkAgentSessionHarness>().notNull(),
		/** The host's own session id, such as Claude Code `session_id`. */
		sessionKey: text("session_key").notNull(),
		label: text("label").notNull().default(""),
		telemetry: text("telemetry", { mode: "json" }).$type<LaneTelemetry>(),
		/**
		 * Work project the session's checkout is bound to, if any. A plain column,
		 * not a foreign key: adding one would rebuild this existing table. The
		 * report handler accepts only a project of the session's organization.
		 */
		projectId: text("project_id"),
		/** Work Item the session has selected, if any (same rule). */
		workItemId: text("work_item_id"),
		/** Computer a person started the session on; null for Tedix lanes. */
		machineName: text("machine_name"),
		state: text("state", { enum: WORK_AGENT_SESSION_STATE_VALUES }).notNull(),
		summary: text("summary").notNull().default(""),
		/** When the stored state last changed (ISO 8601). */
		stateSince: text("state_since").notNull(),
		/** When the plugin last reported anything for this session (ISO 8601). */
		lastEventAt: text("last_event_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_work_agent_sessions_org_harness_session").on(
			table.organizationId,
			table.harness,
			table.sessionKey,
		),
		uniqueIndex("uniq_work_agent_sessions_org_user_harness_session").on(
			table.organizationId,
			table.userId,
			table.harness,
			table.sessionKey,
		),
		index("idx_work_agent_sessions_org_user_last_event").on(
			table.organizationId,
			table.userId,
			table.lastEventAt,
		),
		// Office ownership checks look one Attempt's session key up per user.
		index("idx_work_agent_sessions_org_user_session").on(
			table.organizationId,
			table.userId,
			table.sessionKey,
		),
		index("idx_work_agent_sessions_org_project").on(
			table.organizationId,
			table.projectId,
		),
		// The stalled-work inventory reads a project's latest report from the
		// end of this index, not every session of the project.
		index("idx_work_agent_sessions_org_project_last_event")
			.on(table.organizationId, table.projectId, table.lastEventAt)
			.where(anyWorkAgentSessionReport),
	],
);

export type WorkAgentSessionRow = typeof workAgentSessions.$inferSelect;
export type NewWorkAgentSessionRow = typeof workAgentSessions.$inferInsert;
