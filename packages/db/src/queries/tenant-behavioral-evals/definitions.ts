import type { TenantBehavioralEvalRevisionSpec } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { and, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	tenantBehavioralEvalDefinitions as definitions,
	tenantBehavioralEvalRevisions as revisions,
} from "../../schema/tenant-behavioral-evals";

export async function createTenantBehavioralEval(
	db: DbQueryClient,
	input: {
		id: string;
		revisionId: string;
		organizationId: string;
		tediId: string;
		name: string;
		spec: TenantBehavioralEvalRevisionSpec;
	},
) {
	const now = new Date().toISOString();
	await db.batch([
		db.insert(definitions).values({
			id: input.id,
			organizationId: input.organizationId,
			tediId: input.tediId,
			name: input.name,
			latestRevision: 1,
			createdAt: now,
		}),
		db.insert(revisions).values({
			id: input.revisionId,
			organizationId: input.organizationId,
			definitionId: input.id,
			revision: 1,
			spec: input.spec,
			createdAt: now,
		}),
	]);
	return {
		definition: {
			id: input.id,
			organizationId: input.organizationId,
			tediId: input.tediId,
			name: input.name,
			latestRevision: 1,
			createdAt: now,
		},
		revision: {
			id: input.revisionId,
			definitionId: input.id,
			organizationId: input.organizationId,
			revision: 1,
			spec: input.spec,
			createdAt: now,
		},
	};
}

export async function getTenantBehavioralEval(
	db: DbQueryClient,
	organizationId: string,
	definitionId: string,
) {
	const [definition] = await db
		.select()
		.from(definitions)
		.where(
			and(
				eq(definitions.organizationId, organizationId),
				eq(definitions.id, definitionId),
			),
		)
		.limit(1);
	if (!definition) return undefined;
	return {
		...definition,
		revisions: await db
			.select()
			.from(revisions)
			.where(
				and(
					eq(revisions.organizationId, organizationId),
					eq(revisions.definitionId, definitionId),
				),
			)
			.orderBy(desc(revisions.revision)),
	};
}

export async function listTenantBehavioralEvals(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
) {
	return db
		.select()
		.from(definitions)
		.where(eq(definitions.organizationId, organizationId))
		.orderBy(desc(definitions.createdAt))
		.limit(Math.min(100, limit));
}
