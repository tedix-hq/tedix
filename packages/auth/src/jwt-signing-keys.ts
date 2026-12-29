import type DescopeSdkFactory from "@descope/node-sdk";
import * as jose from "jose";
import { TokenValidationError } from "./jwt-errors";
import { trimTrailingSlashes } from "./utils.ts";

type DescopeValidationClient = ReturnType<typeof DescopeSdkFactory>;

function normalizeDescopeBaseUrl(baseUrl?: string): string | undefined {
	const normalized =
		baseUrl === undefined ? undefined : trimTrailingSlashes(baseUrl.trim());
	if (!normalized) return undefined;
	return normalized.replace(/\/v1\/apps$/, "");
}

/**
 * Longest one signing-key fetch may take. A healthy fetch takes about 10 ms,
 * so a fetch still pending after this is stuck, not slow.
 */
const VALIDATION_BUDGET_MS = 3_000;
/**
 * The last part of the budget. A starting isolate can be too busy to look at
 * an answer that has arrived, and then the timer fires first. Ending the
 * budget with a second timer lets that answer be read before giving up.
 */
const VALIDATION_LAST_LOOK_MS = 250;
/** Refresh a key set this old on the next validation that finds it. */
const KEYS_TTL_MS = 10 * 60_000;
/** Never verify with a key set this old, even when refreshing it fails. */
const KEYS_MAX_AGE_MS = 60 * 60_000;
/** An unknown key id refetches the set at most this often. */
const UNKNOWN_KID_COOLDOWN_MS = 30_000;
/** After a failed fetch, validations without a usable key wait this long. */
const FAILED_FETCH_COOLDOWN_MS = 5_000;

type SigningKeySet = {
	/** Each published key as JSON, by key id. */
	jwks: Map<string, string>;
	/** SDK clients pinned to one published key each. */
	clients: Map<string, { jwk: string; client: DescopeValidationClient }>;
	fetchedAt: number;
	refreshStartedAt: number;
	failedAt: number;
};

const signingKeySets = new Map<string, SigningKeySet>();
const keyFetchClients = new Map<string, DescopeValidationClient>();

async function createDescopeClient(
	projectId: string,
	baseUrl: string | undefined,
	publicKey?: string,
): Promise<DescopeValidationClient> {
	const { default: DescopeSdk } = await import("@descope/node-sdk");
	return DescopeSdk({ projectId, baseUrl, publicKey });
}

class KeyFetchBudgetExceeded extends Error {}

function withValidationBudget<T>(promise: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			timer = setTimeout(
				() => reject(new KeyFetchBudgetExceeded()),
				VALIDATION_LAST_LOOK_MS,
			);
		}, VALIDATION_BUDGET_MS - VALIDATION_LAST_LOOK_MS);
	});
	promise.catch(() => {});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Fetch the project's published signing keys, the same routes the SDK uses.
 * The fetch belongs to the calling request and is never shared with another.
 */
async function fetchSigningKeys(
	client: DescopeValidationClient,
	projectId: string,
): Promise<Map<string, string>> {
	const fetchFrom = async (version: string): Promise<unknown[]> => {
		const response = await client.httpClient.get(
			`${version}/keys/${projectId}`,
		);
		if (!response.ok) {
			throw Object.assign(
				new Error(`failed to fetch public keys, status ${response.status}`),
				{ status: response.status },
			);
		}
		const body = (await response.json().catch(() => undefined)) as
			| { keys?: unknown }
			| undefined;
		if (!Array.isArray(body?.keys)) {
			throw Object.assign(new Error("public key response is not a key set"), {
				notKeySet: true,
			});
		}
		return body.keys;
	};
	let keys: unknown[];
	try {
		keys = await fetchFrom("v3");
	} catch (error) {
		const { status, notKeySet } = error as {
			status?: number;
			notKeySet?: boolean;
		};
		if (status !== 404 && !notKeySet) throw error;
		keys = await fetchFrom("v2");
	}
	const jwks = new Map<string, string>();
	for (const jwk of keys) {
		const kid = (jwk as { kid?: unknown } | null)?.kid;
		if (typeof kid === "string" && kid) jwks.set(kid, JSON.stringify(jwk));
	}
	if (jwks.size === 0) throw new Error("public key set has no usable keys");
	return jwks;
}

