import { and, desc, eq, gt, lt, lte, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
	defaultRunnerChecks,
	type OrganizationRunnerPolicy,
	type RunnerChecks,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
	withExplicitSourceOrder,
} from "@tedix/api-contract/utils/runner-provider-order";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { organizationSecrets } from "../schema-pg/core";
import { runnerPolicyRevisions as revisions } from "../schema-pg/runner-policy";

const revisionFields = {
	revision: revisions.revision,
	policy: revisions.policy,
	updatedAt: revisions.updatedAt,
	updatedBy: revisions.updatedBy,
	reason: revisions.reason,
};

export async function listRunnerPolicyOrgs(db: DbQueryClient) {
	const pg = db as unknown as PostgresJsDatabase;
	const rows = await pg
		.selectDistinct({ orgId: revisions.organizationId })
		.from(revisions);
	return rows.map((row) => row.orgId);
}

/** The latest provider configuration of each organization with a saved policy. */
export async function listCurrentProviderPolicies(db: DbQueryClient) {
	if (coreStore(db) !== "postgres") return [];
	const pg = db as unknown as PostgresJsDatabase;
	return pg
		.selectDistinctOn([revisions.organizationId], {
			organizationId: revisions.organizationId,
			providers: sql<
				OrganizationRunnerPolicy["providers"]
			>`${revisions.policy}->'providers'`.as("providers"),
		})
		.from(revisions)
		.orderBy(desc(revisions.organizationId), desc(revisions.revision));
}

export function listRunnerPolicyRevisions(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
	beforeRevision?: number,
) {
	const pg = db as unknown as PostgresJsDatabase;
	return pg
		.select(revisionFields)
		.from(revisions)
		.where(
			and(
				eq(revisions.organizationId, organizationId),
				beforeRevision === undefined
					? undefined
					: lt(revisions.revision, beforeRevision),
			),
		)
		.orderBy(desc(revisions.revision))
		.limit(limit);
}

/**
 * The revisions in effect between two times: those saved after `since` up to
 * `until`, and the newest one saved at or before `since`. At most `limit`
 * revisions saved in the range, newest first.
 */
export async function listRunnerPolicyRevisionsInEffect(
	db: DbQueryClient,
	organizationId: string,
	params: { since: string; until: string; limit: number },
) {
	const pg = db as unknown as PostgresJsDatabase;
	const org = eq(revisions.organizationId, organizationId);
	const [inRange, before] = await Promise.all([
		pg
			.select(revisionFields)
			.from(revisions)
			.where(
				and(
					org,
					gt(revisions.updatedAt, params.since),
					lte(revisions.updatedAt, params.until),
				),
			)
			.orderBy(desc(revisions.revision))
			.limit(params.limit),
		pg
			.select(revisionFields)
			.from(revisions)
			.where(and(org, lte(revisions.updatedAt, params.since)))
			.orderBy(desc(revisions.revision))
			.limit(1),
	]);
	return [...inRange, ...before];
}

type RunnerPolicyRevision = Awaited<
	ReturnType<typeof listRunnerPolicyRevisions>
>[number];

/** Verify the revision on the primary and read its payload only on a cache miss. */
export async function readCurrentRunnerPolicy(
	db: DbQueryClient,
	organizationId: string,
	cached?: RunnerPolicyRevision,
): Promise<RunnerPolicyRevision | undefined> {
	if (!cached) {
		const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
		return current;
	}

	const pg = db as unknown as PostgresJsDatabase;
	// The primary-key index covers this lookup. Fetch the policy in the same
	// snapshot when the revision differs, without a second network round trip.
	const latest = pg
		.select({ revision: revisions.revision })
		.from(revisions)
		.where(eq(revisions.organizationId, organizationId))
		.orderBy(desc(revisions.revision))
		.limit(1)
		.as("latest");
	const [row] = await pg
		.select({
			latestRevision: sql<number>`${latest.revision}`.as("latest_revision"),
			current: revisionFields,
		})
		.from(latest)
		.leftJoin(
			revisions,
			and(
				eq(revisions.organizationId, organizationId),
				eq(
					revisions.revision,
					sql`nullif(${latest.revision}, ${cached.revision})`,
				),
			),
		);
	return row?.latestRevision === cached.revision
		? cached
		: (row?.current ?? undefined);
}

