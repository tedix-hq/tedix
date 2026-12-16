import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { implement } from "@orpc/server";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { memoryGraphContract } from "@tedix/api-contract/contracts/memory-graph";
import { requireOrgId } from "../../org-scope";

export const memoryGraphOs =
	implement(memoryGraphContract).$context<BaseContext>();

export const authed = memoryGraphOs.use(withAuth);

export const loadGraphProjectionCertification = () =>
	import("../../../services/graph-projection-certification");

export const loadGraphProjectionDrain = () =>
	import("../../../services/graph-projection-drain");

export const loadGraphProjectionEntities = () =>
	import("../../../services/graph-projection-entities");

export const loadGraphProjectionSchema = () =>
	import("../../../services/graph-projection-schema");

/**
 * Enforce the org-from-context invariant for a graph sync: a non-platform
 * caller may only sync their own org and may not pass a foreign `orgId`.
 * Platform principals may sync any org.
 */

export /**
 * Enforce the org-from-context invariant for a graph sync: a non-platform
 * caller may only sync their own org and may not pass a foreign `orgId`.
 * Platform principals may sync any org.
 */
function resolveSyncOrgId(
	context: BaseContext,
	requestedOrgId?: string,
): string {
	if (isPlatformPrincipal(context)) {
		return requestedOrgId ?? requireOrgId(context);
	}
	const orgId = requireOrgId(context);
	if (requestedOrgId && requestedOrgId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Cannot sync the graph for another organization",
		);
	}
	return orgId;
}

export function requireGraphMaintenanceAuthority(context: BaseContext): void {
	if (context.externalAgentPrincipalId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External agents may contribute benchmark and entity evidence but cannot run graph projection maintenance",
		);
	}
	if (context.tediId) {
		const scopes = context.tediScopes ?? [];
		if (
			scopes.includes("*") ||
			scopes.includes("platform:admin") ||
			scopes.includes("mcp:memory.admin")
		) {
			return;
		}
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Graph projection maintenance requires mcp:memory.admin",
		);
	}
	if (
		context.authType === "user" &&
		(context.userRole === "owner" ||
			context.userRole === "admin" ||
			isPlatformPrincipal(context))
	) {
		return;
	}
	if (context.authType === "apikey") {
		const scopes = context.apiKey?.scopes ?? [];
		if (
			scopes.includes("*") ||
			scopes.includes("platform:admin") ||
			scopes.includes("mcp:memory.admin")
		) {
			return;
		}
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Graph projection maintenance requires owner/admin or mcp:memory.admin authority",
	);
}
