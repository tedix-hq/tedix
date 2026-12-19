import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { workAttempts } from "./work-attempts";
import { WORK_ACTOR_TYPE_VALUES } from "./work-item-enums";
import { workItems } from "./work-items";

export const workEvents = sqliteTable(
	"work_events",
	{
		sequence: integer("sequence").primaryKey({ autoIncrement: true }),
		id: text("id").notNull().unique(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		// Maintained from the current item by migration-installed triggers.
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		attemptId: text("attempt_id").references(() => workAttempts.id, {
			onDelete: "set null",
		}),
		eventType: text("event_type").notNull(),
		actorType: text("actor_type", {
			enum: WORK_ACTOR_TYPE_VALUES,
		}).notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		payload: text("payload", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		occurredAt: text("occurred_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_event_item_org",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		// Global commitment polling filters time before joining Work and tedis.
		index("idx_work_events_occurred").on(table.occurredAt),
		// History indexes include the tie breaker to avoid sorting a feed page.
		index("idx_work_events_org_occurred").on(
			table.orgId,
			table.occurredAt,
			table.id,
		),
		index("idx_work_events_project_occurred").on(
			table.orgId,
			table.projectId,
			table.occurredAt,
			table.id,
		),
		index("idx_work_events_objective_occurred").on(
			table.orgId,
			table.objectiveId,
			table.occurredAt,
			table.id,
		),
		index("idx_work_events_project_sequence").on(
			table.orgId,
			table.projectId,
			table.sequence,
		),
		index("idx_work_events_objective_sequence").on(
			table.orgId,
			table.objectiveId,
			table.sequence,
		),
		index("idx_work_events_item_sequence").on(
			table.orgId,
			table.workItemId,
			table.sequence,
		),
		// Owner delegation and planning receipts read only these lifecycle events
		// of one item; the item index walked every event it ever had.
		index("idx_work_events_item_lifecycle")
			.on(table.orgId, table.workItemId, table.occurredAt)
			.where(
				sql`event_type IN ('work.created', 'work.accepted', 'work.specification_updated')`,
			),
		index("idx_work_events_attempt_sequence").on(
			table.attemptId,
			table.sequence,
		),
		// Agent side-effect policy reads one event type per org on every call.
		index("idx_work_events_org_type_actor").on(
			table.orgId,
			table.eventType,
			table.actorType,
		),
		// The Office timeline reads a few event types inside a time window per org.
		index("idx_work_events_org_type_occurred").on(
			table.orgId,
			table.eventType,
			table.occurredAt,
		),
		// The lease sweep reads stopped lanes across tenants in sequence order.
		// The platform-wide personal-agent email sweep has no org; without this it
		// scanned every work event on each run (99k rows per call on 7 Nov).
		index("idx_work_events_personal_outcome_sequence")
			.on(table.sequence)
			.where(sql`event_type = 'personal_agent.outcome_recorded'`),
		index("idx_work_events_stopped_lane_sequence")
			.on(table.sequence)
			.where(sql`event_type IN ('lane.stale', 'attempt.expired')`),
	],
);

export type WorkEvent = typeof workEvents.$inferSelect;
export type NewWorkEvent = typeof workEvents.$inferInsert;
