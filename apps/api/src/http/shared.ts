import { resolveUntrustedContentOrigin } from "../lib/untrusted-origin";

export async function readMediaSession(
	request: Request,
	env: CloudflareEnv,
	surface:
		| "api:artifacts"
		| "api:skill-media"
		| "api:video-renders"
		| "api:os-exports",
) {
	const { extractRequestToken } = await import("../lib/request-token");
	const token = extractRequestToken((name) => request.headers.get(name));
	if (!token) return null;
	if (surface === "api:os-exports") {
		const { resolveLocalDemoUser } = await import("@tedix/auth/local-demo");
		const demo = resolveLocalDemoUser({
			environment: env.ENVIRONMENT,
			projectId: env.DESCOPE_PROJECT_ID,
			token,
			url: request.url,
			enabled:
				(env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string })
					.TEDIX_LOCAL_DEMO_ENABLED === "true",
		});
		if (demo) return demo;
	}
	const { validateUserSession } = await import("@tedix/auth/user-session");
	return validateUserSession(token, env, surface).catch(() => null);
}

/**
 * A tenant override requires active membership in the target organization.
 * Same-tenant requests use the verified tenant claim without an extra lookup.
 */
export async function resolveMediaRouteOrgId(
	db: import("@tedix/db/client").DbClient,
	payload: import("@tedix/auth/types").JWTPayload,
	headerTenantId: string | undefined,
): Promise<string | undefined> {
	const { resolveTenantOverride } = await import("@tedix/auth/types");
	const { tenantId, isCrossTenantOverride } = resolveTenantOverride(
		payload,
		headerTenantId,
	);
	if (!tenantId) return undefined;
	const { getOrganizationByDescopeId } =
		await import("@tedix/db/queries/organizations");
	const org = await getOrganizationByDescopeId(db, tenantId);
	if (!org) return undefined;
	if (isCrossTenantOverride) {
		if (!payload.sub) return undefined;
		const { getMemberAccessByUserId } =
			await import("@tedix/db/queries/organization-members");
		const member = await getMemberAccessByUserId(db, org.id, payload.sub);
		if (member?.status !== "active") return undefined;
	}
	return org.id;
}

/**
 * Move an ALREADY-SIGNED byte request onto the untrusted-content origin.
 *
 * The signature covers only the resource identity and expiry, never the host
 * (`lib/artifact-url.ts:tokenMessage`, `lib/skill-media-url.ts:tokenMessage`),
 * so path + query transplant verbatim. Returns null when the origin is unset
 * (status quo: serve here) or when the request already arrived on it.
 */
export function untrustedContentRedirect(
	env: CloudflareEnv,
	requestUrl: string,
): Response | null {
	const resolution = resolveUntrustedContentOrigin(env);
	if (resolution.state !== "configured") return null;
	const url = new URL(requestUrl);
	if (url.origin === resolution.origin) return null;
	return new Response(null, {
		status: 302,
		headers: {
			Location: new URL(url.pathname + url.search, resolution.origin).href,
			"Cache-Control": "private, no-store",
		},
	});
}
