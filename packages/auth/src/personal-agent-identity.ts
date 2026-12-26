import { guardedFetch, validateUrl } from "@tedix/ssrf-guard";
import { createLocalJWKSet, type JWK, type JSONWebKeySet } from "jose";

export interface PersonalAgentClientPolicy {
	/** Absent means any public HTTPS client; an empty list admits none. */
	allowedClientIds?: readonly string[];
	blockedClientIds?: readonly string[];
}

interface ClientIdentity {
	metadata: {
		clientId: string;
		jwksUri: string;
		clientName?: string;
		redirectUris: string[];
	};
	keys: JSONWebKeySet;
	expiresAt: number;
}

const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_CLIENTS = 200;
const CACHE_MS = 5 * 60_000;
const REFRESH_MS = 30_000;
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];

function requireValue(condition: unknown): asserts condition {
	if (!condition) throw new Error("invalid personal agent identity");
}

function publicHttps(raw: string) {
	requireValue(raw.length <= 2048 && !validateUrl(raw));
	const url = new URL(raw);
	requireValue(!url.username && !url.password && !url.hash);
	return url;
}

export function publicPersonalAgentKey(value: unknown): JWK {
	requireValue(value && typeof value === "object" && !Array.isArray(value));
	const key = value as JWK;
	requireValue(PRIVATE_MEMBERS.every((name) => !(name in key)));
	requireValue(key.kty === "EC" || key.kty === "RSA");
	return key;
}

export interface PersonalAgentKeyResolverOptions {
	fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
	now?: () => number;
	/**
	 * The verifying host's own HTTPS origin, which hosts its agents'
	 * identity documents. The public-URL guard refuses that origin, so
	 * documents there come from `loadOwnDocument` instead of the network.
	 */
	ownOrigin?: string;
	loadOwnDocument?: (url: string) => Promise<Record<string, unknown> | null>;
}

/** One instance per isolate, with bounded caches and in-flight fetches. */
export function createPersonalAgentIdentityResolver(
	options: PersonalAgentKeyResolverOptions,
) {
	const now = options.now ?? Date.now;
	const cache = new Map<string, ClientIdentity>();
	const pending = new Map<string, Promise<ClientIdentity>>();
	// Failed lookups and unknown kids also consume the refresh budget.
	const attempts = new Map<string, number>();
	const ownOrigin = options.loadOwnDocument ? options.ownOrigin : undefined;

	function isOwn(raw: string): boolean {
		if (!ownOrigin || raw.length > 2048 || !URL.canParse(raw)) return false;
		const url = new URL(raw);
		return url.protocol === "https:" && url.origin === ownOrigin;
	}

	/** An agent URL: on this host's own origin, or a guarded public one. */
	function agentUrl(raw: string) {
		if (!isOwn(raw)) return publicHttps(raw);
		const url = new URL(raw);
		requireValue(!url.username && !url.password && !url.hash);
		return url;
	}

	async function document(url: string): Promise<Record<string, unknown>> {
		if (isOwn(url)) {
			agentUrl(url);
			const own = await options.loadOwnDocument!(url);
			requireValue(own);
			return own;
		}
		publicHttps(url);
		const response = await guardedFetch(
			url,
			{
				headers: { Accept: "application/json" },
				signal: AbortSignal.timeout(5000),
			},
			{ maxRedirects: 0, fetchFn: options.fetchFn },
		);
		requireValue(response.ok && response.body);
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				requireValue(size <= MAX_DOCUMENT_BYTES);
				chunks.push(value);
			}
		} finally {
			await reader.cancel();
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
		requireValue(value && typeof value === "object" && !Array.isArray(value));
		return value as Record<string, unknown>;
	}

	async function clientIdentity(clientId: string, force = false) {
		const existing = cache.get(clientId);
		if (existing && !force && existing.expiresAt > now()) return existing;
		const inflight = pending.get(clientId);
		if (inflight) return inflight;
		const last = attempts.get(clientId);
		requireValue(last === undefined || now() - last >= REFRESH_MS);
		requireValue(pending.size < MAX_CLIENTS);
		if (attempts.size >= MAX_CLIENTS && !attempts.has(clientId)) {
			// Fail closed while the oldest cooldown is active; don't let an attacker
			// churn identities to erase another client's refresh limit.
			const oldest = attempts.entries().next().value;
			requireValue(oldest && now() - oldest[1] >= REFRESH_MS);
			attempts.delete(oldest[0]);
		}
		attempts.delete(clientId);
		attempts.set(clientId, now());
		const load = (async () => {
			const { client_id, jwks_uri, client_name, redirect_uris } =
				await document(clientId);
			requireValue(client_id === clientId && typeof jwks_uri === "string");
			requireValue(agentUrl(jwks_uri).host === agentUrl(clientId).host);
			const metadata = {
				clientId: client_id,
				jwksUri: jwks_uri,
				clientName:
					typeof client_name === "string"
						? // People read this name when they decide on a sign-in, so it
							// may not reorder or break the text around it.
							client_name
								.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
								.trim()
								.slice(0, 100) || undefined
						: undefined,
				redirectUris: Array.isArray(redirect_uris)
					? redirect_uris.filter(
							(uri): uri is string =>
								typeof uri === "string" && uri.length <= 2048,
						)
					: [],
			};
			const jwks = await document(metadata.jwksUri);
			requireValue(
				Array.isArray(jwks.keys) &&
					jwks.keys.length > 0 &&
					jwks.keys.length <= 32,
			);
			const keys = { keys: jwks.keys.map(publicPersonalAgentKey) };
			const result = { metadata, keys, expiresAt: now() + CACHE_MS };
			if (cache.size >= MAX_CLIENTS) cache.delete(cache.keys().next().value!);
			cache.set(clientId, result);
			return result;
		})();
		pending.set(clientId, load);
		try {
			return await load;
		} finally {
			pending.delete(clientId);
		}
	}

	return async (
		clientId: string,
		kid: string | undefined,
		policy?: PersonalAgentClientPolicy,
	) => {
		agentUrl(clientId);
		requireValue(!policy?.blockedClientIds?.includes(clientId));
		requireValue(
			!policy?.allowedClientIds || policy.allowedClientIds.includes(clientId),
		);
		let material = await clientIdentity(clientId);
		if (
			kid !== undefined &&
			!material.keys.keys.some((key) => key.kid === kid)
		) {
			material = await clientIdentity(clientId, true);
		}
		return {
			metadata: material.metadata,
			keys: createLocalJWKSet(material.keys),
		};
	};
}
