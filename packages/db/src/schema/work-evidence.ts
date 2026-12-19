import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { workAttempts } from "./work-attempts";
import { WORK_ACTOR_TYPE_VALUES } from "./work-item-enums";
import { workItems } from "./work-items";

export const WORK_EVIDENCE_DISPOSITION_VALUES = [
	"pending",
	"accepted",
	"rejected",
	"superseded",
] as const;
export type WorkEvidenceDisposition =
	(typeof WORK_EVIDENCE_DISPOSITION_VALUES)[number];

export const workEvidence = sqliteTable(
	"work_evidence",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		attemptId: text("attempt_id").references(() => workAttempts.id, {
			onDelete: "set null",
		}),
		claimKey: text("claim_key").notNull(),
		kind: text("kind").notNull(),
		uri: text("uri").notNull(),
		digest: text("digest"),
		mediaType: text("media_type"),
		label: text("label"),
		submittedByType: text("submitted_by_type", {
			enum: WORK_ACTOR_TYPE_VALUES,
		}).notNull(),
		submittedById: text("submitted_by_id").notNull(),
		submittedBySessionId: text("submitted_by_session_id"),
		disposition: text("disposition", {
			enum: WORK_EVIDENCE_DISPOSITION_VALUES,
		})
			.notNull()
			.default("pending"),
		reviewedByType: text("reviewed_by_type", {
			enum: WORK_ACTOR_TYPE_VALUES,
		}),
		reviewedById: text("reviewed_by_id"),
		reviewedBySessionId: text("reviewed_by_session_id"),
		reviewReason: text("review_reason"),
		submittedAt: text("submitted_at").notNull(),
		reviewedAt: text("reviewed_at"),
		version: integer("version").notNull().default(1),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(table) => [
		foreignKey({
			name: "fk_work_evidence_item_org",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		index("idx_work_evidence_item_disposition").on(
			table.orgId,
			table.workItemId,
			table.disposition,
		),
		index("idx_work_evidence_attempt").on(table.attemptId),
		// Auto-save thinning asks whether any evidence cites a revision by URI.
		index("idx_work_evidence_uri").on(table.uri),
		uniqueIndex("uniq_work_evidence_observation").on(
			table.orgId,
			table.workItemId,
			table.claimKey,
			table.uri,
			sql`coalesce(${table.digest}, '')`,
		),
		check(
			"chk_work_evidence_review_state",
			sql`(${table.disposition} = 'pending' AND ${table.reviewedAt} IS NULL AND ${table.reviewedByType} IS NULL AND ${table.reviewedById} IS NULL) OR (${table.disposition} != 'pending' AND ${table.reviewedAt} IS NOT NULL AND ${table.reviewedByType} IS NOT NULL AND ${table.reviewedById} IS NOT NULL)`,
		),
	],
);

export type WorkEvidence = typeof workEvidence.$inferSelect;
export type NewWorkEvidence = typeof workEvidence.$inferInsert;
