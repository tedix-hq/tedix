import { type TenantScope } from "../tenant-scope";

import { isTransientD1ReadError } from "../utils/d1-retry";
import {
	archiveColumnFilter,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../utils/log-store";

import {
	and,
	eq,
	exists,
	ne,
	notExists,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import type { SkillRunArtifact } from "../schema/cognitive";
import { osGadgetExecutions } from "../schema-pg/tables/os-apps";
import { skillRunArtifacts, skillRuns } from "../schema-pg/tables/skills";

/** Control-plane lookup after a signed capability is verified; never authorizes access. */
export async function resolveRunArtifactTenantScope(
	db: DbQueryClient,
	runId: string,
): Promise<TenantScope | undefined> {
	const [runs, executions] = await db.batch([
		db
			.select({ organizationId: skillRuns.organizationId })
			.from(skillRuns)
			.where(eq(skillRuns.id, runId))
			.limit(1),
		db
			.select({
				organizationId: osGadgetExecutions.organizationId,
				workspaceId: osGadgetExecutions.workspaceId,
			})
			.from(osGadgetExecutions)
			.where(eq(osGadgetExecutions.id, runId))
			.limit(1),
	]);
	if (
		runs[0] &&
		executions[0] &&
		runs[0].organizationId !== executions[0].organizationId
	)
		throw new Error("Artifact parent scope conflict");
	return executions[0] ?? runs[0];
}

/** Artifact rows inherit ownership from the core run or gadget execution. */
export function artifactRunScope(
	db: DbClient,
	scope: TenantScope,
	runId: string | SQLWrapper,
) {
	const runForId = (filter?: SQL) =>
		db
			.select({ id: skillRuns.id })
			.from(skillRuns)
			.where(and(eq(skillRuns.id, runId), filter));
	const executionForId = (filter?: SQL) =>
		db
			.select({ id: osGadgetExecutions.id })
			.from(osGadgetExecutions)
			.where(and(eq(osGadgetExecutions.id, runId), filter));
	const gadgetOwner = and(
		eq(osGadgetExecutions.organizationId, scope.organizationId),
		scope.workspaceId === undefined
			? undefined
			: eq(osGadgetExecutions.workspaceId, scope.workspaceId),
	);
	return or(
		and(
			exists(executionForId(gadgetOwner)),
			notExists(runForId(ne(skillRuns.organizationId, scope.organizationId))),
		),
		scope.workspaceId === undefined
			? and(
					exists(runForId(eq(skillRuns.organizationId, scope.organizationId))),
					notExists(executionForId()),
				)
			: undefined,
	);
}

export const artifactInputRow = sql`(SELECT 1) AS artifact_input`;

export async function ownsArtifactRun(
	db: DbClient,
	scope: TenantScope,
	runId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ found: sql<number>`1`.as("found") })
		.from(artifactInputRow)
		.where(artifactRunScope(db, scope, runId));
	return row !== undefined;
}

/** Read a run's artifacts from Postgres, every D1 log partition and the archives. */
export async function readScopedArtifactStores(
	db: DbClient,
	scope: TenantScope,
	runId: string,
	read: {
		core: (
			store: DbClient,
			ownership: SQL | undefined,
		) => Promise<SkillRunArtifact[]>;
		partition: (store: DbQueryClient) => Promise<SkillRunArtifact[]>;
		/** Keep, shape or drop one of the run's archived artifacts. */
		archived?: (row: SkillRunArtifact) => SkillRunArtifact | undefined;
	},
): Promise<SkillRunArtifact[][]> {
	const stores = getLogStores(db);
	const readCore = (store: DbClient) =>
		read.core(store, artifactRunScope(store, scope, skillRunArtifacts.runId));
	if (!stores) return [await readCore(db)];
	// Log partitions only store the artifact run ID. Resolve ownership on core
	// before sending that single scoped ID to any partition or archive.
	if (!(await ownsArtifactRun(db, scope, runId))) return [];
	return (await readLogStoresAndArchives(
		db,
		(store) =>
			store === stores.main ? readCore(stores.main) : read.partition(store),
		{
			readArchive: async (source) => {
				const rows = await readArchivedLogRows<SkillRunArtifact>(source, {
					table: "skill_run_artifacts",
					ownerId: scope.organizationId,
					filters: archiveColumnFilter("run_id", runId),
				});
				const { archived } = read;
				return archived ? rows.flatMap((row) => archived(row) ?? []) : rows;
			},
		},
	))!;
}

export async function withArtifactReadRetry<T>(
	read: () => Promise<T>,
): Promise<T> {
	return withArtifactD1Retry("read", read);
}

/**
 * Retry an artifact operation on a transient D1 failure. Reads always qualify.
 * The only write that qualifies is the (run_id, path) upsert in
 * recordRunArtifact: replaying it stores the same bytes, and a replayed insert
 * that already committed hits the unique index and takes the update path.
 */
export async function withArtifactD1Retry<T>(
	operation: "read" | "write",
	run: () => Promise<T>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			const seen = new Set<unknown>();
			let cause: unknown = error;
			let overloaded = false;
			for (
				let depth = 0;
				depth < 8 && cause instanceof Error && !seen.has(cause);
				depth++
			) {
				seen.add(cause);
				if (
					(/D1_ERROR/i.test(cause.message) &&
						/\boverloaded\b/i.test(cause.message)) ||
					isTransientD1ReadError(cause)
				)
					overloaded = true;
				cause = cause.cause;
			}
			if (!overloaded) throw error;
			if (attempt === 4) {
				throw new Error(
					`D1_OVERLOADED: artifact ${operation} failed after 5 attempts (15 seconds of backoff)`,
					{ cause: error },
				);
			}
			// Never replay a workflow tool or a non-idempotent write here.
			await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
		}
	}
}
