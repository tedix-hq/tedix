import { type TenantScope } from "../tenant-scope";

import { isTransientD1ReadError } from "../utils/d1-retry";
import { readLogStores } from "../utils/log-store";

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
import { coreTable } from "../core-store/client";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import {
	type SkillRunArtifact,
	skillRunArtifacts as d1SkillRunArtifacts,
	skillRuns as d1SkillRuns,
} from "../schema/cognitive";

/** Control-plane lookup after a signed capability is verified; never authorizes access. */
export async function resolveRunArtifactTenantScope(
	db: DbQueryClient,
	runId: string,
): Promise<TenantScope | undefined> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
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
	const runs = coreTable(db, d1SkillRuns);
	const executions = coreTable(db, d1OsGadgetExecutions);
	const runForId = (filter?: SQL) =>
		db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.id, runId), filter));
	const executionForId = (filter?: SQL) =>
		db
			.select({ id: executions.id })
			.from(executions)
			.where(and(eq(executions.id, runId), filter));
	const gadgetOwner = and(
		eq(executions.organizationId, scope.organizationId),
		scope.workspaceId === undefined
			? undefined
			: eq(executions.workspaceId, scope.workspaceId),
	);
	return or(
		and(
			exists(executionForId(gadgetOwner)),
			notExists(runForId(ne(runs.organizationId, scope.organizationId))),
		),
		scope.workspaceId === undefined
			? and(
					exists(runForId(eq(runs.organizationId, scope.organizationId))),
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

export async function readScopedArtifactStores(
	db: DbClient,
	scope: TenantScope,
	runId: string,
	read: (store: DbQueryClient, ownership?: SQL) => Promise<SkillRunArtifact[]>,
): Promise<SkillRunArtifact[][]> {
	const stores = getLogStores(db);
	const readCore = (store: DbClient) =>
		read(
			store,
			artifactRunScope(
				store,
				scope,
				coreTable(store, d1SkillRunArtifacts).runId,
			),
		);
	if (!stores) return [await readCore(db)];
	// Log partitions only store the artifact run ID. Resolve ownership on core
	// before sending that single scoped ID to any partition.
	if (!(await ownsArtifactRun(db, scope, runId))) return [];
	return (await readLogStores(db, (store) =>
		store === stores.main ? readCore(stores.main) : read(store),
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
