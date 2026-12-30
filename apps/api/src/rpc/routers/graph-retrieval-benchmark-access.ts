import { isPlatformPrincipal } from "@tedix/auth/types";
import type { AuditActorType } from "@tedix/db/queries/audit/write";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { getRequestOrganizationMembership } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export type BenchmarkActor = {
	type: Exclude<AuditActorType, "anonymous" | "kernel" | "m2m" | "system">;
	id: string;
};

export function resolveGraphBenchmarkActor(
	context: BaseContext,
): BenchmarkActor {
	if (context.externalAgentPrincipalId) {
		return { type: "external_agent", id: context.externalAgentPrincipalId };
	}
	if (context.tediId) {
		return { type: "tedi", id: context.tediId };
	}
	if (context.authType === "user" && context.user?.sub) {
		return { type: "user", id: context.user.sub };
	}
	if (context.authType === "apikey" && context.apiKey?.id) {
		return { type: "api_key", id: context.apiKey.id };
	}
	if (context.serviceAccount?.clientId) {
		return { type: "service", id: context.serviceAccount.clientId };
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"A stable accountable principal is required for benchmark writes",
	);
}

export function resolveGraphBenchmarkOrganizationId(
	context: BaseContext,
	requestedOrganizationId?: string,
): string {
	const scopedOrganizationId =
		context.organizationId ?? context.apiKey?.organizationId;
	if (
		requestedOrganizationId &&
		scopedOrganizationId &&
		requestedOrganizationId !== scopedOrganizationId
	) {
		const crossOrgPlatformPrincipal =
			!context.externalAgentPrincipalId &&
			!context.tediId &&
			isPlatformPrincipal(context);
		if (!crossOrgPlatformPrincipal) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Benchmark access cannot cross the authenticated organization scope",
			);
		}
		return requestedOrganizationId;
	}
	const resolved = requestedOrganizationId ?? scopedOrganizationId;
	if (!resolved) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Organization scope is required for graph benchmarks",
		);
	}
	return resolved;
}

export async function requireGraphBenchmarkGovernanceActor(
	context: BaseContext,
	organizationId: string,
): Promise<BenchmarkActor> {
	const actor = resolveGraphBenchmarkActor(context);
	if (actor.type === "user") {
		if (isPlatformPrincipal(context)) return actor;
		const membership = await getRequestOrganizationMembership(
			context,
			organizationId,
			actor.id,
		);
		if (
			membership?.status === "active" &&
			(membership.role === "owner" || membership.role === "admin")
		) {
			return actor;
		}
	}
	if (actor.type === "tedi" && isPlatformPrincipal(context)) {
		const tedi = await getTediById(context.db, actor.id);
		if (tedi?.organizationId === organizationId && tedi.status === "active") {
			return actor;
		}
	}
	if (
		(actor.type === "api_key" || actor.type === "service") &&
		isPlatformPrincipal(context)
	) {
		return actor;
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Locking or graduating a graph benchmark requires an owner/admin, platform authority, or active admin-scoped tedi",
	);
}
