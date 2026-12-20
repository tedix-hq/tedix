import { ORPCError } from "@orpc/server";
import { validateToken } from "@tedix/auth/jwt";
import { TokenValidationError } from "@tedix/auth/jwt-errors";
import { extractTediRuntimeApiScopes } from "@tedix/auth/tedi-identity";
import { extractTediJwtClaims, getTenantId } from "@tedix/auth/types";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "./context";
import { resolveOrganizationForIdentityToken } from "./descope-identity-resolution";
import { resolveServiceBindingOrganizationId } from "./forwarded-mcp-user";
import { base, createError, ErrorCodes } from "./orpc";
import { AuthStrategyRejection } from "./orpc-authentication";

/**
 * Tedi authentication middleware (V2).
 *
 * Validates Descope JWT from tedi containers and extracts identity:
 * - tediId: from top-level JWT claim
 * - descopeUserId: from JWT template ({{user.userId}})
 * - entityType: "tedi"
 *
 * Also accepts service binding passthrough from apps/tedi Worker.
 *
 * Used by: mcpCredentials.resolve, connections (tedi endpoints)
 */
export const withTediAuth = base.middleware(async ({ context, next }) => {
	// Service Binding detection
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		if (!context.organizationId) {
			context.organizationId =
				await resolveServiceBindingOrganizationId(context);
		}
		return next({ context });
	}

	const authHeader =
		context.headers.get("Authorization") ??
		context.headers.get("authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		throw createError(ErrorCodes.UNAUTHORIZED, "Missing Authorization header");
	}

	const token = authHeader.slice("Bearer ".length);
	if (!token.startsWith("eyJ")) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Invalid token format — expected JWT",
		);
	}

	try {
		const payload = await validateToken(token, {
			projectId: context.env.DESCOPE_PROJECT_ID,
			baseUrl: context.env.DESCOPE_BASE_URL,
			allowTediJwt: true,
			auditClaims: {
				surface: "api:rpc.tedi-auth",
				expected: [context.env.DESCOPE_PROJECT_ID],
			},
		});

		const { claims: tediClaims, error: tediClaimError } =
			extractTediJwtClaims(payload);
		if (!tediClaims) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				tediClaimError ?? "Not a tedi JWT — missing first-class tedi claims",
			);
		}

		context.authType = "tedi";
		context.tediId = tediClaims.tediId;
		context.descopeUserId = tediClaims.descopeUserId;
		context.tediScopes = extractTediRuntimeApiScopes(payload);

		const tenantId = getTenantId(payload);
		if (tenantId && !context.organizationId) {
			try {
				const org = await resolveOrganizationForIdentityToken(
					context,
					payload,
					tenantId,
				);
				if (org) {
					context.organizationId = org.id;
				}
			} catch (error) {
				console.warn(
					"[Auth] Tedi JWT middleware: failed to resolve org from tenant claim",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		// Cross-tedi guard
		const tediIdHeader =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (tediIdHeader && tediIdHeader !== tediClaims.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"X-Tedix-Tedi-Id header does not match JWT tediId claim",
			);
		}

		return next({ context });
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		if (
			error instanceof TokenValidationError &&
			(error.code === "KEYS_UNAVAILABLE" || error.code === "MISSING_PROJECT_ID")
		) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Token validation temporarily unavailable",
			);
		}
		throw createError(ErrorCodes.UNAUTHORIZED, "Tedi JWT validation failed");
	}
});

export function authRejectionReason(error: unknown): string {
	if (error instanceof AuthStrategyRejection) return error.reason;
	if (error instanceof TokenValidationError) {
		switch (error.code) {
			case "TOKEN_EXPIRED":
				return "token_expired";
			case "SIGNATURE_INVALID":
				return "invalid_signature";
			case "CLAIM_VALIDATION_FAILED":
				return "invalid_claims";
			default:
				return "token_validation_failed";
		}
	}
	if (error instanceof ORPCError && error.code === ErrorCodes.FORBIDDEN)
		return "forbidden";
	return "strategy_failed";
}

export function isUnattributedMcpBootstrapRead(
	context: BaseContext,
	path: readonly string[],
): boolean {
	// These reads let the trusted edge find a mount or verify a session before
	// it has a tool caller. They do not read Work. Forwarded tool calls retain
	// the private review fence, including when they target the same procedures.
	return (
		context.serviceBindingPrincipal === "mcp-edge" &&
		context.authType === "service-binding" &&
		!context.user &&
		!context.descopeUserId &&
		!context.gatewayEndUserId &&
		!context.tediId &&
		!context.externalAgentPrincipalId &&
		!context.approvedToolUserId &&
		!context.headers.has("X-Tedix-Mcp-Tool-Id") &&
		!context.exchangedToken &&
		(path.join("/") === "apps/getBySlugWithTools" ||
			path.join("/") === "externalAgentIdentity/resolveSessionAuth")
	);
}
