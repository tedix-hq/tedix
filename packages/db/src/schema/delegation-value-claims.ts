import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { competencyObservations } from "./competency-observations";
import { organizations } from "./organizations";
import { tedis } from "./tedis";
import { workItems } from "./work-items";

/**
 * Organization-wide economic identity ledger for delegation-yield claims.
 * A business outcome and its accounting evidence may be attributed once,
 * to one proof-certified Work Item and its accountable tedi executor.
 */
export const delegationValueClaims = sqliteTable(
	"delegation_value_claims",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		observationId: text("observation_id")
			.notNull()
			.references(() => competencyObservations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id")
			.notNull()
			.references(() => workItems.id, { onDelete: "restrict" }),
		evaluationRunId: text("evaluation_run_id").notNull(),
		executorType: text("executor_type", { enum: ["tedi"] })
			.notNull()
			.default("tedi"),
		executorId: text("executor_id").notNull(),
		valueEventId: text("value_event_id").notNull(),
		valueEvidenceRef: text("value_evidence_ref").notNull(),
		valueMinorUnits: integer("value_minor_units").notNull(),
		currency: text("currency").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_delegation_value_claim_observation").on(
			table.organizationId,
			table.observationId,
		),
		uniqueIndex("uniq_delegation_value_claim_event").on(
			table.organizationId,
			table.valueEventId,
		),
		uniqueIndex("uniq_delegation_value_claim_evidence").on(
			table.organizationId,
			table.valueEvidenceRef,
		),
		index("idx_delegation_value_claim_tedi").on(
			table.organizationId,
			table.tediId,
			table.createdAt,
		),
		check(
			"chk_delegation_value_claim_executor",
			sql`${table.executorType} = 'tedi' AND ${table.executorId} = ${table.tediId}`,
		),
		check(
			"chk_delegation_value_claim_value",
			sql`${table.valueMinorUnits} >= 0 AND ${table.valueMinorUnits} <= 9000000000`,
		),
		check(
			"chk_delegation_value_claim_currency",
			sql`length(${table.currency}) = 3 AND ${table.currency} = upper(${table.currency})`,
		),
		check(
			"chk_delegation_value_claim_identity",
			sql`length(${table.valueEventId}) > 0 AND length(${table.valueEventId}) <= 200 AND length(${table.valueEvidenceRef}) > 0 AND length(${table.valueEvidenceRef}) <= 500`,
		),
	],
);
