import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { kernelRequests as d1KernelRequests } from "../../schema/kernel-requests";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { prefixedColumns } from "../../utils/select";
import { scoped } from "./request-guards";
import type { RearmKernelRequestParams } from "./transition-types";

/**
 * Push back the retry timer of requests whose source showed nothing new. The
 * snapshot, version and history stay as they are: a transition here would
 * append an event that repeats the previous one. `updated_at` still moves, so
 * the caller's backoff (next due minus updated) keeps growing. The WHERE
 * matches only the observed version and due time, so a concurrent transition
 * or re-arm wins and this one changes nothing.
 */
export async function rearmKernelRequestTimers(
	db: DbQueryClient,
	requests: RearmKernelRequestParams[],
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	for (let offset = 0; offset < requests.length; offset += 20) {
		const statements = requests.slice(offset, offset + 20).map((p) =>
			db
				.update(kernelRequests)
				.set({ nextDueAt: p.nextDueAt, updatedAt: p.now })
				.where(
					and(
						scoped(db, p),
						eq(kernelRequests.version, p.expectedVersion),
						eq(kernelRequests.nextDueAt, p.expectedNextDueAt),
					),
				),
		);
		await db.batch([statements[0]!, ...statements.slice(1)]);
	}
}

/** Read the same oldest-due page and its Home sources in one round trip. */
export async function listDueKernelRequestsWithHomeRuns(
	db: DbQueryClient,
	p: { organizationId: string; now: string; limit: number },
) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const kernelRequests = coreTable(db, d1KernelRequests);
	const work = prefixedColumns(workItems, "home_work");
	const attempt = prefixedColumns(workAttempts, "home_attempt");
	const rows = await db
		.select({
			request: prefixedColumns(kernelRequests, "request"),
			homeRun: prefixedColumns(kernelRuntimeRuns, "home_run"),
			work: {
				id: work.id,
				version: work.version,
				title: work.title,
				description: work.description,
				acceptanceContract: work.acceptanceContract,
				requiredCapabilities: work.requiredCapabilities,
				requiredAuthorities: work.requiredAuthorities,
			},
			attempt: {
				id: attempt.id,
				outcome: attempt.outcome,
				finishedAt: attempt.finishedAt,
			},
		})
		.from(kernelRequests)
		.leftJoin(
			kernelRuntimeRuns,
			and(
				eq(kernelRequests.sourceKind, "home"),
				eq(kernelRuntimeRuns.organizationId, kernelRequests.organizationId),
				eq(kernelRuntimeRuns.id, kernelRequests.sourceId),
			),
		)
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, kernelRequests.organizationId),
				eq(
					workItems.id,
					sql`coalesce(${jsonRead(db, kernelRuntimeRuns.metadata, ["workItemId"])}, ${jsonRead(db, kernelRuntimeRuns.runtimeMetadata, ["workItemId"])})`,
				),
			),
		)
		.leftJoin(
			workAttempts,
			eq(
				workAttempts.id,
				db
					.select({ id: workAttempts.id })
					.from(workAttempts)
					.where(
						and(
							eq(workAttempts.orgId, kernelRequests.organizationId),
							eq(workAttempts.workItemId, workItems.id),
						),
					)
					.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
					.limit(1),
			),
		)
		.where(
			and(
				eq(kernelRequests.organizationId, p.organizationId),
				lte(kernelRequests.nextDueAt, p.now),
			),
		)
		.orderBy(asc(kernelRequests.nextDueAt), asc(kernelRequests.id))
		.limit(Math.min(50, Math.max(1, p.limit)));
	return rows.map(({ request, homeRun, work, attempt }) => ({
		request,
		homeRun: homeRun?.id ? homeRun : null,
		work: work?.id ? work : null,
		attempt: attempt?.id ? attempt : null,
	}));
}

/** Internal existing maintenance tick: discover bounded tenant coordinators with overdue state. */
export async function listDueKernelRequestOrganizations(
	db: DbQueryClient,
	now: string,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return (
		db
			.select({ organizationId: sql<string>`${kernelRequests.organizationId}` })
			// GROUP BY otherwise favors a full scan of the tenant-leading index.
			.from(
				coreStore(db) === "postgres"
					? kernelRequests
					: sql`${kernelRequests} INDEXED BY kernel_requests_global_due_idx`,
			)
			.where(lte(kernelRequests.nextDueAt, now))
			.groupBy(kernelRequests.organizationId)
			.orderBy(
				sql`min(${kernelRequests.nextDueAt})`,
				asc(kernelRequests.organizationId),
			)
			.limit(5)
	);
}

/** Advance only active repository timers after an authenticated observer event. */
export async function wakeRepositoryKernelRequests(
	db: DbQueryClient,
	p: {
		organizationId: string;
		targetIds: string[];
		workAttempts: boolean;
		now: string;
	},
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	// Only scheduling metadata changes: events are hints, never acceptance evidence.
	const statement = db
		.update(kernelRequests)
		.set({ nextDueAt: p.now })
		.where(
			and(
				eq(kernelRequests.organizationId, p.organizationId),
				sql`${kernelRequests.nextDueAt} > ${p.now}`,
				sql`(${p.workAttempts ? 1 : 0} = 1 and ${kernelRequests.sourceKind} = 'work_attempt' or ${
					coreStore(db) === "postgres"
						? sql`exists (select 1 from jsonb_array_elements(${jsonRead(db, kernelRequests.snapshot, ["checks"], "json")}) as c(value) where c.value->>'kind' = 'repository_delivery' and ${anyIds(db, sql`c.value->>'targetId'`, p.targetIds)})`
						: sql`exists (select 1 from json_each(${kernelRequests.snapshot}, '$.checks') as c where json_extract(c.value, '$.kind') = 'repository_delivery' and ${anyIds(db, sql`json_extract(c.value, '$.targetId')`, p.targetIds)})`
				})`,
			),
		);
	return db.run(statement.getSQL());
}
