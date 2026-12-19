import {
	ConnectionConsumerGrantsSchema,
	type ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import { eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OrganizationMetadata,
	organizations as d1Organizations,
} from "../../schema/organizations";

/** Replace only platform-owned onboarding defaults without overwriting other metadata. */
export async function setProviderOnboardingConfiguration(
	db: DbQueryClient,
	organizationId: string,
	config: NonNullable<OrganizationMetadata["providerOnboarding"]>,
) {
	const organizations = coreTable(db, d1Organizations);
	const [row] = await db
		.update(organizations)
		.set({
			metadata: jsonWrite(
				db,
				organizations.metadata,
				["providerOnboarding"],
				config,
			),
			updatedAt: new Date().toISOString(),
		})
		.where(eq(organizations.id, organizationId))
		.returning({ id: organizations.id });
	return row ?? null;
}

function connectionConsumerGrantsPath(providerId: string, instanceId?: string) {
	const key = `${encodeURIComponent(providerId)}:${encodeURIComponent(instanceId ?? "")}`;
	return ["connectionConsumerGrants", key];
}

export async function getConnectionConsumerGrants(
	db: DbQueryClient,
	organizationId: string,
	providerId: string,
	instanceId?: string,
): Promise<ConnectionConsumerGrants> {
	const organizations = coreTable(db, d1Organizations);
	const [row] = await db
		.select({
			policy: sql<
				string | null
			>`${jsonRead(db, organizations.metadata, connectionConsumerGrantsPath(providerId, instanceId))}`,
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
	const organizations = coreTable(db, d1Organizations);
	const validated = ConnectionConsumerGrantsSchema.parse(policy);
	const [row] = await db
		.update(organizations)
		.set({
			metadata: jsonWrite(
				db,
				organizations.metadata,
				connectionConsumerGrantsPath(providerId, instanceId),
				validated,
			),
			updatedAt: new Date().toISOString(),
		})
		.where(eq(organizations.id, organizationId))
		.returning({ id: organizations.id });
	return row ?? null;
}
