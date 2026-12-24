import { and, asc, eq, getColumns, like, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	type SkillRunArtifact,
	skillRunArtifacts as artifacts,
} from "../schema/cognitive";

/**
 * Artifact reads for one D1 log partition. A partition stores only the run ID,
 * so callers prove ownership on the core store first (`readScopedArtifactStores`).
 */
export function readPartitionArtifacts(
	store: DbQueryClient,
	runId: string,
	filter: { path?: string; pathPrefix?: string } = {},
): Promise<SkillRunArtifact[]> {
	return store
		.select()
		.from(artifacts)
		.where(
			and(
				eq(artifacts.runId, runId),
				filter.path === undefined ? undefined : eq(artifacts.path, filter.path),
				filter.pathPrefix === undefined
					? undefined
					: like(artifacts.path, `${filter.pathPrefix}%`),
			),
		)
		.orderBy(asc(artifacts.createdAt), asc(artifacts.path));
}

/** SQLite form of the operational body paths in `artifact-reads.ts`. */
function operationalBodyPath() {
	const { path } = artifacts;
	const epochPath = sql`substr(${path}, 8)`;
	const slash = sql`instr(${epochPath}, '/')`;
	const epoch = sql`substr(${epochPath}, 1, ${slash} - 1)`;
	const leaf = sql`substr(${epochPath}, ${slash} + 1)`;
	return or(
		eq(path, "timeline.json"),
		eq(path, "manifest.json"),
		sql`${path} glob 'steps/*'`,
		and(
			sql`${path} glob 'epochs/*/*'`,
			sql`${epoch} glob '[0-9]*' and ${epoch} not glob '*[^0-9]*'`,
			or(
				sql`${leaf} glob 'steps/*'`,
				sql`${leaf} = 'manifest.json'`,
				and(
					sql`${leaf} glob 'manifests/*.json'`,
					sql`length(${leaf}) = 79`,
					sql`substr(${leaf}, 11, 64) not glob '*[^a-f0-9]*'`,
				),
			),
		),
	);
}

/** The first `limit` artifacts of a run; the caller merges and offsets them. */
export function readPartitionArtifactsPage(
	store: DbQueryClient,
	runId: string,
	options: { inlineContent: "all" | "operational" | "none"; limit: number },
): Promise<SkillRunArtifact[]> {
	const contentInline =
		options.inlineContent === "operational"
			? sql<
					string | null
				>`case when ${operationalBodyPath()} then ${artifacts.contentInline} end`
			: options.inlineContent === "none"
				? sql<null>`null`
				: artifacts.contentInline;
	return store
		.select({ ...getColumns(artifacts), contentInline })
		.from(artifacts)
		.where(eq(artifacts.runId, runId))
		.orderBy(asc(artifacts.createdAt), asc(artifacts.path))
		.limit(options.limit);
}
