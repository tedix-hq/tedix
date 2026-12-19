import {
	listLegacyEntityImagesForPlatform,
	updateEntityImageUrlForPlatform,
} from "@tedix/db/queries/entity-images";
import {
	buildDeliveryUrl,
	extractImageId,
	importImageFromUrl,
} from "../../lib/cf-images";
import { createScopeMiddleware } from "../orpc-authorization";
import {
	assertPlatformImageAuthorization,
	authOs,
	type EntityType,
} from "./images-authorization";

/** Platform-admin migration from legacy URLs to Cloudflare Images. */
export const backfillContract = authOs.backfill
	.use(createScopeMiddleware("platform:admin"))
	.handler(async ({ context, input }) => {
		assertPlatformImageAuthorization(context);
		const { env, db } = context;
		const dryRun = input.dryRun;
		const limit = input.limit;
		const types =
			input.entityTypes ?? (["organization", "app", "tedi"] as const);

		const results: Record<EntityType, BackfillCounts> = {
			organization: emptyCounts(),
			app: emptyCounts(),
			tedi: emptyCounts(),
		};
		const migrated: Array<{
			entityType: EntityType;
			entityId: string;
			oldUrl: string;
			newUrl: string;
		}> = [];
		const errors: Array<{
			entityType: EntityType;
			entityId: string;
			error: string;
		}> = [];

		for (const entityType of types) {
			const rows = (
				await listLegacyEntityImagesForPlatform(db, entityType, limit)
			).filter((row): row is { id: string; url: string } =>
				isMigratableUrl(row.url),
			);
			results[entityType].scanned = rows.length;

			for (const { id, url } of rows) {
				// Defensive: skip anything already on Cloudflare Images.
				if (extractImageId(url)) {
					results[entityType].skipped++;
					continue;
				}
				if (dryRun) {
					results[entityType].migrated++;
					if (migrated.length < 50) {
						migrated.push({
							entityType,
							entityId: id,
							oldUrl: url,
							newUrl: "",
						});
					}
					continue;
				}
				try {
					const { id: imageId } = await importImageFromUrl(env, url, {
						metadata: { entityType, entityId: id, source: "r2-backfill" },
					});
					const newUrl = buildDeliveryUrl(env.CF_ACCOUNT_HASH, imageId);
					await updateEntityImageUrlForPlatform(context.db, {
						entityType,
						entityId: id,
						url: newUrl,
					});
					results[entityType].migrated++;
					if (migrated.length < 50) {
						migrated.push({ entityType, entityId: id, oldUrl: url, newUrl });
					}
				} catch (err) {
					results[entityType].failed++;
					if (errors.length < 50) {
						errors.push({
							entityType,
							entityId: id,
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
			}
		}

		return { dryRun, results, migrated, errors };
	});

type BackfillCounts = {
	scanned: number;
	migrated: number;
	skipped: number;
	failed: number;
};

function emptyCounts(): BackfillCounts {
	return { scanned: 0, migrated: 0, skipped: 0, failed: 0 };
}

/**
 * True for a URL we can migrate into Cloudflare Images: an http(s) URL that
 * isn't already on imagedelivery.net and isn't a .ico (CF Images can't ingest
 * .ico; query string tolerated).
 */
function isMigratableUrl(url: string | null): url is string {
	if (!url || !/^https?:\/\//i.test(url)) return false;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	const host = parsed.hostname.toLowerCase();
	if (host === "imagedelivery.net" || host.endsWith(".imagedelivery.net")) {
		return false;
	}
	if (/\.ico$/i.test(parsed.pathname)) return false;
	return true;
}
