import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { resolveOwnerHostSession } from "@tedix/db/queries/external-agent-identity/owner-host-sessions";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

export type ExternalWorkExecutor = {
	type: "external_agent";
	id: string;
	sessionId: string;
};

export interface VerifiedExternalAgent {
	executor: ExternalWorkExecutor;
	externalSessionKey: string;
	harness: string;
	modelId?: string;
	modelVersion?: string;
	clientRecordId: string;
	creditEligible: boolean;
	/**
	 * True for an owner-host session: the identity is asserted by the
	 * authenticated human owner's plugin host, not proven by a machine
	 * credential. Never credit eligible; `clientRecordId` is a marker.
	 */
	ownerBound?: true;
}

/** Stable non-secret client marker for an owner-host session. */
function ownerHostClientRecordId(sessionId: string): string {
	return `owner-host:${sessionId}`;
}

/**
 * Resolve the calling human's own active owner-host Agent-Session. Shared by
 * Work admission and the edge preflight so both enforce the same predicate:
 * active session, active `owner_user` principal bound to this user's canonical
 * id, same organization.
 */
export async function resolveCallerOwnerHostSession(
	context: BaseContext,
	orgId: string,
	sessionId: string,
) {
	if (context.authType !== "user" || typeof context.user?.sub !== "string") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Owner-host Agent-Sessions require an authenticated human user",
		);
	}
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"active owner-host",
	);
	const resolved = await resolveOwnerHostSession(context.db, {
		organizationId: orgId,
		userId: membership.userId,
		sessionId,
	});
	if (!resolved) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Owner-host Agent-Session is not an active session of this user in this organization",
		);
	}
	return resolved;
}

export async function verifiedExternalAgent(
	context: BaseContext,
	orgId: string,
): Promise<VerifiedExternalAgent | null> {
	const supplied = [
		context.externalAgentPrincipalId,
		context.externalAgentSessionId,
		context.externalAgentClientRecordId,
	];
	if (supplied.every((value) => !value)) {
		if (!context.ownerHostSessionId) return null;
		// Defense in depth: withAuth already resolved this session for the
		// forwarded user; re-check it against the Work Item's organization.
		const { principal, session } = await resolveCallerOwnerHostSession(
			context,
			orgId,
			context.ownerHostSessionId,
		);
		return {
			executor: {
				type: "external_agent",
				id: principal.id,
				sessionId: session.id,
			},
			externalSessionKey: session.externalSessionKey,
			harness: session.harness,
			modelId: session.modelId,
			modelVersion: session.modelVersion,
			clientRecordId: ownerHostClientRecordId(session.id),
			creditEligible: false,
			ownerBound: true,
		};
	}
	if (context.ownerHostSessionId) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Conflicting external-agent and owner-host identities",
		);
	}
	if (supplied.some((value) => !value)) {
		const missing = ["principal", "session", "MCP credential"].filter(
			(_, index) => !supplied[index],
		);
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			`Incomplete external-agent gateway identity: no ${missing.join(" or ")}. Run \`tedix agent start\` to issue a complete credential, then retry`,
		);
	}
	const principalId = context.externalAgentPrincipalId!;
	const sessionId = context.externalAgentSessionId!;
	const clientRecordId = context.externalAgentClientRecordId!;
	const resolved = await resolveAuthorizedExternalAgentMcpSession(context.db, {
		organizationId: orgId,
		principalId,
		sessionId,
		clientRecordId,
		now: new Date().toISOString(),
	});
	if (!resolved) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"External-agent principal, session, or MCP credential is no longer active. Run `tedix agent start` to open a new session, then retry",
		);
	}
	return {
		executor: { type: "external_agent", id: principalId, sessionId },
		externalSessionKey: resolved.session.externalSessionKey,
		harness: resolved.session.harness,
		modelId: resolved.session.modelId,
		modelVersion: resolved.session.modelVersion,
		clientRecordId,
		creditEligible: resolved.session.creditEligible,
	};
}
