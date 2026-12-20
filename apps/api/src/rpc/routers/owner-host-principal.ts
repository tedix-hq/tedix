import {
	getOwnerUserExternalAgentPrincipal,
	OWNER_USER_BINDING_TYPE,
} from "@tedix/db/queries/external-agent-identity/owner-host-sessions";
import { createExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { rethrowIdentityError } from "./external-agent-identity-policy";

/** Reserved: only openOwnerHostSession mints principals with this key prefix. */
export const OWNER_HOST_PRINCIPAL_KEY_PREFIX = "owner-host-";

async function ownerHostPrincipalKey(userId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(userId),
	);
	const hex = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${OWNER_HOST_PRINCIPAL_KEY_PREFIX}${hex.slice(0, 12)}`;
}

function ownerHostDisplayName(context: BaseContext): string {
	const claims = (context.user ?? {}) as Record<string, unknown>;
	const name = typeof claims.name === "string" ? claims.name.trim() : "";
	const email = typeof claims.email === "string" ? claims.email.trim() : "";
	const label = name || email.split("@")[0]?.trim() || "their owner";
	return `Plugin hosts of ${label}`.slice(0, 200);
}

/**
 * Get or create the caller's single owner_user principal. The binding is the
 * canonical user id from verified active membership; organization comes only
 * from authenticated context. A suspended or retired principal stays so.
 */
export async function ensureOwnerHostPrincipal(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const existing = await getOwnerUserExternalAgentPrincipal(context.db, {
		organizationId,
		userId,
	});
	let principal = existing;
	if (!principal) {
		try {
			principal = await createExternalAgentPrincipal(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				key: await ownerHostPrincipalKey(userId),
				displayName: ownerHostDisplayName(context),
				credentialBindingType: OWNER_USER_BINDING_TYPE,
				credentialBindingId: userId,
				createdByType: "user",
				createdById: userId,
				metadata: { ownerBound: true, source: "mcp-plugin" },
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	}
	if (principal.status !== "active") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Owner-host principal is ${principal.status}`,
		);
	}
	return principal;
}
