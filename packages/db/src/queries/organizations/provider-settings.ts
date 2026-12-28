import {
	ConnectionConsumerGrantsSchema,
	type ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import { eq, sql } from "drizzle-orm";
import { organizations } from "../../schema-pg/tables/access";
import type { DbQueryClient } from "../../query-client";
import { type OrganizationMetadata } from "../../schema/organizations";

/** Replace only platform-owned onboarding defaults without overwriting other metadata. */
export async function setProviderOnboardingConfiguration(
	db: DbQueryClient,
	organizationId: string,
	config: NonNullable<OrganizationMetadata["providerOnboarding"]>,
) {
	const [row] = await db
		.update(organizations)
		.set({
			metadata: sql`coalesce(${organizations.metadata}, '{}'::jsonb) || jsonb_build_object('providerOnboarding', ${sql.param(config, organizations.metadata)}::jsonb)`,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(organizations.id, organizationId))
		.returning({ id: organizations.id });
	return row ?? null;
}

function connectionConsumerGrantsKey(providerId: string, instanceId?: string) {
	return `${encodeURIComponent(providerId)}:${encodeURIComponent(instanceId ?? "")}`;
}

export async function getConnectionConsumerGrants(
	db: DbQueryClient,
	organizationId: string,
	providerId: string,
	instanceId?: string,
): Promise<ConnectionConsumerGrants> {
	const [row] = await db
		.select({
			policy: sql<
				string | null
			>`${organizations.metadata} -> 'connectionConsumerGrants' ->> ${connectionConsumerGrantsKey(providerId, instanceId)}::text`,
		})
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	if (!row)
		throw new Error("Organization not found while resolving connection grants");
	return row.policy === null
		? { mode: "all" }
		: ConnectionConsumerGrantsSchema.parse(JSON.parse(row.policy));
}

export async function setConnectionConsumerGrants(
	db: DbQueryClient,
	organizationId: string,
	providerId: string,
	policy: ConnectionConsumerGrants,
	instanceId?: string,
) {
	const validated = ConnectionConsumerGrantsSchema.parse(policy);
	const [row] = await db
		.update(organizations)
		.set({
			metadata: sql`jsonb_set(coalesce(${organizations.metadata}, '{}'::jsonb), '{connectionConsumerGrants}',
                coalesce(${organizations.metadata} -> 'connectionConsumerGrants', '{}'::jsonb)
                || jsonb_build_object(${connectionConsumerGrantsKey(providerId, instanceId)}::text, ${sql.param(validated, organizations.metadata)}::jsonb))`,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(organizations.id, organizationId))
		.returning({ id: organizations.id });
	return row ?? null;
}