export async function getRunnerChecks(
	db: DbQueryClient,
	orgId: string,
): Promise<RunnerChecks> {
	// Organization runner policy revisions are stored in the Postgres core.
	const [current] =
		coreStore(db) === "postgres"
			? await listRunnerPolicyRevisions(db, orgId, 1)
			: [];
	return { ...defaultRunnerChecks, ...current?.policy.checks };
}

/** The organization's providers; the platform's when it has no policy of its own. */
export async function getOrganizationProviders(
	db: DbQueryClient,
	organizationId: string | null,
) {
	const policy = await getOrganizationRunnerPolicy(db, organizationId);
	return Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
	);
}

export async function getOrganizationRunnerPolicy(
	db: DbQueryClient,
	organizationId: string | null,
): Promise<OrganizationRunnerPolicy | undefined> {
	// Organization runner policy revisions are stored in the Postgres core.
	const [current] =
		organizationId && coreStore(db) === "postgres"
			? await listRunnerPolicyRevisions(db, organizationId, 1)
			: [];
	return current?.policy;
}

/** Whether the organization switched Tedix credits off; false without a policy of its own. */
export async function getTedixCreditsOff(
	db: DbQueryClient,
	organizationId: string,
): Promise<boolean> {
	// Organization runner policy revisions are stored in the Postgres core.
	if (coreStore(db) !== "postgres") return false;
	const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
	return tedixCreditsOff(current?.policy);
}

export async function getMachineWritesOff(
	db: DbQueryClient,
	organizationId: string,
): Promise<boolean> {
	if (coreStore(db) !== "postgres") return false;
	const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
	return current?.policy.machineWriteMode === "off";
}

export async function appendRunnerPolicyRevision(
	db: DbQueryClient,
	{
		organizationId,
		expectedRevision,
		policy,
		updatedAt,
		updatedBy,
		reason,
		newSecrets,
	}: {
		organizationId: string;
		expectedRevision: number;
		policy: OrganizationRunnerPolicy;
		updatedAt: string;
		updatedBy: string;
		reason?: string;
		newSecrets?: { name: string; encryptedValue: string; hint: string }[];
	},
) {
	const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
	if ((current?.revision ?? 0) !== expectedRevision) return;

	const pg = db as unknown as PostgresJsDatabase;
	// Both concurrent writers target the same organization and next revision.
	const insertRevision = pg
		.insert(revisions)
		.values({
			organizationId,
			revision: expectedRevision + 1,
			policy: withExplicitSourceOrder(policy),
			updatedAt,
			updatedBy,
			reason: reason ?? null,
		})
		.onConflictDoNothing()
		.returning(revisionFields);
	if (newSecrets?.length) {
		// The vault rows are written only by the winning revision, in the same statement.
		const saved = pg
			.$with("saved_policy", revisionFields)
			.as(insertRevision.getSQL());
		const keys = sql.join(
			newSecrets.map(
				({ name, encryptedValue, hint }) =>
					sql`(${crypto.randomUUID()}, ${name}, ${encryptedValue}, ${hint})`,
			),
			sql`, `,
		);
		const stored = pg.$with("stored_keys", { id: organizationSecrets.id }).as(
			sql`insert into ${organizationSecrets}
				("id", "organization_id", "name", "encrypted_value", "hint",
				 "created_by", "created_at", "updated_at")
				select keys.id, ${organizationId}, keys.name, keys.encrypted_value,
					keys.hint, ${updatedBy}, ${updatedAt}, ${updatedAt}
				from ${saved}, (values ${keys}) as keys(id, name, encrypted_value, hint)
				returning "id"
			`,
		);
		const [revision] = await pg.with(saved, stored).select().from(saved);
		return revision;
	}
	const [saved] = await insertRevision;
	return saved;
}
