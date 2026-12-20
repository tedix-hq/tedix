import {
	decodeAuditCursor,
	encodeAuditCursor,
} from "@tedix/api-contract/schemas/audit-cursor";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type {
	MemoryEntityActor,
	MemoryEntityPageCursor,
} from "@tedix/db/queries/memory-entities";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

/**
 * Stable, server-verified governance identity. API keys deliberately collapse
 * to their organization root so minting a second key cannot manufacture
 * proposer/reviewer independence.
 */
export function resolveMemoryEntityActor(
	context: Pick<
		BaseContext,
		| "apiKey"
		| "authType"
		| "externalAgentPrincipalId"
		| "organizationId"
		| "serviceAccount"
		| "tediId"
		| "user"
	>,
): MemoryEntityActor | null {
	if (context.externalAgentPrincipalId) {
		return {
			type: "external_agent",
			id: context.externalAgentPrincipalId,
		};
	}
	if (context.tediId) {
		return { type: "tedi", id: context.tediId };
	}
	if (typeof context.user?.sub === "string" && context.user.sub.length > 0) {
		return { type: "user", id: context.user.sub };
	}
	if (context.apiKey?.id) {
		const organizationId =
			context.organizationId ?? context.apiKey.organizationId;
		return organizationId
			? { type: "api_key", id: `organization:${organizationId}` }
			: null;
	}
	if (context.serviceAccount?.clientId) {
		return { type: "service", id: context.serviceAccount.clientId };
	}
	if (context.authType === "service-binding" && context.organizationId) {
		return {
			type: "service",
			id: `${context.authType}:organization:${context.organizationId}`,
		};
	}
	return null;
}

export function requireMemoryEntityActor(
	context: BaseContext,
): MemoryEntityActor {
	const actor = resolveMemoryEntityActor(context);
	if (actor) return actor;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"A stable authenticated principal is required for entity evidence",
	);
}

/**
 * Canonical entity creation and adjudication are restricted to accountable
 * organizational governors. External agents may propose but can never pass
 * this gate, even when their request arrived through a privileged binding.
 */
export function hasMemoryEntityGovernanceAuthority(
	context: Pick<
		BaseContext,
		| "apiKey"
		| "authType"
		| "externalAgentPrincipalId"
		| "tediId"
		| "tediScopes"
		| "user"
		| "userRole"
	>,
): boolean {
	if (context.externalAgentPrincipalId) return false;
	if (context.tediId) {
		const scopes = context.tediScopes ?? [];
		return (
			scopes.includes("*") ||
			scopes.includes("platform:admin") ||
			scopes.includes("mcp:memory.admin")
		);
	}
	if (context.authType === "user") {
		return (
			context.userRole === "owner" ||
			context.userRole === "admin" ||
			Boolean(context.user && isPlatformPrincipal({ user: context.user }))
		);
	}
	if (context.authType === "apikey") {
		const scopes = context.apiKey?.scopes ?? [];
		return (
			scopes.includes("*") ||
			scopes.includes("platform:admin") ||
			scopes.includes("platform:admin")
		);
	}
	return false;
}

export function requireMemoryEntityGovernor(
	context: BaseContext,
): MemoryEntityActor {
	if (!hasMemoryEntityGovernanceAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Canonical entity governance requires an owner/admin, a platform-scoped API key, or an accountable tedi with memory-admin authority",
		);
	}
	const actor = requireMemoryEntityActor(context);
	if (
		actor.type !== "user" &&
		actor.type !== "api_key" &&
		actor.type !== "tedi"
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Canonical entity governance requires an accountable user, API-key organization root, or tedi",
		);
	}
	return actor;
}

export function rethrowMemoryEntityError(error: unknown): never {
	if (
		!(error instanceof Error) ||
		error.name !== "MemoryEntityGovernanceError"
	) {
		throw error;
	}
	const reason = (error as Error & { reason?: string }).reason;
	switch (reason) {
		case "entity_not_found":
		case "mention_not_found":
		case "proposal_not_found":
		case "source_fact_not_found":
		case "wrong_org":
			throw createError(ErrorCodes.NOT_FOUND, "Not found", error);
		case "invalid_operation":
			throw createError(ErrorCodes.BAD_REQUEST, error.message, error);
		case "entity_inactive":
		case "immutable_mention_conflict":
		case "no_state_change":
		case "proposal_conflict":
		case "review_conflict":
		case "reviewer_not_independent":
		case "state_changed":
			throw createError(ErrorCodes.CONFLICT, error.message, error);
	}
	throw error;
}

export function encodeCursor(
	cursor: MemoryEntityPageCursor | null,
): string | null {
	return cursor
		? encodeAuditCursor({ timestamp: cursor.at, id: cursor.id })
		: null;
}

export function decodeCursor(
	value: string | undefined,
): MemoryEntityPageCursor | undefined {
	if (value === undefined) return undefined;
	const cursor = decodeAuditCursor(value);
	if (!cursor) throw createError(ErrorCodes.BAD_REQUEST, "cursor is not valid");
	return { at: cursor.timestamp, id: cursor.id };
}
