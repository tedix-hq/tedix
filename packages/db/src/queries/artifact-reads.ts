import { type TenantScope, normalizeTenantScope } from "../tenant-scope";

import { chunkForBoundParams } from "../utils/batch";
import { mergeLogStoreRows } from "../utils/log-store";

import { and, asc, eq, getColumns, inArray, like, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import type { SkillRunArtifact } from "../schema/cognitive";
import {
	artifactRunScope,
	readScopedArtifactStores,
	withArtifactReadRetry,
} from "./artifact-scope";
import {
	readPartitionArtifacts,
	readPartitionArtifactsPage,
} from "./artifact-partition-reads";
import { mergeChunkedArtifacts, validateArtifactPath } from "./artifact-writes";
import { skillRunArtifacts } from "../schema-pg/tables/skills";

/**
 * D1 caps bound parameters at 100 per statement. The batch readers below
 * combine the run-id IN() list with a handful of path predicates, so 50 ids
 * per chunk leaves comfortable headroom.
 */
const RUN_ID_CHUNK = 50;

/**
 * Bodies that workflow inspection parses ("operational"), as a Postgres and
 * JavaScript pattern. The D1 form of this path test is in
 * `artifact-partition-reads.ts`; change both together.
 */
const OPERATIONAL_BODY_PATH =
	"^(steps/|epochs/[0-9]+/(steps/|manifest[.]json$|manifests/[a-f0-9]{64}[.]json$)|timeline[.]json$|manifest[.]json$)";

/** Read one artifact by (runId, path). Returns null if not found. */
export async function getRunArtifact(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	path: string,
): Promise<SkillRunArtifact | null> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await withArtifactReadRetry(() =>
		readScopedArtifactStores(db, scope, runId, {
			core: (store, ownership) =>
				store
					.select()
					.from(skillRunArtifacts)
					.where(
						and(
							eq(skillRunArtifacts.runId, runId),
							eq(skillRunArtifacts.path, path),
							ownership,
						),
					)
					.limit(1),
			partition: (store) => readPartitionArtifacts(store, runId, { path }),
			archived: (row) => (row.path === path ? row : undefined),
		}),
	);
	return mergeLogStoreRows(pages, { limit: 1 })[0] ?? null;
}

/** List all artifacts for a run, ordered by createdAt. */
export async function listRunArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await readScopedArtifactStores(db, scope, runId, {
		core: (store, ownership) =>
			store
				.select()
				.from(skillRunArtifacts)
				.where(and(eq(skillRunArtifacts.runId, runId), ownership))
				.orderBy(asc(skillRunArtifacts.createdAt)),
		partition: (store) => readPartitionArtifacts(store, runId),
	});
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}

/** Bounded artifact page. Bodies excluded by inlineContent are returned as null. */
export async function listRunArtifactsPage(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options?: {
		limit?: number;
		offset?: number;
		inlineContent?: "all" | "operational" | "none";
	},
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const limit = Math.min(Math.max(options?.limit ?? 201, 1), 2_001);
	const offset = Math.max(options?.offset ?? 0, 0);
	const merged = getLogStores(db) !== undefined;
	const inlineContent = options?.inlineContent ?? "all";
	const mergedLimit = Math.min(limit + offset, 2_001);
	const contentInline =
		inlineContent === "operational"
			? sql<
					string | null
				>`case when ${skillRunArtifacts.path} ~ ${OPERATIONAL_BODY_PATH} then ${skillRunArtifacts.contentInline} end`
			: inlineContent === "none"
				? sql<null>`null`
				: skillRunArtifacts.contentInline;
	const pages = await readScopedArtifactStores(db, scope, runId, {
		core: (store, ownership) =>
			store
				.select({ ...getColumns(skillRunArtifacts), contentInline })
				.from(skillRunArtifacts)
				.where(and(eq(skillRunArtifacts.runId, runId), ownership))
				.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
				.limit(merged ? mergedLimit : limit)
				.offset(merged ? 0 : offset),
		partition: (store) =>
			readPartitionArtifactsPage(store, runId, {
				inlineContent,
				limit: mergedLimit,
			}),
		archived: (row) =>
			inlineContent === "all" ||
			(inlineContent === "operational" &&
				new RegExp(OPERATIONAL_BODY_PATH).test(row.path))
				? row
				: { ...row, contentInline: null },
	});
	return merged
		? mergeLogStoreRows(pages, { compare: compareArtifactOrder, limit, offset })
		: (pages[0] ?? []);
}

