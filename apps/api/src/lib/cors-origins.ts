/**
 * CORS origin resolution for the API worker.
 *
 * First-party Tedix domains are always allowed. A self-hosted installation
 * runs its UI surfaces on customer-owned domains the hardcoded list can never
 * know, so origins derived from the installation's own configured surface URLs
 * (OS_URL, MCP_UI_URL, MCP_URL, TEDI_DEV_BASE_URL, API_URL) are allowed too,
 * plus any origins listed in the optional CORS_ALLOWED_ORIGINS csv var for
 * browser surfaces the API has no URL var for. Found live on the OSS
 * clean-account certification: an OS installation on a non-first-party origin
 * got no access-control-allow-origin and every oRPC call died in the browser.
 *
 * The matching itself is the shared `@tedix/worker-kit/cors` policy engine;
 * this module only builds the API's policy. Note worker-kit also rejects
 * non-normalized origins (`url.origin !== origin`): a serialized origin that
 * differs only by a trailing slash, an explicit default port or host case is
 * denied rather than echoed back as received.
 */

import {
	type CorsOriginPolicy,
	resolveCorsOrigin as resolveOriginAgainstPolicy,
} from "@tedix/worker-kit/cors";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";

const cloudDomain = platformDomain({ ENVIRONMENT: "production" });
const tunnelDomain = platformDomain({ ENVIRONMENT: "development" });
const firstPartySurfaces = ["api", "mcp", "mcp-ui", "os", "gateway"];
const FIRST_PARTY_ORIGINS = new Set([
	...firstPartySurfaces.map((surface) => `https://${surface}.${cloudDomain}`),
	`https://${cloudDomain}`,
	...firstPartySurfaces.map((surface) => `https://${surface}.${tunnelDomain}`),
	// The tunnel apex is an external site.
	`https://landing.${tunnelDomain}`,
	// Local development
	"http://localhost:3000",
	"http://localhost:3001",
	"http://localhost:3003",
	"http://localhost:3006",
	"http://localhost:3010",
	"http://localhost:8787",
]);

export interface CorsOriginEnv {
	OS_URL?: string;
	MCP_UI_URL?: string;
	MCP_URL?: string;
	TEDI_DEV_BASE_URL?: string;
	API_URL?: string;
	CORS_ALLOWED_ORIGINS?: string;
	/**
	 * Extra HTTPS subdomain suffixes (csv of bare host suffixes, e.g.
	 * "os.example.com, tunnel.example.dev") for first-party-style surfaces the
	 * URL vars cannot express. Installation manifests can set it as a var.
	 */
	CORS_SUBDOMAIN_SUFFIXES?: string;
}

function originOf(value: string | undefined): string | null {
	if (!value) return null;
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

/** Origins this installation's own configuration declares. */
export function installationOrigins(env: CorsOriginEnv): Set<string> {
	const origins = new Set<string>();
	for (const value of [
		env.OS_URL,
		env.MCP_UI_URL,
		env.MCP_URL,
		env.TEDI_DEV_BASE_URL,
		env.API_URL,
	]) {
		const origin = originOf(value);
		if (origin) origins.add(origin);
	}
	for (const entry of (env.CORS_ALLOWED_ORIGINS ?? "").split(",")) {
		const origin = originOf(entry.trim());
		if (origin) origins.add(origin);
	}
	return origins;
}

const HOST_SUFFIX_RE =
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * HTTPS subdomain suffixes this installation's own configuration declares.
 *
 * Tenant OS origins are `{slug}.{os-host}` — deriving the suffix from the
 * configured OS_URL keeps `{slug}.os.example.com` working on self-hosted
 * installs, mirroring the `os.tedix.dev` default. CORS_SUBDOMAIN_SUFFIXES
 * accepts extra bare suffixes; entries that are not plain DNS names are
 * ignored rather than widening the policy (`"com"` must never match).
 */
function installationSubdomainSuffixes(env: CorsOriginEnv): string[] {
	const suffixes: string[] = [];
	const osOrigin = originOf(env.OS_URL);
	if (osOrigin && new URL(osOrigin).protocol === "https:") {
		const host = new URL(osOrigin).hostname;
		if (
			host.includes(".") &&
			host !== "localhost" &&
			!host.endsWith(".localhost")
		) {
			suffixes.push(host);
		}
	}
	for (const entry of (env.CORS_SUBDOMAIN_SUFFIXES ?? "").split(",")) {
		const suffix = entry
			.trim()
			.toLowerCase()
			.replace(/^\*?\./, "");
		if (HOST_SUFFIX_RE.test(suffix)) suffixes.push(suffix);
	}
	return suffixes;
}

/**
 * The API's origin policy. HTTPS subdomain suffixes cover the two cases that
 * cannot be enumerated ahead of time: dev tunnel origins (any *.tedix.tech
 * subdomain — NOT the apex, tedix.tech itself is an external site) and Tedix
 * OS tenant origins ({slug}.os.tedix.dev is one multi-tenant Worker). CORS
 * here is not authorization — every request still authenticates and
 * re-derives its organization server-side. allowLocalhost stays false:
 * the local dev origins are exact entries in FIRST_PARTY_ORIGINS.
 */
function corsOriginPolicy(env: CorsOriginEnv): CorsOriginPolicy {
	return {
		exactOrigins: new Set([
			...FIRST_PARTY_ORIGINS,
			...installationOrigins(env),
		]),
		httpsSubdomainSuffixes: [
			...new Set([
				tunnelDomain,
				`os.${cloudDomain}`,
				...installationSubdomainSuffixes(env),
			]),
		],
		allowLocalhost: false,
	};
}

/** Full CORS decision: return the origin to echo, or undefined to deny. */
export function resolveCorsOrigin(
	requestOrigin: string,
	env: CorsOriginEnv,
): string | undefined {
	return (
		resolveOriginAgainstPolicy(requestOrigin, corsOriginPolicy(env)) ??
		undefined
	);
}
