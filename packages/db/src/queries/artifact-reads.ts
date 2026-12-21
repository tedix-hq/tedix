import { type TenantScope, normalizeTenantScope } from "../tenant-scope";

import { chunkForBoundParams } from "../utils/batch";
import { mergeLogStoreRows } from "../utils/log-store";

import { and, asc, eq, getColumns, inArray, like, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import {
	type SkillRunArtifact,
	skillRunArtifacts as d1SkillRunArtifacts,
} from "../schema/cognitive";
import {
	artifactRunScope,
	readScopedArtifactStores,
	withArtifactReadRetry,
} from "./artifact-scope";
import { mergeChunkedArtifacts, validateArtifactPath } from "./artifact-writes";

/**
 * D1 caps bound parameters at 100 per statement. The batch readers below
 * combine the run-id IN() list with a handful of path predicates, so 50 ids
 * per chunk leaves comfortable headroom.
 */
const RUN_ID_CHUNK = 50;

/** Read one artifact by (runId, path). Returns null if not found. */
export async function getRunArtifact(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	path: string,
): Promise<SkillRunArtifact | null> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await withArtifactReadRetry(() =>
		readScopedArtifactStores(db, scope, runId, (store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(
					and(eq(artifacts.runId, runId), eq(artifacts.path, path), ownership),
				)
				.limit(1);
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
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(and(eq(artifacts.runId, runId), ownership))
				.orderBy(asc(artifacts.createdAt));
		},
	);
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}

function workflowInspectionBodyPath(
	store: object,
	path: typeof d1SkillRunArtifacts.path,
) {
	// These are the paths whose bodies workflow inspection parses even when
	// arbitrary content is disabled.
	if (coreStore(store) === "postgres") {
		return sql`${path} ~ '^(steps/|epochs/[0-9]+/(steps/|manifest[.]json$|manifests/[a-f0-9]{64}[.]json$)|timeline[.]json$|manifest[.]json$)'`;
	}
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
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			const inlineContent = options?.inlineContent ?? "all";
			const contentInline =
				inlineContent === "operational"
					? sql<
							string | null
						>`case when ${workflowInspectionBodyPath(store, artifacts.path)} then ${artifacts.contentInline} end`
					: inlineContent === "none"
						? sql<null>`null`
						: artifacts.contentInline;
			return store
				.select({ ...getColumns(artifacts), contentInline })
				.from(artifacts)
				.where(and(eq(artifacts.runId, runId), ownership))
				.orderBy(asc(artifacts.createdAt), asc(artifacts.path))
				.limit(merged ? Math.min(limit + offset, 2_001) : limit)
				.offset(merged ? 0 : offset);
		},
	);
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
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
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
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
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
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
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
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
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
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(
					and(
						eq(artifacts.runId, runId),
						like(artifacts.path, `timeline/epochs/${executionEpoch}/%`),
						ownership,
					),
				)
				.orderBy(asc(artifacts.createdAt), asc(artifacts.path));
		},
	);
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}
