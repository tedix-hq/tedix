import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import type { ProviderAuditDiscovery } from "./provider-audit-types";
import { isPrivateOrLoopbackUrl, stringArray } from "./url-and-scopes";

function auditProtectedResourceMetadataCandidates(
	resourceUrl: string,
): string[] {
	const parsed = new URL(resourceUrl);
	const path = parsed.pathname.replace(/\/+$/, "");
	return [
		`${parsed.origin}/.well-known/oauth-protected-resource${path && path !== "/" ? path : ""}`,
		`${parsed.origin}/.well-known/oauth-protected-resource`,
	].filter((value, index, values) => values.indexOf(value) === index);
}

function auditAuthorizationServerMetadataCandidates(
	issuerUrl: string,
): string[] {
	const parsed = new URL(issuerUrl);
	const path = parsed.pathname.replace(/\/+$/, "");
	const candidates = [
		`${parsed.origin}/.well-known/oauth-authorization-server${path}`,
		`${parsed.origin}/.well-known/openid-configuration${path}`,
	];
	if (path) {
		candidates.push(`${parsed.origin}${path}/.well-known/openid-configuration`);
	}
	return candidates;
}

const AUDIT_METADATA_MAX_BYTES = 256 * 1024;

async function fetchAuditJsonFromCandidates(
	candidates: string[],
	fetchFn: typeof fetch,
	label: string,
	expectedIssuer?: string,
): Promise<{
	url: string;
	json: Record<string, unknown>;
}> {
	const errors: string[] = [];
	for (const url of candidates) {
		if (isPrivateOrLoopbackUrl(url)) {
			errors.push(`${url} -> blocked private/loopback URL`);
			continue;
		}
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 5000);
		try {
			const response = await fetchFn(url, {
				redirect: "manual",
				headers: {
					Accept: "application/json",
					"User-Agent": "Tedix Descope Outbound Audit/1.0 (+https://tedix.dev)",
				},
				signal: controller.signal,
			});
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined);
				const status =
					response.status >= 300 && response.status < 400
						? `${response.status} redirect refused`
						: response.status;
				errors.push(`${url} -> ${status}`);
				continue;
			}
			const bytes = await readBytesCapped(response, AUDIT_METADATA_MAX_BYTES);
			if (bytes === null) {
				if (!response.body?.locked) {
					void response.body?.cancel().catch(() => undefined);
				}
				errors.push(`${url} -> metadata response is too large`);
				continue;
			}
			const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				errors.push(`${url} -> non-object JSON`);
				continue;
			}
			const json = body as Record<string, unknown>;
			if (expectedIssuer !== undefined && json.issuer !== expectedIssuer) {
				errors.push(
					`${url} -> issuer does not match the protected resource issuer`,
				);
				continue;
			}
			return { url, json };
		} catch (error) {
			errors.push(
				`${url} -> ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timeout);
		}
	}
	throw baseErrorConstructors.BAD_GATEWAY({
		message: `Unable to fetch ${label}: ${errors.join("; ")}`,
	});
}

function optionalUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	try {
		return new URL(value).toString();
	} catch {
		return null;
	}
}

/** Validate an issuer identifier without canonicalizing its exact spelling. */
function optionalIssuerUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	try {
		new URL(value);
		return value;
	} catch {
		return null;
	}
}

export async function discoverOutboundAppMetadataForAudit(
	resourceUrl: string,
	fetchFn: typeof fetch = fetch,
): Promise<ProviderAuditDiscovery> {
	try {
		const protectedResource = await fetchAuditJsonFromCandidates(
			auditProtectedResourceMetadataCandidates(resourceUrl),
			fetchFn,
			"OAuth protected-resource metadata",
		);
		const resource = optionalUrl(protectedResource.json.resource);
		const authorizationServers = stringArray(
			protectedResource.json.authorization_servers,
		);
		const authorizationServer = optionalIssuerUrl(authorizationServers[0]);
		if (!authorizationServer) {
			throw baseErrorConstructors.BAD_GATEWAY({
				message: `${protectedResource.url} is missing authorization_servers[0]`,
			});
		}
		const authorizationMetadata = await fetchAuditJsonFromCandidates(
			auditAuthorizationServerMetadataCandidates(authorizationServer),
			fetchFn,
			"OAuth authorization-server metadata",
			authorizationServer,
		);
		return {
			protectedResourceMetadataUrl: protectedResource.url,
			authorizationServerMetadataUrl: authorizationMetadata.url,
			resource,
			authorizationServer,
			authorizationUrl: optionalUrl(
				authorizationMetadata.json.authorization_endpoint,
			),
			tokenUrl: optionalUrl(authorizationMetadata.json.token_endpoint),
			revocationUrl: optionalUrl(
				authorizationMetadata.json.revocation_endpoint,
			),
			dcrUrl: optionalUrl(authorizationMetadata.json.registration_endpoint),
			clientIdMetadataDocumentSupported:
				authorizationMetadata.json.client_id_metadata_document_supported ===
				true,
			scopesSupported: stringArray(protectedResource.json.scopes_supported),
			authorizationServerScopesSupported: stringArray(
				authorizationMetadata.json.scopes_supported,
			),
			codeChallengeMethodsSupported: stringArray(
				authorizationMetadata.json.code_challenge_methods_supported,
			),
			tokenEndpointAuthMethodsSupported: stringArray(
				authorizationMetadata.json.token_endpoint_auth_methods_supported,
			),
			error: null,
		};
	} catch (error) {
		return {
			protectedResourceMetadataUrl: null,
			authorizationServerMetadataUrl: null,
			resource: null,
			authorizationServer: null,
			authorizationUrl: null,
			tokenUrl: null,
			revocationUrl: null,
			dcrUrl: null,
			clientIdMetadataDocumentSupported: false,
			scopesSupported: [],
			authorizationServerScopesSupported: [],
			codeChallengeMethodsSupported: [],
			tokenEndpointAuthMethodsSupported: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
