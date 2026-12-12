import type {
	CatalogAppDetail,
	ListCatalogAppsInput,
	ListCatalogAppsOutput,
} from "@tedix/api-contract/schemas/catalog-apps";
import type { BaseContext } from "../rpc/context";

type CatalogCacheContext = Pick<BaseContext, "env" | "waitUntil">;

/** Only the global public browse projection is shared; search stays fresh. */
export function catalogListCache(
	context: CatalogCacheContext,
	input: ListCatalogAppsInput,
) {
	if (input.search?.trim()) return undefined;
	const key = Object.fromEntries(
		Object.entries(input)
			.filter(([name, value]) => name !== "search" && value !== undefined)
			.sort(([a], [b]) => a.localeCompare(b)),
	);
	return catalogCache<ListCatalogAppsOutput>(context, "list", key);
}

export function catalogDetailCache(context: CatalogCacheContext, slug: string) {
	return catalogCache<CatalogAppDetail>(context, "detail", slug);
}

function catalogCache<T>(
	context: CatalogCacheContext,
	projection: "list" | "detail",
	key: unknown,
) {
	const version = context.env.CF_VERSION_METADATA?.id;
	const waitUntil = context.waitUntil;
	if (!version || !waitUntil || typeof caches === "undefined") return undefined;
	const edge = caches.default;
	const url = new URL("https://catalog-cache.invalid/" + projection);
	url.searchParams.set("version", version);
	url.searchParams.set("input", JSON.stringify(key));
	const request = new Request(url);
	return {
		async match(): Promise<T | undefined> {
			try {
				const hit = await edge.match(request);
				return hit ? await hit.json<T>() : undefined;
			} catch {
				// Cache availability must not prevent a catalog read.
				return undefined;
			}
		},
		put(value: T) {
			// A minute bounds stale visibility/health after any catalog mutation.
			waitUntil(
				edge
					.put(
						request,
						Response.json(value, {
							headers: { "Cache-Control": "public, max-age=60" },
						}),
					)
					.catch(() => undefined),
			);
		},
	};
}
