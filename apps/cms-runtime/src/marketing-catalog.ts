import type { cmsDb } from "./core-store";
import { catalogApiResponse } from "./marketing-catalog-api";
import { cachedCatalogResponse } from "./marketing-catalog-cache";
import type { MarketingEnv } from "./marketing-env";

export async function marketingCatalogResponse(
	request: Request,
	url: URL,
	path: string,
	env: MarketingEnv,
	db: ReturnType<typeof cmsDb>,
): Promise<Response> {
	const visitor = request.headers.get("cf-connecting-ip");
	if (request.method !== "GET")
		return catalogApiResponse(url, path, env, db, visitor);
	const response = await cachedCatalogResponse(url, () =>
		catalogApiResponse(url, path, env, db, visitor),
	);
	if (path !== "/api/catalog/apps" || !response.ok) return response;
	// Cache API hits can carry the zone's longer Browser Cache TTL. Restore
	// the search policy after lookup without changing the stored edge response.
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "public, max-age=60");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
