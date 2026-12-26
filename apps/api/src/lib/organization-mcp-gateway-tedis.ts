import type { DbClient } from "@tedix/db/client";
import { getAppMetadataJson, updateApp } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { pickUnifiedGateway } from "@tedix/db/utils/unified-gateway";

/**
 * Give a new organization tedi a full entry on the gateway its skills run
 * through. The skill runtime routes a skill's `env.MCP.tedi.*` calls to the
 * owner tedi's `aggregateTedis` entry on that gateway; without one every call
 * fails with MCP_TARGET_UNRESOLVED. Returns the updated gateway, or null when
 * the organization has no such gateway or the tedi already has an entry.
 * Existing entries, including a narrower "collaboration" one, are kept.
 */
export async function addTediToOrganizationGateway(
	db: DbClient,
	input: { organizationId: string; tediSlug: string },
) {
	const gateway = pickUnifiedGateway(
		await getAppsByOrganization(db, input.organizationId),
	);
	if (!gateway) return null;
	const metadata = getAppMetadataJson(gateway) ?? {};
	const config =
		metadata.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: {};
	const current: unknown[] = Array.isArray(config.aggregateTedis)
		? config.aggregateTedis
		: [];
	if (
		current.some(
			(entry) =>
				Boolean(entry) &&
				typeof entry === "object" &&
				(entry as Record<string, unknown>).slug === input.tediSlug,
		)
	)
		return null;
	const aggregateTedis = [
		...current,
		{ slug: input.tediSlug, surface: "full" },
	];
	return (
		(await updateApp(db, gateway.id, {
			metadata: {
				...metadata,
				mcpConfig: { ...config, aggregateTedis },
			} as AppMetadata,
		})) ?? null
	);
}