/**
 * Return an SDK client pinned to the key that signed the token.
 *
 * The SDK's own key cache shares one refresh promise between every validation
 * on a client. On Workers that fetch belongs to the request that started it:
 * once that request ends, every later validation waiting on it stalls or is
 * rejected, and the client had to be replaced. Tedix therefore fetches the key
 * set itself, in the request that needs it, and gives the SDK one static key
 * per client, so the SDK never fetches and still runs the full signature,
 * issuer, session and DPoP checks.
 *
 * A stale set is refreshed by one request at a time while others keep using
 * it; a refresh that fails leaves the set in use until its maximum age.
 */
export async function validationClientFor(
	projectId: string,
	baseUrl: string | undefined,
	kid: string,
): Promise<DescopeValidationClient> {
	const normalizedBaseUrl = normalizeDescopeBaseUrl(baseUrl);
	const scope = `${normalizedBaseUrl || "default"}:${projectId}`;
	let set = signingKeySets.get(scope);
	if (!set) {
		set = {
			jwks: new Map(),
			clients: new Map(),
			fetchedAt: 0,
			refreshStartedAt: 0,
			failedAt: 0,
		};
		signingKeySets.set(scope, set);
	}

	const now = Date.now();
	const age = now - set.fetchedAt;
	const usable = set.jwks.has(kid) && age < KEYS_MAX_AGE_MS;
	const shouldFetch = usable
		? age >= KEYS_TTL_MS && now - set.refreshStartedAt >= VALIDATION_BUDGET_MS
		: (set.fetchedAt === 0 || age >= UNKNOWN_KID_COOLDOWN_MS) &&
			now - set.failedAt >= FAILED_FETCH_COOLDOWN_MS;
	if (shouldFetch) {
		set.refreshStartedAt = now;
		try {
			// Loading the SDK is our own work, not a stuck fetch.
			let client = keyFetchClients.get(scope);
			if (!client) {
				client = await createDescopeClient(projectId, normalizedBaseUrl);
				keyFetchClients.set(scope, client);
			}
			const jwks = await withValidationBudget(
				fetchSigningKeys(client, projectId),
			);
			set.jwks = jwks;
			set.fetchedAt = Date.now();
			for (const [clientKid, pinned] of set.clients) {
				if (jwks.get(clientKid) !== pinned.jwk) set.clients.delete(clientKid);
			}
		} catch (error) {
			set.failedAt = Date.now();
			console.warn({
				event: "auth.signing_keys_fetch_failed",
				reason:
					error instanceof KeyFetchBudgetExceeded
						? "budget_exceeded"
						: "fetch_failed",
				budgetMs: VALIDATION_BUDGET_MS,
				keepsCachedKey: usable,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const jwk = set.jwks.get(kid);
	if (!jwk || Date.now() - set.fetchedAt >= KEYS_MAX_AGE_MS) {
		if (set.fetchedAt === 0 || Date.now() - set.fetchedAt >= KEYS_MAX_AGE_MS) {
			throw new TokenValidationError(
				"Token signing keys are temporarily unavailable",
				"KEYS_UNAVAILABLE",
			);
		}
		throw new TokenValidationError(
			"Token was signed with an unknown key",
			"VALIDATION_FAILED",
		);
	}
	let pinned = set.clients.get(kid);
	if (pinned?.jwk !== jwk) {
		pinned = {
			jwk,
			client: await createDescopeClient(projectId, normalizedBaseUrl, jwk),
		};
		set.clients.set(kid, pinned);
	}
	return pinned.client;
}

export function signingKeyId(token: string): string {
	let kid: unknown;
	try {
		kid = jose.decodeProtectedHeader(token).kid;
	} catch (error) {
		throw new TokenValidationError(
			"Token is not a well-formed JWT",
			"VALIDATION_FAILED",
			error,
		);
	}
	if (typeof kid !== "string" || !kid) {
		throw new TokenValidationError(
			"Token header names no signing key",
			"VALIDATION_FAILED",
		);
	}
	return kid;
}
