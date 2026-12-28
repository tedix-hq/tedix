import { eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { isAggregateSourceAllowed } from "../app-aggregate-sources";
import { appColumns, isBindable } from "./skill-mcp-binding-apps";

/**
 * An installed proxy can inherit a provider's tools without owning tool rows.
 * Follow only unfiltered aggregate links; filtered mounts require their own
 * method-level authorization and must not become a grant for the whole app.
 *
 * The proxy itself must be bindable for the organization. A linked app is
 * followed when it is bindable too, or when the gateway's aggregate ownership
 * rule serves it to the linking app (`isAggregateSourceAllowed`): an org-owned
 * install over a private Tedix platform base app (`acme-peec` → `peec`)
 * resolves here exactly as it does in the gateway. Another tenant's private app
 * is never followed.
 */
export async function skillMcpProxyIncludesSource(
	db: DbClient,
	params: { organizationId: string; appSlug: string; sourceAppSlug: string },
): Promise<boolean> {
	// `host` is the organization of the app whose link named this ref; the
	// root proxy has none and must itself be bindable.
	const pending: Array<{ id?: string; slug?: string; host?: string }> = [
		{ slug: params.appSlug },
	];
	const visited = new Set<string>();
	for (let reads = 0; pending.length && reads < 8; reads++) {
		const ref = pending.shift()!;
		const [app] = await db
			.select(appColumns)
			.from(apps)
			.where(ref.id ? eq(apps.id, ref.id) : eq(apps.slug, ref.slug!))
			.limit(1);
		if (!app || visited.has(app.id) || app.visibility === "disabled") continue;
		if (
			!isBindable(app, params.organizationId) &&
			!(
				ref.host &&
				(await isAggregateSourceAllowed(db, ref.host, app.organizationId))
			)
		)
			continue;
		visited.add(app.id);
		if (app.slug === params.sourceAppSlug) return true;
		const links = app.metadata?.mcpConfig?.aggregateApps;
		if (!Array.isArray(links)) continue;
		for (const link of links) {
			if (
				link.toolIds !== undefined ||
				link.endpointPrefixes !== undefined ||
				link.readOnly === true
			)
				continue;
			const host = app.organizationId;
			if (link.appId) pending.push({ id: link.appId, host });
			else if (link.slug) pending.push({ slug: link.slug, host });
			if (pending.length >= 8) break;
		}
	}
	return false;
}
