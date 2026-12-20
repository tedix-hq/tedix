import { and, eq } from "drizzle-orm";
import type { WorkResourceReadGrant } from "@tedix/api-contract/schemas/work-readiness";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workAdmissions as d1WorkAdmissions,
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourcePools as d1WorkResourcePools,
	workResourceRequirements as d1WorkResourceRequirements,
} from "../../schema/work-factory";
import { chunkForBoundParams } from "../../utils/batch";
import { WorkControlError, requireWorkItem } from "./factory-validation";
import { WorkAdmissionSpecificationError } from "./admissions";
import { isWorkAttemptLive } from "./attempt-liveness";
import {
	buildWorkAdmissionReplacementStatements,
	type ReplaceWorkAdmissionSpecificationParams,
} from "./admission-specification-statements";

/** Recheck the lease and its exact approved Work specification on every read. */
export async function hasWorkAttemptReadGrant(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		principalId: string;
		sessionId: string;
		resource: WorkResourceReadGrant;
		now: string;
	},
): Promise<boolean> {
	const items = coreTable(db, d1WorkItems);
	const admissions = coreTable(db, d1WorkAdmissions);
	const attempts = coreTable(db, d1WorkAttempts);
	const [row] = await db
		.select({
			readGrants: items.resourceReadGrants,
			runtimeState: attempts.runtimeState,
			outcome: attempts.outcome,
			expiresAt: attempts.expiresAt,
		})
		.from(attempts)
		.innerJoin(
			admissions,
			and(
				eq(admissions.id, attempts.admissionId),
				eq(admissions.orgId, attempts.orgId),
				eq(admissions.workItemId, attempts.workItemId),
			),
		)
		.innerJoin(
			items,
			and(
				eq(items.id, admissions.workItemId),
				eq(items.orgId, admissions.orgId),
				eq(items.version, admissions.workItemVersion),
				eq(items.admissionSpecRevision, admissions.admissionSpecRevision),
			),
		)
		.where(
			and(
				eq(attempts.id, p.attemptId),
				eq(attempts.workItemId, p.workItemId),
				eq(attempts.orgId, p.orgId),
				eq(attempts.executorType, "external_agent"),
				eq(attempts.executorId, p.principalId),
				eq(attempts.executorSessionId, p.sessionId),
				eq(admissions.decision, "admitted"),
				eq(items.disposition, "accepted"),
			),
		)
		.limit(1);
	return Boolean(
		row &&
		isWorkAttemptLive(row, p.now) &&
		row.readGrants?.some(
			({ kind, id }) => kind === p.resource.kind && id === p.resource.id,
		),
	);
}

type WorkAdmissionSpecificationRow = {
	workItemId: string;
	workItemVersion: number;
	admissionSpecRevision: string;
	readGrants: WorkResourceReadGrant[] | undefined;
	resources: Array<{ resourceKey: string; quantity: number }>;
	budget: { limitMicros: number; reservationMicros: number } | null;
};

/** Read the admission specification and its version in the same snapshot. */
export async function getWorkAdmissionSpecifications(
	db: DbQueryClient,
	p: { orgId: string; workItemIds: string[] },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const result = new Map<string, WorkAdmissionSpecificationRow>();
	for (const ids of chunkForBoundParams([...new Set(p.workItemIds)], 50)) {
		const rows = await db
			.select({
				workItemId: workItems.id,
				workItemVersion: workItems.version,
				admissionSpecRevision: workItems.admissionSpecRevision,
				readGrants: workItems.resourceReadGrants,
				resourceKey: workResourceRequirements.resourceKey,
				quantity: workResourceRequirements.quantity,
				limitMicros: workBudgetEnvelopes.limitMicros,
				reservationMicros: workBudgetEnvelopes.reservationMicros,
			})
			.from(workItems)
			.leftJoin(
				workResourceRequirements,
				and(
					eq(workResourceRequirements.orgId, workItems.orgId),
					eq(workResourceRequirements.workItemId, workItems.id),
				),
			)
			.leftJoin(
				workBudgetEnvelopes,
				and(
					eq(workBudgetEnvelopes.orgId, workItems.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, workItems.id),
					eq(workBudgetEnvelopes.automatic, false),
				),
			)
			.where(and(eq(workItems.orgId, p.orgId), anyIds(db, workItems.id, ids)))
			.orderBy(workItems.id, workResourceRequirements.resourceKey);
		for (const row of rows) {
			let specification = result.get(row.workItemId);
			if (!specification) {
				specification = {
					workItemId: row.workItemId,
					workItemVersion: row.workItemVersion,
					admissionSpecRevision: row.admissionSpecRevision,
					readGrants: row.readGrants ?? undefined,
					resources: [],
					budget:
						row.limitMicros === null
							? null
							: {
									limitMicros: row.limitMicros,
									reservationMicros: row.reservationMicros!,
								},
				};
				result.set(row.workItemId, specification);
			}
			if (row.resourceKey !== null)
				specification.resources.push({
					resourceKey: row.resourceKey,
					quantity: row.quantity!,
				});
		}
	}
	return result;
}

export async function getWorkAdmissionSpecification(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string },
) {
	const specs = await getWorkAdmissionSpecifications(db, {
		orgId: p.orgId,
		workItemIds: [p.workItemId],
	});
	const specification = specs.get(p.workItemId);
	if (!specification)
		throw new WorkControlError(
			"NOT_FOUND",
			`Work Item ${p.workItemId} was not found`,
		);
	return specification;
}

export async function replaceWorkAdmissionSpecification(
	db: DbQueryClient,
	p: ReplaceWorkAdmissionSpecificationParams,
) {
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	const duplicate = new Set<string>();
	for (const resource of p.specification.resources) {
		if (duplicate.has(resource.resourceKey))
			throw new WorkControlError(
				"CONFLICT",
				`Duplicate resource ${resource.resourceKey}`,
			);
		duplicate.add(resource.resourceKey);
	}
	const requestedKeys = [...duplicate];
	const registered = new Set<string>();
	// D1 binds at most 100 parameters per statement; keep each chunk well under.
	for (let i = 0; i < requestedKeys.length; i += 50) {
		const chunk = requestedKeys.slice(i, i + 50);
		const pools = await db
			.select({ resourceKey: workResourcePools.resourceKey })
			.from(workResourcePools)
			.where(
				and(
					eq(workResourcePools.orgId, p.orgId),
					eq(workResourcePools.enabled, true),
					anyIds(db, workResourcePools.resourceKey, chunk),
				),
			)
			.limit(chunk.length);
		for (const pool of pools) registered.add(pool.resourceKey);
	}
	const missing = requestedKeys.filter((key) => !registered.has(key));
	if (missing.length > 0) throw new WorkAdmissionSpecificationError(missing);
	const prior = await requireWorkItem(db, p.orgId, p.workItemId);
	if (
		prior.version !== p.expectedWorkItemVersion ||
		prior.admissionSpecRevision !== p.expectedAdmissionSpecRevision
	)
		throw new WorkControlError("CONFLICT", "Admission specification changed");
	const statements = await buildWorkAdmissionReplacementStatements(db, p);
	try {
		const results = await db.batch([...statements]);
		const bumped = results.at(-1) as Array<{ id: string }>;
		if (!bumped[0]) throw new Error("stale");
	} catch {
		throw new WorkControlError(
			"CONFLICT",
			"Admission specification lost its update race or references an unavailable pool",
		);
	}
	return getWorkAdmissionSpecification(db, {
		orgId: p.orgId,
		workItemId: p.workItemId,
	});
}
