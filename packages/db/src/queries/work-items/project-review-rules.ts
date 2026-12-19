import { and, eq, inArray } from "drizzle-orm";
import {
	ProjectReviewRuleSchema,
	type ProjectReviewRule,
} from "@tedix/api-contract/schemas/work-attention";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { projects as d1Projects } from "../../schema/projects";

export async function getProjectReviewRules(
	db: DbQueryClient,
	orgId: string,
	projectIds: readonly (string | null)[],
) {
	const ids = [...new Set(projectIds.filter((id): id is string => !!id))];
	if (!ids.length)
		return new Map<
			string,
			{ name: string; rule: ProjectReviewRule | undefined }
		>();
	const projects = coreTable(db, d1Projects);
	const rows = await db
		.select({
			id: projects.id,
			name: projects.name,
			metadata: projects.metadata,
		})
		.from(projects)
		.where(and(eq(projects.orgId, orgId), inArray(projects.id, ids)));
	return new Map(
		rows.map((row) => [
			row.id,
			{
				name: row.name,
				rule: ProjectReviewRuleSchema.safeParse(row.metadata?.reviewRule).data,
			},
		]),
	);
}
