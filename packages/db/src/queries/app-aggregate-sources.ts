/** Aggregate source ownership rule for cross-organization app links. */

import { anyIds } from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import type { InstallationTrustPolicy } from "@tedix/api-contract/schemas/installation-trust";
import { getInstallationTrustPolicy } from "./installation-trust";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { apps as schemaApps } from "../schema/apps";
import { providerInstallations as schemaProviderInstallations } from "../schema/provider-installations";
import { appTools as schemaAppTools } from "../schema/tools";

/** Cross-organization aggregate access needs an installation or provider grant. */
export function aggregateSourceAllowed(
	hostOrganizationId: string,
	sourceOrganizationId: string,
	trust: InstallationTrustPolicy | null,
	providerGrants: ReadonlySet<string>,
): boolean {
	return (
		sourceOrganizationId === hostOrganizationId ||
		providerGrants.has(`${sourceOrganizationId}:${hostOrganizationId}`) ||
		trust?.aggregate.sharedSourceOrganizationIds.includes(
			sourceOrganizationId,
		) === true ||
		trust?.aggregate.aggregateHostOrganizationIds.includes(
			hostOrganizationId,
		) === true
	);
}

/** Read aggregate authority once for a batch of source organizations. */
export async function getAggregateAllowedSourceOrganizationIds(
	db: DbClient,
	hostOrganizationId: string,
	sourceOrganizationIds: string[],
): Promise<Set<string>> {
	const providerInstallations = coreTable(db, schemaProviderInstallations);
	const allowed = new Set<string>();
	const foreign = [...new Set(sourceOrganizationIds)].filter((id) => {
		if (id !== hostOrganizationId) return true;
		allowed.add(id);
		return false;
	});
	if (foreign.length === 0) return allowed;
	const trust = await getInstallationTrustPolicy(db);
	const remaining = foreign.filter((id) => {
		if (!aggregateSourceAllowed(hostOrganizationId, id, trust, new Set()))
			return true;
		allowed.add(id);
		return false;
	});
	if (remaining.length) {
		const grants = await db
			.select({
				sourceOrganizationId: providerInstallations.providerOrganizationId,
			})
			.from(providerInstallations)
			.where(
				and(
					eq(providerInstallations.status, "active"),
					eq(providerInstallations.customerOrganizationId, hostOrganizationId),
					anyIds(db, providerInstallations.providerOrganizationId, remaining),
				),
			);
		for (const grant of grants) allowed.add(grant.sourceOrganizationId);
	}
	return allowed;
}

/** The same ownership rule used by app writes, discovery, preview and skill binding. */
export async function isAggregateSourceAllowed(
	db: DbClient,
	hostOrganizationId: string,
	sourceOrganizationId: string,
): Promise<boolean> {
	return (
		await getAggregateAllowedSourceOrganizationIds(db, hostOrganizationId, [
			sourceOrganizationId,
		])
	).has(sourceOrganizationId);
}

/** Source identity follows the same aggregate ownership rule as discovery and binding. */
export async function getAggregateConnectionSourceTool(
	db: DbClient,
	input: { organizationId: string; appId: string; toolId: string },
) {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const [source] = await db
		.select({
			organizationId: apps.organizationId,
			visibility: apps.visibility,
		})
		.from(apps)
		.where(eq(apps.id, input.appId))
		.limit(1);
	if (
		!source ||
		source.visibility === "disabled" ||
		!(await isAggregateSourceAllowed(
			db,
			input.organizationId,
			source.organizationId,
		))
	)
		return undefined;
	const [tool] = await db
		.select()
		.from(appTools)
		.where(
			and(eq(appTools.appId, input.appId), eq(appTools.toolId, input.toolId)),
		)
		.limit(1);
	return tool;
}
