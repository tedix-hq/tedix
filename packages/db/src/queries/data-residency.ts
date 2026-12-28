import { getD1BindingKey } from "../d1-binding-key";
import { and, eq, desc, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreAuditWriteTable } from "./audit-delivery/tables";
import {
	ResidencyProviderSchema,
	type ResidencyProvider,
} from "@tedix/api-contract/schemas/data-residency";
import {
	organizationResidencyPolicies,
	residencyExecutionReceipts,
	residencyProviderVersions,
} from "../schema-pg/tables/organizations";
import { jsonParameter } from "../core-store/pg-sql";

type ResidencyPolicyRow = typeof organizationResidencyPolicies.$inferSelect;
const policySnapshots = new WeakMap<
	object,
	Map<string, { expiresAt: number; row: Promise<ResidencyPolicyRow | null> }>
>();

export async function getOrganizationResidencyPolicy(
	db: DbQueryClient,
	organizationId: string,
) {
	const key = getD1BindingKey(db.$client);
	let policies = policySnapshots.get(key);
	if (!policies) {
		policies = new Map();
		policySnapshots.set(key, policies);
	}
	let snapshot = policies.get(organizationId);
	if (!snapshot || snapshot.expiresAt <= Date.now()) {
		snapshot = {
			expiresAt: Date.now() + 60_000,
			row: residencyPolicyQuery(db, organizationId).then(
				(rows) => rows[0] ?? null,
			),
		};
		policies.set(organizationId, snapshot);
	}
	try {
		return await snapshot.row;
	} catch (error) {
		if (policies.get(organizationId) === snapshot)
			policies.delete(organizationId);
		throw error;
	}
}

export function residencyPolicyQuery(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select()
		.from(organizationResidencyPolicies)
		.where(eq(organizationResidencyPolicies.organizationId, organizationId))
		.limit(1);
}

/** Let this client's next policy reads use a read already in flight. */
export function primeOrganizationResidencyPolicy(
	db: DbQueryClient,
	organizationId: string,
	row: Promise<ResidencyPolicyRow | null>,
) {
	const key = getD1BindingKey(db.$client);
	const policies = policySnapshots.get(key) ?? new Map();
	policySnapshots.set(key, policies);
	policies.set(organizationId, { expiresAt: Date.now() + 60_000, row });
}

export async function setOrganizationResidencyPolicy(
	db: DbQueryClient,
	input: {
		organizationId: string;
		mode: "unrestricted" | "eu";
		expectedRevision: number;
		actorId: string;
		now: string;
	},
) {
	const { organizationId, mode, expectedRevision, actorId, now } = input;
	const values = {
		organizationId,
		mode,
		revision: expectedRevision + 1,
		updatedAt: now,
		updatedBy: actorId,
	};
	// Revision 0 creates the row; any other revision only advances an existing
	// row that still holds the expected revision.
	const update =
		expectedRevision === 0
			? db
					.insert(organizationResidencyPolicies)
					.values(values)
					.onConflictDoUpdate({
						target: organizationResidencyPolicies.organizationId,
						set: {
							mode: sql`excluded.mode`,
							revision: sql`excluded.revision`,
							updatedAt: sql`excluded.updated_at`,
							updatedBy: sql`excluded.updated_by`,
						},
						setWhere: eq(
							organizationResidencyPolicies.revision,
							expectedRevision,
						),
					})
					.returning({ revision: organizationResidencyPolicies.revision })
			: db
					.update(organizationResidencyPolicies)
					.set(values)
					.where(
						and(
							eq(organizationResidencyPolicies.organizationId, organizationId),
							eq(organizationResidencyPolicies.revision, expectedRevision),
						),
					)
					.returning({ revision: organizationResidencyPolicies.revision });
	const changed = db
		.$with("changed", { revision: organizationResidencyPolicies.revision })
		.as(update.getSQL());
	const auditTable = coreAuditWriteTable(db);
	const audited = db.$with("audited", { id: auditTable.id }).as(
		db
			.insert(auditTable)
			.select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						organizationId: sql<string>`${organizationId}`.as(
							"organization_id",
						),
						actorId: sql<string>`${actorId}`.as("actor_id"),
						actorType: sql<string>`'user'`.as("actor_type"),
						action: sql<string>`'organization.residency.updated'`.as("action"),
						resourceType: sql<string>`'organization'`.as("resource_type"),
						resourceId: sql<string>`${organizationId}`.as("resource_id"),
						metadata: jsonParameter({
							mode,
							revision: expectedRevision + 1,
						}).as("metadata"),
						timestamp:
							sql<Date>`to_timestamp(${Math.floor(Date.parse(now) / 1000)})`.as(
								"timestamp",
							),
					})
					.from(changed),
			)
			.returning({ id: auditTable.id })
			.getSQL(),
	);
	const rows = await db
		.with(changed, audited)
		.select({ revision: changed.revision })
		.from(changed);
	if (rows.length !== 1) throw new Error("Residency policy revision conflict");
	policySnapshots.get(getD1BindingKey(db.$client))?.delete(organizationId);
	return {
		mode,
		revision: expectedRevision + 1,
		updatedAt: now,
		updatedBy: actorId,
	};
}

export async function listResidencyProviders(
	db: DbQueryClient,
): Promise<ResidencyProvider[]> {
	const rows = await db
		.select()
		.from(residencyProviderVersions)
		.orderBy(desc(residencyProviderVersions.revision));
	const latest = new Map<string, ResidencyProvider>();
	for (const row of rows) {
		if (!latest.has(row.memberKey))
			latest.set(row.memberKey, ResidencyProviderSchema.parse(row.config));
	}
	return [...latest.values()];
}

export async function publishResidencyProvider(
	db: DbQueryClient,
	member: ResidencyProvider,
	actorId: string,
	now: string,
) {
	const config = ResidencyProviderSchema.parse(member);
	await db.insert(residencyProviderVersions).values({
		id: crypto.randomUUID(),
		memberKey: config.memberKey,
		revision: config.revision,
		config,
		publishedAt: now,
		publishedBy: actorId,
	});
	return config;
}

export async function recordResidencyExecution(
	db: DbQueryClient,
	receipt: typeof residencyExecutionReceipts.$inferInsert,
) {
	const [inserted] = await db
		.insert(residencyExecutionReceipts)
		.values(receipt)
		.onConflictDoNothing()
		.returning();
	if (inserted) return;
	const [existing] = await db
		.select()
		.from(residencyExecutionReceipts)
		.where(
			and(
				eq(residencyExecutionReceipts.executionId, receipt.executionId),
				eq(residencyExecutionReceipts.organizationId, receipt.organizationId),
			),
		);
	if (
		!existing ||
		Object.entries(receipt).some(
			([key, value]) =>
				key !== "createdAt" && existing[key as keyof typeof existing] !== value,
		)
	)
		throw new Error("Residency execution receipt conflict");
}