function compareArtifactOrder(a: SkillRunArtifact, b: SkillRunArtifact) {
	return (
		(a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
		a.path.localeCompare(b.path)
	);
}

/** Bounded batch variant of listRunOperationalArtifacts. */
export async function listRunOperationalArtifactsForRuns(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	limit = 5_000,
): Promise<SkillRunArtifact[]> {
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	const boundedLimit = Math.min(Math.max(limit, 1), 10_000);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						or(
							like(skillRunArtifacts.path, "steps/%"),
							like(skillRunArtifacts.path, "epochs/%/steps/%"),
							eq(skillRunArtifacts.path, "timeline.json"),
							eq(skillRunArtifacts.path, "manifest.json"),
						),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt))
				.limit(boundedLimit)),
		);
	}
	return mergeChunkedArtifacts(rows, boundedLimit);
}

/** Read only the small operational records used by agent run inspection. */
export async function listRunOperationalArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	limit = 2_001,
): Promise<SkillRunArtifact[]> {
	tenantScope = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				or(
					like(skillRunArtifacts.path, "steps/%"),
					like(skillRunArtifacts.path, "epochs/%/steps/%"),
					like(skillRunArtifacts.path, "controls/%"),
					like(skillRunArtifacts.path, "epochs/%/controls/%"),
					like(skillRunArtifacts.path, "epochs/%/manifest.json"),
					like(skillRunArtifacts.path, "epochs/%/manifests/%"),
					eq(skillRunArtifacts.path, "timeline.json"),
					eq(skillRunArtifacts.path, "manifest.json"),
				),
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(limit, 1), 2_001));
}
/** Batch-read one canonical artifact path across already-scoped run ids. */
export async function listRunArtifactsForRunsByPath(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	path: string,
): Promise<SkillRunArtifact[]> {
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	validateArtifactPath(path);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						eq(skillRunArtifacts.path, path),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt))),
		);
	}
	return mergeChunkedArtifacts(rows);
}

/** Executed, compatible-resume, and fail-closed runtime observations. */
export async function listRunWorkflowRuntimeObservationsForRuns(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	limit = 10_000,
): Promise<SkillRunArtifact[]> {
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	const boundedLimit = Math.min(Math.max(limit, 1), 10_000);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						or(
							like(skillRunArtifacts.path, "epochs/%/manifests/%.json"),
							like(
								skillRunArtifacts.path,
								"epochs/%/runtime-compatible/%.json",
							),
							like(skillRunArtifacts.path, "epochs/%/runtime-drift/%.json"),
						),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
				.limit(boundedLimit)),
		);
	}
	return mergeChunkedArtifacts(rows, boundedLimit);
}
/** Full inline timeline for a tenant-scoped run. */
export async function listRunTimelineArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	executionEpoch: number,
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const pathPrefix = `timeline/epochs/${executionEpoch}/`;
	const pages = await readScopedArtifactStores(db, scope, runId, {
		core: (store, ownership) =>
			store
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						eq(skillRunArtifacts.runId, runId),
						like(skillRunArtifacts.path, `${pathPrefix}%`),
						ownership,
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path)),
		partition: (store) => readPartitionArtifacts(store, runId, { pathPrefix }),
		archived: (row) => (row.path.startsWith(pathPrefix) ? row : undefined),
	});
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}
