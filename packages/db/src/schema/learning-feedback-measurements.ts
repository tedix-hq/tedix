import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	LEARNING_CHANGE_KINDS,
	LEARNING_MEASUREMENT_WINDOWS,
	LEARNING_SUBJECT_KINDS,
} from "@tedix/api-contract/schemas/learning-feedback";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { learningInteractionEvents } from "./learning-feedback";
import { organizations } from "./organizations";

export const learningFeedbackAttributions = sqliteTable(
	"learning_feedback_attributions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		clientAttributionId: text("client_attribution_id").notNull(),
		feedbackEventId: text("feedback_event_id")
			.notNull()
			.references(() => learningInteractionEvents.id, { onDelete: "cascade" }),
		subjectKind: text("subject_kind", {
			enum: LEARNING_SUBJECT_KINDS,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		changeKind: text("change_kind", { enum: LEARNING_CHANGE_KINDS }).notNull(),
		rationale: text("rationale"),
		evidenceRefs: text("evidence_refs", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_learning_attr_org_client_event").on(
			table.organizationId,
			table.clientAttributionId,
			table.feedbackEventId,
		),
		index("idx_learning_attr_subject").on(
			table.organizationId,
			table.subjectKind,
			table.subjectId,
		),
		index("idx_learning_attr_event").on(table.feedbackEventId),
	],
);

export const learningFeedbackMeasurements = sqliteTable(
	"learning_feedback_measurements",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		clientMeasurementId: text("client_measurement_id").notNull(),
		attributionId: text("attribution_id")
			.notNull()
			.references(() => learningFeedbackAttributions.id, {
				onDelete: "cascade",
			}),
		windowKind: text("window_kind", {
			enum: LEARNING_MEASUREMENT_WINDOWS,
		}).notNull(),
		windowStart: text("window_start").notNull(),
		windowEnd: text("window_end").notNull(),
		opportunityCount: integer("opportunity_count").notNull(),
		recurrenceCount: integer("recurrence_count").notNull(),
		successCount: integer("success_count").notNull().default(0),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_learning_measure_org_client").on(
			table.organizationId,
			table.clientMeasurementId,
		),
		index("idx_learning_measure_attr_window").on(
			table.attributionId,
			table.windowKind,
			table.windowEnd,
		),
	],
);

export type LearningFeedbackAttributionRow =
	typeof learningFeedbackAttributions.$inferSelect;
export type NewLearningFeedbackAttribution =
	typeof learningFeedbackAttributions.$inferInsert;
export type LearningFeedbackMeasurementRow =
	typeof learningFeedbackMeasurements.$inferSelect;
export type NewLearningFeedbackMeasurement =
	typeof learningFeedbackMeasurements.$inferInsert;
