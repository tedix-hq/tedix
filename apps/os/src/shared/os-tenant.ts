import { resolveSurfaceTenant } from "@tedix/tenant-directory";
import {
	assertCanonicalSessionBrokerOrigin,
	SESSION_BROKER_LOGIN_ORIGIN,
} from "@tedix/auth/session-broker";

export type OsPlatformDomain = "tedix.dev" | "tedix.tech";

const DEVELOPMENT_PLATFORM_DOMAIN = "tedix.tech";
const DEVELOPMENT_OS_HOST = `os.${DEVELOPMENT_PLATFORM_DOMAIN}`;

export function resolveOsPlatformDomain(hostname: string): OsPlatformDomain {
	const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
	return normalized === DEVELOPMENT_OS_HOST ||
		normalized.endsWith(`.${DEVELOPMENT_OS_HOST}`)
		? DEVELOPMENT_PLATFORM_DOMAIN
		: "tedix.dev";
}

export type OsTenantRoute =
	| Readonly<{ kind: "tenant"; slug: string }>
	| Readonly<{ kind: "launcher" }>
	| Readonly<{ kind: "local"; slug: string | null }>
	| Readonly<{ kind: "invalid" }>;

/**
 * Resolve an OS hostname to its route. A thin re-derivation of the single
 * hostname-grammar authority in `@tedix/tenant-directory`. Production uses
 * `*.os.tedix.dev`; the explicit shared-production development lane uses the
 * identical grammar under `*.os.tedix.tech`. Custom hosts need an edge-injected tenant hint from a fresh verified claim;
 * arbitrary hostnames otherwise fail closed to `invalid`.
 */
export function resolveOsTenant(
	hostname: string,
	installationOsOrigin = typeof __OS_URL__ === "string"
		? __OS_URL__
		: undefined,
): OsTenantRoute {
	const normalizedHostname = hostname.trim().toLowerCase().replace(/\.$/, "");
	// The edge emits this only after a fresh active-claim lookup. This is a UI
	// routing hint; API calls still prove membership in the asserted host tenant.
	if (
		typeof document !== "undefined" &&
		typeof window !== "undefined" &&
		normalizedHostname === window.location.hostname
	) {
		const slug = document.querySelector<HTMLMetaElement>(
			'meta[name="tedix-custom-host-tenant"]',
		)?.content;
		if (slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
			return { kind: "tenant", slug };
	}
	if (
		installationOsOrigin &&
		installationOsOrigin !== SESSION_BROKER_LOGIN_ORIGIN
	) {
		// A standalone installation serves only its declared launcher host. It
		// cannot claim arbitrary workers.dev siblings as tenant subdomains.
		try {
			const configured =
				assertCanonicalSessionBrokerOrigin(installationOsOrigin);
			return normalizedHostname === new URL(configured).hostname
				? { kind: "launcher" }
				: { kind: "invalid" };
		} catch {
			return { kind: "invalid" };
		}
	}
	const resolved = resolveSurfaceTenant(hostname, {
		platformDomain: resolveOsPlatformDomain(hostname),
		expectedSurface: "os",
	});
	if (resolved.surface !== "os") return { kind: "invalid" };
	if (resolved.kind === "tenant" && resolved.slug) {
		return { kind: "tenant", slug: resolved.slug };
	}
	if (resolved.kind === "apex") return { kind: "launcher" };
	if (resolved.kind === "local") return { kind: "local", slug: resolved.slug };
	return { kind: "invalid" };
}
