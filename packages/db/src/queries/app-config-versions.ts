import { and, desc, eq, exists, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../client";
import { apps } from "../schema-pg/tables/access";
import { appConfigVersions } from "../schema-pg/tables/apps";
import type { AppConfigVersion } from "../schema/app-config-versions";

export const DEFAULT_APP_CONFIG_VERSION_LIMIT = 50;

export async function listAppConfigVersions(
	db: DbClient,
	appId: string,
	options: { limit?: number } = {},
): Promise<AppConfigVersion[]> {
	return db
		.select()
		.from(appConfigVersions)
		.where(eq(appConfigVersions.appId, appId))
		.orderBy(desc(appConfigVersions.version), desc(appConfigVersions.createdAt))
		.limit(options.limit ?? DEFAULT_APP_CONFIG_VERSION_LIMIT);
}

export async function createAppConfigVersion(
	db: DbClient,
	input: {
		appId: string;
		config: JsonValue;
		createdBy?: string | null;
		changeSummary?: string | null;
	},
): Promise<AppConfigVersion> {
	const now = new Date().toISOString();
	const id = crypto.randomUUID();
	const nextVersion = sql<number>`(greatest(
		coalesce((select max(${appConfigVersions.version}) from ${appConfigVersions}
			where ${appConfigVersions.appId} = ${input.appId}), 0),
		coalesce(${apps.latestConfigVersion}, 0)) + 1)`;
	const insert = db
		.insert(appConfigVersions)
		.values({
			id,
			appId: input.appId,
			version: sql`(select ${apps.latestConfigVersion} from ${apps} where ${apps.id} = ${input.appId})`,
			status: "draft",
			config: input.config,
			createdBy: input.createdBy ?? null,
			changeSummary: input.changeSummary ?? null,
			createdAt: now,
			updatedAt: now,
		})
		.returning();
	// Lock the parent before allocating, so concurrent creators use
	// the updated counter. Both statements share one atomic protocol batch.
	const counter = db
		.update(apps)
		.set({
			latestConfigVersion: nextVersion,
			updatedAt: now,
		})
		.where(eq(apps.id, input.appId));
	const [, createdRows] = await db.batch([counter, insert]);
	const created = createdRows[0];
	if (!created) throw new Error(`Failed to create app config version: ${id}`);
	return created;
}

export async function publishAppConfigVersion(
	db: DbClient,
	input: {
		appId: string;
		versionId: string;
		publishedBy?: string | null;
	},
): Promise<AppConfigVersion | null> {
	const now = new Date().toISOString();
	const [updated] = await db
		.update(appConfigVersions)
		.set({
			status: "published",
			publishedAt: now,
			publishedBy: input.publishedBy ?? null,
			updatedAt: now,
		})
		.where(
			and(
				eq(appConfigVersions.id, input.versionId),
				eq(appConfigVersions.appId, input.appId),
			),
		)
		.returning();
	return updated ?? null;
}

export async function activateAppConfigVersion(
	db: DbClient,
	input: {
		appId: string;
		versionId: string;
		activatedBy?: string | null;
	},
): Promise<AppConfigVersion | "not_published" | null> {
	const now = new Date().toISOString();
	const target = and(
		eq(appConfigVersions.id, input.versionId),
		eq(appConfigVersions.appId, input.appId),
	);
	const published = and(target, eq(appConfigVersions.status, "published"));
	const [versions] = await db.batch([
		db
			.update(appConfigVersions)
			.set({
				activatedAt: now,
				activatedBy: input.activatedBy ?? null,
				updatedAt: now,
			})
			.where(published)
			.returning(),
		db
			.update(apps)
			.set({ activeConfigVersionId: input.versionId, updatedAt: now })
			.where(
				and(
					eq(apps.id, input.appId),
					exists(
						db
							.select({ id: appConfigVersions.id })
							.from(appConfigVersions)
							.where(published),
					),
				),
			),
	]);
	const updated = versions[0];
	if (updated) return updated;

	const [existing] = await db
		.select({ id: appConfigVersions.id })
		.from(appConfigVersions)
		.where(target)
		.limit(1);
	return existing ? "not_published" : null;
}
