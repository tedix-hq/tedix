import type { DbClient } from "@tedix/db/client";
import { getAggregateAppLinkTargets } from "@tedix/db/queries/aggregate-app-links";
import { createError, ErrorCodes } from "../orpc";

// Linking runs before the tenant guard, so both must report unavailable sources alike.
export function aggregateAppUnavailableError() {
	return createError(
		ErrorCodes.BAD_REQUEST,
		"aggregateApps references an unavailable app.",
	);
}

/**
 * Check each caller-supplied aggregate entry against the app it links to and
 * refresh its stored slug. Entries link by `appId`, which is required; an
 * entry without one, or naming an unknown id, is rejected.
 */
export async function linkAggregateAppEntries<T>(
	db: DbClient,
	entries: T[] | undefined,
): Promise<T[] | undefined> {
	if (!Array.isArray(entries) || entries.length === 0) return entries;
	const appIds = entries.map((entry) => {
		const value =
			entry && typeof entry === "object"
				? (entry as Record<string, unknown>).appId
				: undefined;
		if (typeof value !== "string" || value.length === 0)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"aggregateApps entries must carry an appId.",
			);
		return value;
	});
	const targets = await getAggregateAppLinkTargets(db, {
		ids: appIds,
		slugs: [],
	});
	const byId = new Map(targets.map((target) => [target.id, target]));
	return entries.map((entry, index) => {
		const appId = appIds[index] as string;
		const target = byId.get(appId);
		if (!target) throw aggregateAppUnavailableError();
		return { ...entry, appId: target.id, slug: target.slug };
	});
}

/** {@link linkAggregateAppEntries} for both aggregate lists of a metadata patch. */
export async function linkMetadataAggregateApps<T>(
	db: DbClient,
	metadata: T,
): Promise<T> {
	const mcpConfig = (metadata as { mcpConfig?: unknown } | null | undefined)
		?.mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return metadata;
	const config = mcpConfig as {
		aggregateApps?: unknown[];
		inactiveAggregateApps?: unknown[];
	};
	if (
		!Array.isArray(config.aggregateApps) &&
		!Array.isArray(config.inactiveAggregateApps)
	)
		return metadata;
	return {
		...metadata,
		mcpConfig: {
			...config,
			...(Array.isArray(config.aggregateApps)
				? {
						aggregateApps: await linkAggregateAppEntries(
							db,
							config.aggregateApps,
						),
					}
				: {}),
			...(Array.isArray(config.inactiveAggregateApps)
				? {
						inactiveAggregateApps: await linkAggregateAppEntries(
							db,
							config.inactiveAggregateApps,
						),
					}
				: {}),
		},
	};
}
