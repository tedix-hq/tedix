import { guardedFetch } from "@tedix/ssrf-guard";
import type { CustomAdapterConfig } from "@tedix/db/schema/adapters";
import type { AdapterContext, SearchOptions } from "./base";
import { resolveLimit } from "./custom-adapter-pagination";

/** Default request timeout in ms */
export const DEFAULT_TIMEOUT = 15000;

/**
 * Build the search URL with query parameters
 */
export function buildSearchUrl(
	config: CustomAdapterConfig,
	query: string,
	options: SearchOptions,
): string {
	const searchEndpoint = config.endpoints?.search ?? "/search";
	const url = new URL(searchEndpoint, config.baseUrl);

	// Add query parameter
	// Common parameter names used by different APIs
	url.searchParams.set("q", query);

	// Add pagination
	const limit = resolveLimit(options, config);
	url.searchParams.set("limit", String(limit));

	if (options.offset !== undefined) {
		url.searchParams.set("offset", String(options.offset));
	}

	// Add filters
	if (options.minPrice !== undefined) {
		url.searchParams.set("minPrice", String(options.minPrice));
	}
	if (options.maxPrice !== undefined) {
		url.searchParams.set("maxPrice", String(options.maxPrice));
	}
	if (options.category) {
		url.searchParams.set("category", options.category);
	}
	if (options.brand) {
		url.searchParams.set("brand", options.brand);
	}
	if (options.inStock !== undefined) {
		url.searchParams.set("inStock", String(options.inStock));
	}

	// Add sort
	if (options.sort) {
		url.searchParams.set("sort", options.sort);
	}

	return url.toString();
}

/**
 * Build request headers with authentication
 *
 * NOTE: Auth credentials (token, username, password, oauth2.clientId, oauth2.clientSecret)
 * are now injected via the adapter bindings system. The registry hydrates these values
 * from app_secrets into the config at runtime.
 */
export async function buildHeaders(
	config: CustomAdapterConfig,
	_ctx: AdapterContext,
): Promise<Record<string, string>> {
	const headers: Record<string, string> = {
		Accept: "application/json",
		"Content-Type": "application/json",
	};

	// Add custom headers from config
	if (config.headers) {
		Object.assign(headers, config.headers);
	}

	// Add authentication
	// NOTE: Auth credentials are hydrated from bindings by the registry
	const auth = config.auth as
		| (Record<string, unknown> & { type?: string; headerName?: string })
		| undefined;
	if (auth) {
		// Get credentials from runtime-hydrated config
		const token = auth.token as string | undefined;
		const username = auth.username as string | undefined;
		const password = auth.password as string | undefined;
		const oauth2 = auth.oauth2 as Record<string, unknown> | undefined;

		switch (auth.type) {
			case "bearer":
				if (token) {
					headers["Authorization"] = `Bearer ${token}`;
				}
				break;

			case "api_key":
				if (token) {
					const headerName = auth.headerName ?? "X-API-Key";
					headers[headerName] = token;
				}
				break;

			case "basic":
				if (username && password) {
					const credentials = btoa(`${username}:${password}`);
					headers["Authorization"] = `Basic ${credentials}`;
				}
				break;

			case "oauth2":
				// OAuth2 token should be pre-fetched and stored in auth.token
				// Token refresh logic would be implemented separately
				if (oauth2 && token) {
					headers["Authorization"] = `Bearer ${token}`;
				}
				break;

			case "none":
			default:
				// No authentication
				break;
		}
	}

	return headers;
}

/**
 * Make an HTTP request with timeout handling
 */
export async function makeRequest(
	url: string,
	options: {
		method: "GET" | "POST" | "PUT" | "DELETE";
		headers: Record<string, string>;
		body?: string;
		timeout: number;
		signal?: AbortSignal;
	},
): Promise<Response> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), options.timeout);

	// Combine signals if external signal provided
	const signal = options.signal
		? combineSignals(options.signal, controller.signal)
		: controller.signal;

	try {
		// `url` comes from tenant-saved adapter config: no local, private or
		// Tedix-owned host, and every redirect hop is checked again.
		const response = await guardedFetch(
			url,
			{
				method: options.method,
				headers: options.headers,
				body: options.body,
				signal,
			},
			{ allowHttp: true },
		);

		clearTimeout(timeoutId);
		return response;
	} catch (error) {
		clearTimeout(timeoutId);

		if (
			error instanceof Error &&
			error.name === "AbortError" &&
			controller.signal.aborted
		) {
			throw new Error(`Request timed out after ${options.timeout}ms`);
		}
		throw error;
	}
}

/**
 * Combine multiple AbortSignals into one
 */
function combineSignals(...signals: AbortSignal[]): AbortSignal {
	const controller = new AbortController();

	for (const signal of signals) {
		if (signal.aborted) {
			controller.abort();
			break;
		}
		signal.addEventListener("abort", () => controller.abort(), {
			once: true,
		});
	}

	return controller.signal;
}
