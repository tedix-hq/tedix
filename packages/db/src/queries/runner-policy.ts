import { and, desc, eq, lt } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../query-client";
import { runnerPolicyRevisions as revisions } from "../schema-pg/runner-policy";

const revisionFields = {
	revision: revisions.revision,
	policy: revisions.policy,
	updatedAt: revisions.updatedAt,
	updatedBy: revisions.updatedBy,
};

export function listRunnerPolicyRevisions(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
	beforeRevision?: number,
) {
	const pg = db as unknown as PostgresJsDatabase;
	return pg
		.select(revisionFields)
		.from(revisions)
		.where(
			and(
				eq(revisions.organizationId, organizationId),
				beforeRevision === undefined
					? undefined
					: lt(revisions.revision, beforeRevision),
			),
		)
		.orderBy(desc(revisions.revision))
		.limit(limit);
}

export async function appendRunnerPolicyRevision(
	db: DbQueryClient,
	{
		organizationId,
		expectedRevision,
		policy,
		updatedAt,
		updatedBy,
	}: {
		organizationId: string;
		expectedRevision: number;
		policy: OrganizationRunnerPolicy;
		updatedAt: string;
		updatedBy: string;
	},
) {
	const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
	if ((current?.revision ?? 0) !== expectedRevision) return;

	const pg = db as unknown as PostgresJsDatabase;
	// Both concurrent writers target the same organization and next revision.
	const [saved] = await pg
		.insert(revisions)
		.values({
			organizationId,
			revision: expectedRevision + 1,
			policy,
			updatedAt,
			updatedBy,
		})
		.onConflictDoNothing()
		.returning(revisionFields);
	return saved;
}
