import { guardedFetch, SsrfBlockedError } from "@tedix/ssrf-guard";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { sleep } from "@tedix/worker-kit/sleep";
import type { FetchLike } from "./connection-discovery-types.ts";
import { trimTrailingSlashes } from "./utils.ts";

const METADATA_FETCH_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const METADATA_FETCH_TIMEOUT_MS = 5_000;
const METADATA_MAX_BYTES = 256 * 1024;

export interface OAuthMetadataDocument {
	url: string;
	json: Record<string, unknown>;
}

/**
 * Try each candidate URL, returning the first valid JSON object document.
 * Returns `null` (with the accumulated per-candidate errors) when every
 * candidate is unavailable, so callers can fall back instead of throwing.
 */
export async function tryFetchJsonFromCandidates(
	candidates: string[],
	fetchFn: FetchLike,
): Promise<{
	result: OAuthMetadataDocument | null;
	errors: string[];
}> {
	const errors: string[] = [];
	for (const url of new Set(candidates)) {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (attempt > 0) await sleep(250);
			const controller = new AbortController();
			const timeout = setTimeout(
				() => controller.abort(),
				METADATA_FETCH_TIMEOUT_MS,
			);
			try {
				// SSRF guard: metadata candidates derive from remote-supplied values
				// (the operator's MCP URL on hop 1, the fetched document's
				// `authorization_servers[0]` on hop 2), so every candidate — and
				// every redirect hop it returns — is validated before fetching.
				const response = await guardedFetch(
					url,
					{
						signal: controller.signal,
						headers: {
							Accept: "application/json",
							"User-Agent": "Tedix MCP Catalog/1.0 (+https://tedix.dev)",
						},
					},
					{ fetchFn },
				);
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					if (
						attempt === 0 &&
						METADATA_FETCH_RETRY_STATUSES.has(response.status)
					) {
						continue;
					}
					errors.push(`${url} -> ${response.status}`);
					break;
				}
				const bytes = await readBytesCapped(
					response,
					METADATA_MAX_BYTES,
					controller.signal,
				);
				if (bytes === null) {
					// Cancel here too if Content-Length let us skip the read.
					void response.body?.cancel().catch(() => undefined);
					errors.push(`${url} -> metadata response is too large`);
					break;
				}
				const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
				if (!json || typeof json !== "object" || Array.isArray(json)) {
					errors.push(`${url} -> non-object JSON`);
					break;
				}
				return {
					result: { url, json: json as Record<string, unknown> },
					errors,
				};
			} catch (error) {
				if (controller.signal.aborted) {
					errors.push(`${url} -> metadata request timed out`);
					break;
				}
				if (error instanceof SsrfBlockedError) {
					// Deterministic refusal — retrying cannot change the verdict.
					errors.push(`${url} -> ${error.message}`);
					break;
				}
				if (attempt === 0) continue;
				errors.push(
					`${url} -> ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				clearTimeout(timeout);
			}
		}
	}
	return { result: null, errors };
}

export async function fetchJsonFromCandidates(
	candidates: string[],
	fetchFn: FetchLike,
	label: string,
): Promise<OAuthMetadataDocument> {
	const { result, errors } = await tryFetchJsonFromCandidates(
		candidates,
		fetchFn,
	);
	if (result) return result;
	throw new Error(`Unable to fetch ${label}: ${errors.join("; ")}`);
}

export function protectedResourceMetadataCandidates(
	resourceUrl: string,
): string[] {
	const parsed = new URL(resourceUrl);
	const path = trimTrailingSlashes(parsed.pathname);
	return [
		`${parsed.origin}/.well-known/oauth-protected-resource${path && path !== "/" ? path : ""}`,
		`${parsed.origin}/.well-known/oauth-protected-resource`,
		// Cloudflare Access advertises protected-resource metadata on this
		// documented vendor path rather than the RFC 9728 well-known path.
		`${parsed.origin}/.well-known/cloudflare-access-protected-resource${path && path !== "/" ? path : ""}`,
		`${parsed.origin}/.well-known/cloudflare-access-protected-resource`,
	];
}

export function authorizationServerMetadataCandidates(
	issuerUrl: string,
): string[] {
	const parsed = new URL(issuerUrl);
	const path = trimTrailingSlashes(parsed.pathname);
	return [
		`${parsed.origin}/.well-known/oauth-authorization-server${path && path !== "/" ? path : ""}`,
		`${parsed.origin}/.well-known/oauth-authorization-server`,
	];
}
