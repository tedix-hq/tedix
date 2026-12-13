import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, booleanValue, coreStore } from "../../core-store/dialect";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourcePools as d1WorkResourcePools,
	workResourceRequirements as d1WorkResourceRequirements,
} from "../../schema/work-factory";
import { chunkForBoundParams } from "../../utils/batch";
import { WorkControlError, requireWorkItem } from "./factory-validation";
import { WorkAdmissionSpecificationError } from "./admissions";

/** Read Deck admission summaries without a separate round trip per approval. */
export async function getWorkAdmissionSpecifications(
	db: DbQueryClient,
	p: { orgId: string; workItemIds: string[] },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const result = new Map<
		string,
		Awaited<ReturnType<typeof getWorkAdmissionSpecification>>
	>();
	for (const ids of chunkForBoundParams([...new Set(p.workItemIds)], 50)) {
		const rows = await db
			.select({
				workItemId: workItems.id,
				workItemVersion: workItems.version,
				admissionSpecRevision: workItems.admissionSpecRevision,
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
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const item = await requireWorkItem(db, p.orgId, p.workItemId);
	const [resources, budgets] = await Promise.all([
		db
			.select({
				resourceKey: workResourceRequirements.resourceKey,
				quantity: workResourceRequirements.quantity,
			})
			.from(workResourceRequirements)
			.where(
				and(
					eq(workResourceRequirements.orgId, p.orgId),
					eq(workResourceRequirements.workItemId, p.workItemId),
				),
			)
			.orderBy(workResourceRequirements.resourceKey),
		db
			.select()
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
					eq(workBudgetEnvelopes.automatic, false),
				),
			)
			.limit(1),
	]);
	const budget = budgets[0];
	return {
		workItemId: p.workItemId,
		workItemVersion: item.version,
		admissionSpecRevision: item.admissionSpecRevision,
		resources,
		budget: budget
			? {
					limitMicros: budget.limitMicros,
					reservationMicros: budget.reservationMicros,
				}
			: null,
	};
}

export async function replaceWorkAdmissionSpecification(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		expectedWorkItemVersion: number;
		expectedAdmissionSpecRevision: string;
		specification: {
			resources: Array<{ resourceKey: string; quantity: number }>;
			budget: { limitMicros: number; reservationMicros: number } | null;
		};
		now: string;
	},
) {
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	const workItems = coreTable(db, d1WorkItems);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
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
	const currentSpec = sql`EXISTS (SELECT 1 FROM work_items spec_item WHERE spec_item.org_id=${p.orgId} AND spec_item.id=${p.workItemId} AND spec_item.version=${p.expectedWorkItemVersion} AND spec_item.admission_spec_revision=${p.expectedAdmissionSpecRevision})`;
	const deleteRequirements = db
		.delete(workResourceRequirements)
		.where(
			and(
				eq(workResourceRequirements.orgId, p.orgId),
				eq(workResourceRequirements.workItemId, p.workItemId),
				currentSpec,
			),
		);
	// Keep a row for an unavailable pool: its NULL resource key violates the
	// requirement constraint and rolls back this entire batch, including deletion.
	const inserts = p.specification.resources.map((resource) =>
		db.insert(workResourceRequirements).select(
			db
				.select({
					orgId: workItems.orgId,
					workItemId: workItems.id,
					resourceKey: workResourcePools.resourceKey,
					quantity: sql<number>`${resource.quantity}`.as("quantity"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
					updatedAt: sql<string>`${p.now}`.as("updated_at"),
				})
				.from(workItems)
				.leftJoin(
					workResourcePools,
					and(
						eq(workResourcePools.orgId, workItems.orgId),
						eq(workResourcePools.resourceKey, resource.resourceKey),
						eq(workResourcePools.enabled, true),
					),
				)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.id, p.workItemId),
						eq(workItems.version, p.expectedWorkItemVersion),
						eq(
							workItems.admissionSpecRevision,
							p.expectedAdmissionSpecRevision,
						),
					),
				),
		),
	);
	const existingBudget = (
		await db
			.select()
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
				),
			)
			.limit(1)
	)[0];
	let budgetMutation;
	if (p.specification.budget) {
		budgetMutation = existingBudget
			? db
					.update(workBudgetEnvelopes)
					.set({
						limitMicros: p.specification.budget.limitMicros,
						reservationMicros: p.specification.budget.reservationMicros,
						enabled: true,
						mode:
							existingBudget.currency === "USD" ? "alert" : existingBudget.mode,
						automatic: false,
						updatedAt: p.now,
						version: sql`${workBudgetEnvelopes.version}+1`,
					})
					.where(
						and(
							eq(workBudgetEnvelopes.id, existingBudget.id),
							eq(workBudgetEnvelopes.version, existingBudget.version),
							currentSpec,
						),
					)
			: db.insert(workBudgetEnvelopes).select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: workItems.orgId,
							scopeType: sql<"work_item">`'work_item'`.as("scope_type"),
							scopeId: workItems.id,
							limitMicros:
								sql<number>`${p.specification.budget.limitMicros}`.as(
									"limit_micros",
								),
							reservationMicros:
								sql<number>`${p.specification.budget.reservationMicros}`.as(
									"reservation_micros",
								),
							currency: sql<"USD">`'USD'`.as("currency"),
							mode: sql<"alert">`'alert'`.as("mode"),
							enabled: booleanValue(db, true).as("enabled"),
							createdAt: sql<string>`${p.now}`.as("created_at"),
							updatedAt: sql<null>`NULL`.as("updated_at"),
							version: sql<number>`1`.as("version"),
						})
						.from(workItems)
						.where(
							and(
								eq(workItems.orgId, p.orgId),
								eq(workItems.id, p.workItemId),
								eq(workItems.version, p.expectedWorkItemVersion),
								eq(
									workItems.admissionSpecRevision,
									p.expectedAdmissionSpecRevision,
								),
							),
						),
				);
	} else
		budgetMutation = db
			.delete(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.automatic, false),
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
					currentSpec,
				),
			);
	const bump = db
		.update(workItems)
		.set({
			admissionSpecRevision:
				coreStore(db) === "postgres"
					? sql`gen_random_uuid()::text`
					: sql`lower(hex(randomblob(16)))`,
			updatedAt: p.now,
			version: sql`${workItems.version}+1`,
		})
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.id, p.workItemId),
				eq(workItems.version, p.expectedWorkItemVersion),
				eq(workItems.admissionSpecRevision, p.expectedAdmissionSpecRevision),
			),
		)
		.returning({ id: workItems.id });
	try {
		const results = await db.batch([
			deleteRequirements,
			...inserts,
			budgetMutation,
			bump,
		]);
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
