import { and, desc, eq } from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { tediArtifacts } from "../../schema-pg/tables/tedis";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export type TediArtifactRow = typeof tediArtifacts.$inferSelect;

export async function listTediArtifacts(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		tediId: string;
		runIds: string[];
		limit: number;
	} & TenantScope,
): Promise<TediArtifactRow[]> {
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.runIds.length === 0) return [];
	return db
		.select()
		.from(tediArtifacts)
		.where(
			and(
				...(input.organizationId
					? [eq(tediArtifacts.organizationId, input.organizationId)]
					: []),
				eq(tediArtifacts.tediId, input.tediId),
				anyIds(tediArtifacts.runId, [...new Set(input.runIds)]),
			),
		)
		.orderBy(desc(tediArtifacts.createdAt), desc(tediArtifacts.id))
		.limit(input.limit);
}

/** Read one artifact by its stable id, organization and owning tedi. */
export async function getTediArtifactById(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		tediId: string;
		artifactId: string;
	} & TenantScope,
): Promise<TediArtifactRow | undefined> {
	input = { ...input, ...normalizeTenantScope(input) };
	const [row] = await db
		.select()
		.from(tediArtifacts)
		.where(
			and(
				...(input.organizationId
					? [eq(tediArtifacts.organizationId, input.organizationId)]
					: []),
				eq(tediArtifacts.tediId, input.tediId),
				eq(tediArtifacts.id, input.artifactId),
			),
		)
		.limit(1);
	return row;
}
