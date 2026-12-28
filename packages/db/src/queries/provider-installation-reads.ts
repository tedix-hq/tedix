import { and, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { providerInstallations } from "../schema-pg/tables/routing";
import type { ProviderInstallation } from "../schema/provider-installations";

export const PROVIDER_INSTALLATION_LIST_LIMIT = 200;

export async function getProviderInstallationById(
	db: DbQueryClient,
	input: { organizationId: string; installationId: string },
): Promise<ProviderInstallation | undefined> {
	const [row] = await db
		.select()
		.from(providerInstallations)
		.where(
			and(
				eq(providerInstallations.id, input.installationId),
				eq(providerInstallations.providerOrganizationId, input.organizationId),
			),
		)
		.limit(1);
	return row;
}

export function listRecentProviderInstallations(
	db: DbQueryClient,
	providerOrganizationId: string,
) {
	return db
		.select()
		.from(providerInstallations)
		.where(
			eq(providerInstallations.providerOrganizationId, providerOrganizationId),
		)
		.orderBy(
			desc(providerInstallations.updatedAt),
			desc(providerInstallations.id),
		)
		.limit(PROVIDER_INSTALLATION_LIST_LIMIT);
}
