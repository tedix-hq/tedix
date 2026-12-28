/** Catalog persistence for SEP-2640 MCP Skills manifests. */

import { eq, sql } from "drizzle-orm";
import { appCatalogMcpSkills } from "../../schema-pg/tables/app-catalog";
import { chunkForBoundParams } from "../../utils/batch";
import type { DbClient as Database } from "../../client";

export type CatalogMcpSkillSyncInput = Pick<
	typeof appCatalogMcpSkills.$inferInsert,
	"skillUri" | "frontmatter" | "resources"
>;

/**
 * Upsert manifests observed in skills/list. SEP-2640 permits that method to
 * return an empty or partial catalog, so omission is never evidence of removal.
 */
export async function syncCatalogMcpSkills(
	db: Database,
	catalogAppId: string,
	skills: CatalogMcpSkillSyncInput[],
): Promise<{ added: number; updated: number; removed: 0 }> {
	const now = new Date().toISOString();
	const existing = await db
		.select({ skillUri: appCatalogMcpSkills.skillUri })
		.from(appCatalogMcpSkills)
		.where(eq(appCatalogMcpSkills.catalogAppId, catalogAppId));
	const existingUris = new Set(existing.map((skill) => skill.skillUri));
	const uniqueSkills = new Map(skills.map((skill) => [skill.skillUri, skill]));

	// Seven parameters per manifest; leave room under Postgres's bind limit.
	for (const chunk of chunkForBoundParams([...uniqueSkills.values()], 1000)) {
		await db
			.insert(appCatalogMcpSkills)
			.values(
				chunk.map((skill) => ({
					id: crypto.randomUUID(),
					catalogAppId,
					skillUri: skill.skillUri,
					frontmatter: skill.frontmatter,
					resources: skill.resources,
					detectedAt: now,
					lastSeenAt: now,
				})),
			)
			.onConflictDoUpdate({
				target: [
					appCatalogMcpSkills.catalogAppId,
					appCatalogMcpSkills.skillUri,
				],
				set: {
					frontmatter: sql`excluded.frontmatter`,
					resources: sql`excluded.resources`,
					lastSeenAt: now,
				},
			});
	}

	let added = 0;
	let updated = 0;
	for (const skill of uniqueSkills.keys()) {
		if (existingUris.has(skill)) updated++;
		else added++;
	}
	return { added, updated, removed: 0 };
}
