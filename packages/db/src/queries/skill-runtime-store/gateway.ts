import { and, asc, eq, inArray } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps } from "../../schema/apps";
import { tedis } from "../../schema/tedis";
import { chunkForBoundParams } from "../../utils/batch";

export async function listRuntimeAppSlugs(db: DbClient, slugs: string[]) {
	const t = coreTable(db, apps);
	const rows: Array<{ slug: string }> = [];
	for (const chunk of chunkForBoundParams(slugs, 50)) {
		rows.push(
			...(await db
				.select({ slug: t.slug })
				.from(t)
				.where(inArray(t.slug, chunk))),
		);
	}
	return rows;
}

export async function getRuntimeTediSlug(
	db: DbClient,
	organizationId: string,
	tediId: string,
) {
	const t = coreTable(db, tedis);
	const [row] = await db
		.select({ slug: t.slug })
		.from(t)
		.where(and(eq(t.id, tediId), eq(t.organizationId, organizationId)))
		.limit(1);
	return row ?? null;
}

export async function listRuntimeGatewayApps(
	db: DbClient,
	organizationId: string,
) {
	const limit = 500;
	const t = coreTable(db, apps);
	const rows = await db
		.select({
			organization_id: t.organizationId,
			slug: t.slug,
			metadata: t.metadata,
		})
		.from(t)
		.where(eq(t.organizationId, organizationId))
		.orderBy(asc(t.slug))
		.limit(limit + 1);
	if (rows.length <= limit) return rows;

	console.warn("runtime_gateway_apps_truncated", { organizationId, limit });
	return rows.slice(0, limit);
}
