import { ORPCError } from "@orpc/server";
import type { JWTPayload } from "@tedix/auth/types";
import { withIdentityRoutingSnapshot } from "@tedix/db/identity-routing-cache";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { measureMiningPhase } from "../lib/mining-phase-timing";
import { bindBrowserAgentSeat } from "./browser-agent-seat";
import type { BaseContext } from "./context";
import {
	authenticateForwardedMcpUserJwt,
	isExternalAgentWorkloadExchangeCall,
} from "./forwarded-mcp-user";
import { readGatewayAgentIdentityHeaders } from "./gateway-identity-headers";
import { createError, ErrorCodes } from "./orpc";

export function bindWorkloadExchange(context: BaseContext): void {
	if (!isExternalAgentWorkloadExchangeCall(context.headers, context.url)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External-agent workload exchange is not valid for this procedure",
		);
	}
	context.authType = "service-binding";
	// The signed workload assertion is the tenant authority. The targeted
	// router resolves its canonical principal before establishing org scope;
	// never trust X-Tedix-Org-Id on this public bootstrap path.
	context.organizationId = undefined;
}

const forwardedIdentities = new WeakMap<JWTPayload, readonly unknown[]>();

function forwardedIdentityBinding(context: BaseContext) {
	return [
		context.db,
		context.env,
		context.headers,
		JSON.stringify([...context.headers]),
		context.organizationId,
		context.userId,
		context.ownerHostSessionId,
		context.browserAgentSeat,
		context.organizationMembership,
		context.userRole,
		context.userMembershipKind,
		context.userPermissionOverrides,
		context.descopeUserId,
		context.crossTenantOverrideActive,
		JSON.stringify(context.user),
	];
}

export function hasVerifiedForwardedMcpUser(context: BaseContext): boolean {
	const verified = context.user && forwardedIdentities.get(context.user);
	return Boolean(
		verified &&
		context.authType === "user" &&
		forwardedIdentityBinding(context).every(
			(value, i) => value === verified[i],
		) &&
		(typeof context.user?.exp !== "number" ||
			context.user.exp * 1000 > Date.now()),
	);
}

export async function bindForwardedMcpUser(
	context: BaseContext,
): Promise<void> {
	try {
		await measureMiningPhase(context, "auth.forwarded", () =>
			withIdentityRoutingSnapshot(context.db, () =>
				authenticateForwardedMcpUserJwt(context),
			),
		);
		await bindBrowserAgentSeat(context);
		if (context.user)
			forwardedIdentities.set(context.user, forwardedIdentityBinding(context));
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		// Token/permission failures above are explicit ORPCErrors. An
		// unexpected identity lookup failure is not an invalid credential:
		// preserve the cause without exposing SQL or triggering login loops.
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Forwarded MCP identity resolution is temporarily unavailable",
			error,
		);
	}
}

export function readActingUserHeader(context: BaseContext): void {
	// Acting user (kernel direct reads): a forwarded user-id claim from
	// the trusted service-binding caller (apps/mcp home tools), so downstream
	// can resolve the user's own provider connection. NOT an auth grant —
	// service-binding scopes still apply; this only carries the identity.
	if (!context.descopeUserId) {
		const actingUser =
			context.headers.get("X-Tedix-Acting-User") ??
			context.headers.get("x-tedix-acting-user");
		if (actingUser) context.descopeUserId = actingUser;
	}
}

export async function bindApprovedToolUser(
	context: BaseContext,
	approvedToolUser: string,
): Promise<void> {
	if (context.serviceBindingPrincipal !== "mcp-edge" || !context.organizationId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Approved tool authority requires the MCP gateway",
		);
	const member = await getMemberByUserId(
		context.db,
		context.organizationId,
		approvedToolUser,
	);
	if (member?.status !== "active" || !["owner", "admin"].includes(member.role))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The approver is no longer an active owner or admin",
		);
	context.userRole = member.role;
	context.approvedToolUserId = approvedToolUser;
}

export function readServiceBindingAgentIdentity(context: BaseContext): void {
	// Tedi principal: the MCP edge forwards the calling tedi's id and the
	// capability scopes it resolved from D1 `tedis.mcp_capability_profile`.
	// This IS an authority grant — `isPlatformPrincipal()` honors `platform:admin`
	// in `tediScopes`, which is how a `platform_admin` tedi (e.g. the CTO)
	// exercises cross-org platform operations. It cannot be re-derived from the
	// tedi's JWT (tedi tokens carry no roles), and it cannot be spoofed from
	// outside: these headers are only readable on the trusted Worker-to-Worker
	// binding. Deliberately does NOT populate `context.user` — a tedi is not a
	// human principal, so `user.sub`-keyed paths (e.g. createOrganization's
	// creator branch, listOrganizations' `authType === "user"` gate) stay
	// closed to tedis and must name an explicit owner instead.
	if (!context.tediId) {
		const tediIdHeader =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (tediIdHeader) context.tediId = tediIdHeader;
	}
	readGatewayAgentIdentityHeaders(context);
}

export async function bindExchangedToken(
	context: BaseContext,
	exchangedToken: string,
	path: readonly string[],
): Promise<void> {
	const { verifyForwardedExchangedToken } =
		await import("../services/token-exchange-broker");
	let claims: Awaited<ReturnType<typeof verifyForwardedExchangedToken>>;
	try {
		claims = await verifyForwardedExchangedToken(
			context,
			exchangedToken,
			path.join("/"),
		);
	} catch (error) {
		if (error instanceof Error && error.name === "TokenExchangeRefused")
			throw createError(ErrorCodes.UNAUTHORIZED, error.message);
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Exchanged token verification is temporarily unavailable",
			error,
		);
	}
	context.exchangedToken = {
		jti: claims.jti,
		subject: claims.sub,
		actorChain: claims.actorChain,
		scopes: claims.scopes,
	};
	context.tediScopes = claims.scopes;
}
