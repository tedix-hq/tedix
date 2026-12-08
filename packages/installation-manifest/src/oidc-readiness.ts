import type { IdentityReadinessCheck } from "./identity-readiness";

export interface OidcReadinessOptions {
	/** Realm issuer, for Keycloak `https://id.example.eu/realms/tedix`. */
	issuer: string;
	/** OS origin; its `/login` is the redirect URL the client must allow. */
	osUrl: string;
	/** Redirect URIs registered on the client, when the operator can supply them. */
	registeredRedirectUris?: string[];
	fetchImplementation?: typeof fetch;
}

export interface OidcReadinessReport {
	ok: boolean;
	provider: "oidc";
	issuer: string;
	redirectUrl: string;
	checks: IdentityReadinessCheck[];
}

function pass(id: string, detail: string): IdentityReadinessCheck {
	return { id, status: "passed", detail };
}
function fail(id: string, detail: string): IdentityReadinessCheck {
	return { id, status: "failed", detail };
}

/**
 * Read-only readiness check for an OIDC identity provider such as Keycloak,
 * the self-host option next to Descope. It reads discovery and the key set
 * only. It checks that the sign-in the OS uses is possible: code flow with
 * PKCE S256, signing keys, and the redirect URL.
 */
export async function preflightOidcIdentity(
	options: OidcReadinessOptions,
): Promise<OidcReadinessReport> {
	const doFetch = options.fetchImplementation ?? fetch;
	const issuer = options.issuer.replace(/\/+$/, "");
	if (
		!issuer.startsWith("https://") &&
		!/^http:\/\/(localhost|127\.0\.0\.1)/.test(issuer)
	)
		throw new Error("OIDC issuer must use HTTPS (HTTP only for localhost)");
	const redirectUrl = new URL("/login", options.osUrl).toString();
	const checks: IdentityReadinessCheck[] = [];
	let discovery: Record<string, unknown> | null = null;
	try {
		const response = await doFetch(
			`${issuer}/.well-known/openid-configuration`,
			{
				redirect: "error",
			},
		);
		discovery = response.ok
			? ((await response.json()) as Record<string, unknown>)
			: null;
		if (!discovery)
			checks.push(fail("oidc.discovery", `HTTP ${response.status}`));
	} catch {
		checks.push(fail("oidc.discovery", "discovery request failed"));
	}
	if (discovery) {
		checks.push(
			discovery.issuer === issuer
				? pass("oidc.issuer", "issuer matches")
				: fail("oidc.issuer", `discovery issuer did not match ${issuer}`),
		);
		const list = (key: string) =>
			Array.isArray(discovery![key]) ? (discovery![key] as unknown[]) : [];
		checks.push(
			list("code_challenge_methods_supported").includes("S256")
				? pass("oidc.pkce", "PKCE S256 supported")
				: fail("oidc.pkce", "PKCE S256 is not advertised"),
		);
		checks.push(
			list("grant_types_supported").includes("authorization_code") &&
				typeof discovery.authorization_endpoint === "string" &&
				typeof discovery.token_endpoint === "string"
				? pass("oidc.code-flow", "authorization code flow available")
				: fail("oidc.code-flow", "authorization code flow is not advertised"),
		);
		try {
			const jwksUri = String(discovery.jwks_uri ?? "");
			const jwks = (await (
				await doFetch(jwksUri, { redirect: "error" })
			).json()) as {
				keys?: unknown[];
			};
			checks.push(
				jwks.keys?.length
					? pass("oidc.jwks", `${jwks.keys.length} signing key(s)`)
					: fail("oidc.jwks", "no signing keys published"),
			);
		} catch {
			checks.push(fail("oidc.jwks", "key set request failed"));
		}
	}
	if (options.registeredRedirectUris)
		checks.push(
			options.registeredRedirectUris.includes(redirectUrl)
				? pass("oidc.redirect", `${redirectUrl} is registered`)
				: fail(
						"oidc.redirect",
						`${redirectUrl} is not a registered redirect URI`,
					),
		);
	checks.sort((a, b) => a.id.localeCompare(b.id));
	return {
		ok: checks.every((c) => c.status === "passed"),
		provider: "oidc",
		issuer,
		redirectUrl,
		checks,
	};
}
