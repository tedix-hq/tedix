import { and, eq, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../query-client";
import { workItemStoredColumns as d1StoredColumns } from "../schema/work-items";
import {
	insertObservation,
	type ObservationInput,
	recordCiFailure,
	selectRepositoryObservation,
} from "./repository-observation-storage";
import { observerFlag, reportFlag } from "./repository-observer";
import {
	pendingObservation,
	settleableObservation,
	settlementValues,
	unappliedLesson,
} from "./repository-observer-settlement";
import { selectedStoredColumns } from "./work-items/factory-state";
import { appendOpenShipAlert } from "./work-items/ship-alerts";
import { jsonRead, jsonWrite } from "../core-store/pg-sql";
import { workItemComments, workItems } from "../schema-pg/core";

/** Observation state lives on canonical Work; repeated failures add evidence there. */
export async function createRepositoryObservation(
	db: DbQueryClient,
	input: ObservationInput,
) {
	const shipEvent = input.metadata.event as
		| {
				kind?: string;
				repository?: string;
				branch?: string;
				surface?: string;
				sha?: string;
				evidenceUrl?: string;
				occurredAt?: string;
		  }
		| undefined;
	const incidentKey = input.metadata.ciIncidentKey;
	if (
		shipEvent?.kind === "ci_red" &&
		typeof incidentKey === "string" &&
		shipEvent.sha &&
		shipEvent.evidenceUrl
	)
		return recordCiFailure(db, input, incidentKey, {
			sha: shipEvent.sha,
			runUrl: shipEvent.evidenceUrl,
			occurredAt: shipEvent.occurredAt ?? input.now,
		});
	if (
		shipEvent?.kind === "ship_red" &&
		shipEvent.repository &&
		shipEvent.branch &&
		shipEvent.surface &&
		shipEvent.sha &&
		shipEvent.evidenceUrl
	) {
		const existing = await appendOpenShipAlert(db, {
			orgId: input.orgId,
			scope: and(
				eq(workItems.projectId, input.projectId),
				sql`${observerFlag(db)} = 1`,
				sql`${jsonRead(workItems.metadata, ["event", "kind"])} = 'ship_red'`,
				sql`${jsonRead(workItems.metadata, ["event", "repository"])} = ${shipEvent.repository}`,
				sql`${jsonRead(workItems.metadata, ["event", "branch"])} = ${shipEvent.branch}`,
				sql`${jsonRead(workItems.metadata, ["event", "surface"])} = ${shipEvent.surface}`,
			),
			sha: shipEvent.sha,
			runUrl: shipEvent.evidenceUrl,
			now: input.now,
			metadata: { occurredAt: shipEvent.occurredAt ?? input.now },
		});
		if (existing) return existing;
	}
	await insertObservation(db, input, `repository-observer:${input.id}`);
	return getRepositoryObservation(db, input.orgId, input.id);
}

export async function getRepositoryObservation(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const [row] = await selectRepositoryObservation(db, orgId, id);
	return row ?? null;
}

export async function pendingRepositoryObservations(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
) {
	return db
		.select(selectedStoredColumns(workItems, d1StoredColumns))
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.projectId, projectId),
				sql`${observerFlag(db)} = 1`,
				sql`${observationReport()} IS NULL`,
				pendingObservation(),
			),
		)
		.orderBy(workItems.createdAt)
		.limit(100);
}
/** Comment and diagnosis commit together; first report wins even on concurrent delivery. */
export async function reportRepositoryObservation(
	db: DbQueryClient,
	input: {
		orgId: string;
		id: string;
		workItemId: string;
		authorId: string;
		body: string;
		report: JsonValue;
		now: string;
	},
) {
	const predicate = and(
		eq(workItems.orgId, input.orgId),
		eq(workItems.id, input.id),
		sql`${observationReport()} IS NULL`,
	);
	return db.batch([
		db
			.insert(workItemComments)
			.values({
				id: input.id,
				orgId: input.orgId,
				workItemId: input.workItemId,
				authorType: "tedi",
				authorId: input.authorId,
				body: input.body,
				metadata: { repositoryObservationId: input.id, report: input.report },
				createdAt: input.now,
			})
			.onConflictDoNothing(),
		db
			.update(workItems)
			.set({
				metadata: sql`${workItems.metadata} || jsonb_build_object('report', (SELECT c.metadata -> 'report' FROM work_item_comments c WHERE c.org_id = ${input.orgId} AND c.id = ${input.id}), 'diagnosedAt', ${input.now}::text)`,
				updatedAt: input.now,
			})
			.where(predicate),
		db
			.update(workItems)
			.set({
				metadata: jsonWrite(
					jsonWrite(workItems.metadata, ["latestReport"], input.report),
					["lastDiagnosedAt"],
					input.now,
				),
				updatedAt: input.now,
			})
			.where(and(eq(workItems.orgId, input.orgId), eq(workItems.id, input.id))),
		db
			.update(workItems)
			.set({
				disposition: "proposed",
				cancelledAt: null,
				version: sql`${workItems.version} + 1`,
				metadata: sql`${workItems.metadata} - 'settleReason' - 'settledAt'`,
			})
			.where(
				and(
					eq(workItems.orgId, input.orgId),
					eq(workItems.id, input.id),
					sql`${workItems.disposition} = 'cancelled'`,
					sql`${jsonRead(workItems.metadata, ["settleReason"])} = 'advisory push observation'`,
					unappliedLesson(),
				),
			),
		db
			.update(workItems)
			.set(
				settlementValues(
					input.now,
					sql`CASE WHEN ${jsonRead(workItems.metadata, ["event", "kind"])} = 'push' THEN 'push observation reported; diagnosis retained' ELSE 'no action needed: observer reported clear' END`,
				),
			)
			.where(
				and(
					eq(workItems.orgId, input.orgId),
					eq(workItems.id, input.id),
					settleableObservation(db, input.now),
					sql`NOT (${unappliedLesson()})`,
					sql`(${jsonRead(workItems.metadata, ["event", "kind"])} = 'push' OR ${reportFlag(workItems.metadata, ["latestReport", "stillRed"])} = 0)`,
				),
			),
	]);
}

function observationReport() {
	return jsonRead(workItems.metadata, ["report"]);
}
