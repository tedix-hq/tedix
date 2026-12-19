/** Authentication shared by kernel voice routes and scoped-token minting. */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { validateUserSession } from "@tedix/auth/user-session";
import { getTenantId } from "@tedix/auth/types";
import {
	extractBearerToken,
	extractWebSocketBearerToken,
} from "@tedix/worker-kit/request-auth";

import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationByDescopeId } from "@tedix/db/queries/organizations/records";
import { verifyKernelWsToken } from "./ws-token";
import { hasActiveVoiceMembership } from "./voice-membership";

interface KernelIdentity {
	descopeUserId: string;
	organizationId: string;
}

type KernelAuthResult =
	| { ok: true; identity: KernelIdentity }
	| { ok: false; response: Response };

export function jsonError(
	status: number,
	error: string,
	message: string,
): Response {
	return Response.json({ error, message }, { status });
}

export function extractKernelEdgeToken(request: Request): string | null {
	return (
		extractBearerToken(request.headers.get("Authorization")) ??
		extractWebSocketBearerToken(request.headers.get("Sec-WebSocket-Protocol"))
	);
}

export function readPlatformServiceToken(env: CloudflareEnv): string | null {
	const token = (env as CloudflareEnv & { PLATFORM_SERVICE_TOKEN?: string })
		.PLATFORM_SERVICE_TOKEN;
	return typeof token === "string" && token.length > 0 ? token : null;
}

/** Authenticate voice requests with a scoped token or a validated user session. */
export async function authenticateKernelEdge(
	request: Request,
	env: CloudflareEnv,
): Promise<KernelAuthResult> {
	const token = extractKernelEdgeToken(request);
	if (!token) {
		return {
			ok: false,
			response: jsonError(401, "Unauthorized", "Missing token"),
		};
	}

	const requestedOrganizationId = new URL(request.url).searchParams.get(
		"organization",
	);

	// Path 1 — scoped kernel WS token (no Descope round-trip).
	const platformServiceToken = readPlatformServiceToken(env);
	if (platformServiceToken) {
		const scoped = await verifyKernelWsToken(token, platformServiceToken);
		if (scoped) {
			if (
				requestedOrganizationId &&
				requestedOrganizationId !== scoped.organizationId
			) {
				// Same Descope-id-vs-D1-UUID normalization as the JWT path below:
				// the Tedix OS client names the org by its Descope tenant id; accept it
				// when it resolves to the token's scoped org (cold path — one DB
				// read only on mismatch).
				const requestedOrg = await getOrganizationByDescopeId(
					coreDb(env),
					requestedOrganizationId,
				).catch(() => null);
				if (requestedOrg?.id !== scoped.organizationId) {
					return {
						ok: false,
						response: jsonError(
							403,
							"Forbidden",
							"Token is not scoped to the requested organization",
						),
					};
				}
			}
			return authorizeVoiceIdentity(
				env,
				scoped.organizationId,
				scoped.descopeUserId,
			);
		}
	}

	return authenticateKernelSessionJwt(token, requestedOrganizationId, env);
}

/** Validate a user session and resolve its authorized canonical organization. */
export async function authenticateKernelSessionJwt(
	token: string,
	requestedOrganizationId: string | null,
	env: CloudflareEnv,
): Promise<KernelAuthResult> {
	let payload: Awaited<ReturnType<typeof validateUserSession>>;
	try {
		payload = await validateUserSession(token, env, "api:kernel-edge");
	} catch (error) {
		const message = error instanceof Error ? error.message : "invalid token";
		return { ok: false, response: jsonError(401, "Unauthorized", message) };
	}

	const db = coreDb(env);
	const tenantId = getTenantId(payload);
	let claimOrganizationId: string | null = null;
	let claimOrganizationLookupFailed = false;
	if (tenantId) {
		try {
			claimOrganizationId =
				(await getOrganizationByDescopeId(db, tenantId))?.id ?? null;
		} catch (error) {
			claimOrganizationLookupFailed = true;
			console.warn("[kernel.edge] claim org resolution failed", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	// Normalize the user's own Descope tenant alias before checking membership
	// in the canonical D1 organization namespace.
	const normalizedRequestedOrganizationId =
		requestedOrganizationId && tenantId && requestedOrganizationId === tenantId
			? claimOrganizationId
			: requestedOrganizationId;
	const organizationId =
		normalizedRequestedOrganizationId ?? claimOrganizationId;
	if (!organizationId && claimOrganizationLookupFailed) {
		return {
			ok: false,
			response: jsonError(
				503,
				"Service Unavailable",
				"Organization lookup unavailable; retry.",
			),
		};
	}
	if (!organizationId) {
		return {
			ok: false,
			response: jsonError(403, "Forbidden", "No organization context"),
		};
	}
	return authorizeVoiceIdentity(env, organizationId, payload.sub);
}

async function authorizeVoiceIdentity(
	env: CloudflareEnv,
	organizationId: string,
	descopeUserId: string,
): Promise<KernelAuthResult> {
	const active = await hasActiveVoiceMembership(
		env,
		organizationId,
		descopeUserId,
	);
	if (active === null)
		return {
			ok: false,
			response: jsonError(
				503,
				"Service Unavailable",
				"Organization membership check unavailable; retry.",
			),
		};
	if (!active)
		return {
			ok: false,
			response: jsonError(
				403,
				"Forbidden",
				"Active organization membership required",
			),
		};
	return {
		ok: true,
		identity: { descopeUserId, organizationId },
	};
}
