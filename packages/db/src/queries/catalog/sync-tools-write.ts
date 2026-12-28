import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { apps } from "../../schema-pg/tables/access";
import { appTools } from "../../schema-pg/tables/apps";
import { skillEntries } from "../../schema-pg/tables/skills";
import { batchNonEmpty } from "../../utils/batch";
import type { diffCatalogTools } from "./sync-tools-diff";
import type { loadCatalogToolSync } from "./sync-tools-load";
import type { SyncCatalogToolsToAppOptions } from "./sync-tools-to-app";
import type { DbClient as Database } from "../../client";

export async function writeCatalogToolChanges(
	db: Database,
	{ appId, dryRun }: SyncCatalogToolsToAppOptions,
	{
		targetMetadata,
		targetStoredMcpConfig,
		existingTools,
	}: Awaited<ReturnType<typeof loadCatalogToolSync>>,
	{
		plannedInserts,
		plannedUpdates,
		plannedDisables,
		now,
	}: Awaited<ReturnType<typeof diffCatalogTools>>,
) {
	const mutationStatements: BatchItem<"sqlite">[] = [];

	// Materialized base/custom apps execute through app_tools rows. Keep the
	// upstream endpoint on tool config only so preview/scope code does not treat
	// the app shell as an unresolved upstream proxy.
	if (typeof targetStoredMcpConfig.upstreamMcpUrl === "string" && !dryRun) {
		const materializedMcpConfig = { ...targetStoredMcpConfig };
		delete materializedMcpConfig.upstreamMcpUrl;
		mutationStatements.push(
			db
				.update(apps)
				.set({
					metadata: {
						...targetMetadata,
						mcpConfig: materializedMcpConfig,
					},
					updatedAt: now,
				})
				.where(eq(apps.id, appId)),
		);
	}

	if (!dryRun) {
		for (const values of plannedInserts) {
			mutationStatements.push(db.insert(appTools).values(values));
		}
		for (const { id, set } of plannedUpdates) {
			mutationStatements.push(
				db.update(appTools).set(set).where(eq(appTools.id, id)),
			);
		}
		for (const id of plannedDisables) {
			mutationStatements.push(
				db
					.update(appTools)
					.set({ enabled: false, updatedAt: now })
					.where(eq(appTools.id, id)),
			);
		}
	}

	// Official MCP servers can expose dozens or hundreds of tools. Sequential
	// writes consume one Worker subrequest per tool and previously left the
	// DataForSEO base app with 2 of 89 rows when the request deadline fired.
	// D1 batch is the supported transaction primitive and makes the app-shell
	// materialization plus all tool mutations one database round trip.
	if (mutationStatements.length > 0) {
		await db.batch(batchNonEmpty(mutationStatements));
	}

	// Repair orphaned skill→tool references: when tools are recreated with new UUIDs,
	// skills scoped to this app may still reference the old UUIDs.
	if (!dryRun) {
		const currentTools = await db
			.select()
			.from(appTools)
			.where(eq(appTools.appId, appId));
		const currentUUIDs = new Set(currentTools.map((t) => t.id));
		const toolIdToUUID = new Map(currentTools.map((t) => [t.toolId, t.id]));

		const appSkills = await db
			.select()
			.from(skillEntries)
			.where(eq(skillEntries.appId, appId));

		const oldUUIDToToolId = new Map(existingTools.map((t) => [t.id, t.toolId]));

		const skillRepairStatements: BatchItem<"sqlite">[] = [];
		for (const skill of appSkills) {
			const refs = skill.toolIds;
			if (!refs || refs.length === 0) continue;
			const hasOrphan = refs.some((uuid) => !currentUUIDs.has(uuid));
			if (!hasOrphan) continue;

			const repaired = refs.map((uuid) => {
				if (currentUUIDs.has(uuid)) return uuid;
				const logicalId = oldUUIDToToolId.get(uuid);
				if (logicalId && toolIdToUUID.has(logicalId))
					return toolIdToUUID.get(logicalId)!;
				return uuid;
			});
			if (JSON.stringify(repaired) !== JSON.stringify(refs)) {
				skillRepairStatements.push(
					db
						.update(skillEntries)
						.set({
							toolIds: repaired,
							updatedAt: now,
						})
						.where(eq(skillEntries.id, skill.id)),
				);
			}
		}
		if (skillRepairStatements.length > 0) {
			await db.batch(batchNonEmpty(skillRepairStatements));
		}
	}
}
