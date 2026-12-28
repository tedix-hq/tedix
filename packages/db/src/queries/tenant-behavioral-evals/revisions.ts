import type { TenantBehavioralEvalRevisionSpec } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonParameter } from "../../core-store/pg-sql";
import {
	tenantBehavioralEvalDefinitions as definitions,
	tenantBehavioralEvalRevisions as revisions,
} from "../../schema-pg/tables/evaluations";

export async function reviseTenantBehavioralEval(
	db: DbQueryClient,
	input: {
		id: string;
		organizationId: string;
		definitionId: string;
		expectedVersion: number;
		spec: TenantBehavioralEvalRevisionSpec;
	},
) {
	const now = new Date().toISOString();
	const next = input.expectedVersion + 1;
	const updated = db
		.update(definitions)
		.set({ latestRevision: next })
		.where(
			and(
				eq(definitions.id, input.definitionId),
				eq(definitions.organizationId, input.organizationId),
				eq(definitions.latestRevision, input.expectedVersion),
			),
		);
	const inserted = db.insert(revisions).select(
		db
			.select({
				id: sql`${input.id}`.as("id"),
				organizationId: definitions.organizationId,
				definitionId: definitions.id,
				revision: sql<number>`${next}`.as("revision"),
				spec: sql<TenantBehavioralEvalRevisionSpec>`${jsonParameter(input.spec)}`.as(
					"spec",
				),
				createdAt: sql`${now}`.as("created_at"),
			})
			.from(definitions)
			.where(
				and(
					eq(definitions.id, input.definitionId),
					eq(definitions.organizationId, input.organizationId),
					eq(definitions.latestRevision, input.expectedVersion),
				),
			),
	);
	await db.batch([inserted, updated]);
	const [readback] = await db
		.select({ id: revisions.id })
		.from(revisions)
		.where(
			and(
				eq(revisions.id, input.id),
				eq(revisions.organizationId, input.organizationId),
				eq(revisions.definitionId, input.definitionId),
				eq(revisions.revision, next),
			),
		)
		.limit(1);
	if (!readback) return undefined;
	return {
		id: input.id,
		organizationId: input.organizationId,
		definitionId: input.definitionId,
		revision: next,
		spec: input.spec,
		createdAt: now,
	};
}

export async function getTenantBehavioralEvalRevision(
	db: DbQueryClient,
	organizationId: string,
	definitionId: string,
	revisionId: string,
) {
	const [row] = await db
		.select({ revision: revisions, tediId: definitions.tediId })
		.from(revisions)
		.innerJoin(
			definitions,
			and(
				eq(definitions.id, revisions.definitionId),
				eq(definitions.organizationId, revisions.organizationId),
			),
		)
		.where(
			and(
				eq(revisions.organizationId, organizationId),
				eq(revisions.definitionId, definitionId),
				eq(revisions.id, revisionId),
			),
		)
		.limit(1);
	return row;
}
