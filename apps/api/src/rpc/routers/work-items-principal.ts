import { getExternalAgentPrincipalByCredential } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { getRequestOrganizationMembership } from "../org-membership";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { browserAgentMetadata } from "../browser-agent-seat";
import {
	type ExternalWorkExecutor,
	type VerifiedExternalAgent,
	verifiedExternalAgent,
} from "./work-items-external-agent-session";
import { assertTediAccess } from "./work-items-tedi-access";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

export type VerifiedActiveWorkActor =
	| {
			type: "user";
			id: string;
			sessionId?: undefined;
			externalSessionKey?: undefined;
	  }
	| {
			type: "tedi";
			id: string;
			sessionId?: undefined;
			externalSessionKey?: undefined;
	  }
	| {
			type: "external_agent";
			id: string;
			sessionId: string;
			externalSessionKey: string;
	  };

/**
 * Resolve a Work actor only from the authenticated credential and re-check its
 * active org membership/session. Organization API keys and service identities
 * are intentionally excluded from accountable human/agent writes.
 */
export async function verifiedActiveWorkActor(
	context: BaseContext,
	orgId: string,
	purpose = "Work mutation",
): Promise<VerifiedActiveWorkActor> {
	const external = await verifiedExternalAgent(context, orgId);
	if (external) {
		return {
			type: "external_agent",
			id: external.executor.id,
			sessionId: external.executor.sessionId,
			externalSessionKey: external.externalSessionKey,
		};
	}
	if (context.tediId) {
		await assertTediAccess(context, context.tediId, orgId);
		return { type: "tedi", id: context.tediId };
	}
	if (context.authType === "user" && typeof context.user?.sub === "string") {
		const membership = await verifiedActiveUserMembership(
			context,
			orgId,
			"active",
			purpose,
		);
		return { type: "user", id: membership.userId };
	}
	throw createReasonedError(
		ErrorCodes.FORBIDDEN,
		"work_actor_required",
		`${purpose} requires an active user, tedi, or external-agent credential`,
	);
}

/**
 * CANONICAL PRINCIPAL ENUMERATION. This is the single place that enumerates
 * every accountable principal type a Work Item write can act as —
 * `user | organization | tedi | external_agent` — and how each is derived from
 * the authenticated context (gateway-verified external agent first, then tedi,
 * then user JWT, then org-scoped API key). Add a new principal type HERE, not
 * at a call site, so the Work observation ledger and every future
 * principal-typed surface stay in agreement.
 */
export async function workObservationPrincipal(
	context: BaseContext,
	orgId: string,
): Promise<{
	type: "user" | "organization" | "tedi" | "external_agent";
	id: string;
	sessionId?: string;
}> {
	const external = await verifiedExternalAgent(context, orgId);
	if (external) {
		if (!external.creditEligible) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				external.ownerBound
					? "Owner-host Agent-Sessions are owner-asserted and cannot create corroboration credit"
					: "Derived external-agent sessions cannot create corroboration credit",
			);
		}
		return {
			type: "external_agent",
			id: external.executor.id,
			sessionId: external.executor.sessionId,
		};
	}
	if (context.tediId) {
		await assertTediAccess(context, context.tediId, orgId);
		return { type: "tedi", id: context.tediId };
	}
	if (context.authType === "user" && typeof context.user?.sub === "string") {
		const membership = await verifiedActiveUserMembership(
			context,
			orgId,
			"active Work principal",
		);
		return { type: "user", id: membership.userId };
	}
	if (context.authType === "apikey") {
		const boundExternal = context.apiKey?.id
			? await getExternalAgentPrincipalByCredential(context.db, {
					organizationId: orgId,
					credentialBindingId: context.apiKey.id,
				})
			: null;
		if (boundExternal) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An external-agent API key must corroborate through its active immutable MCP session",
			);
		}
		return { type: "organization", id: `organization:${orgId}` };
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"An accountable user, organization, tedi, or external-agent principal is required",
	);
}

export interface VerifiedWorkItemCommentAuthor {
	authorType: "user" | "tedi" | "external_agent" | "system";
	authorId: string;
	executor?: ExternalWorkExecutor;
	metadata: Record<string, unknown> | undefined;
}

/** Derive persisted comment authorship exclusively from authenticated context. */
export async function verifiedWorkItemCommentAuthor(
	context: BaseContext,
	orgId: string,
	metadata: Record<string, unknown> | undefined,
): Promise<VerifiedWorkItemCommentAuthor> {
	if (context.browserAgentSeat) {
		if (context.authType !== "user" || !context.user?.sub?.trim())
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Browser agent comments require user authentication",
			);
		const membership = await getRequestOrganizationMembership(
			context,
			orgId,
			context.user.sub.trim(),
			{ canonicalUserId: context.userId },
		);
		if (
			membership?.status !== "active" ||
			membership.userId !== context.browserAgentSeat.userId ||
			membership.kind !== "browser_agent"
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Browser agent membership changed",
			);
		const scrubbed = { ...metadata };
		for (const key of EXTERNAL_AGENT_RESERVED_METADATA_KEYS)
			delete scrubbed[key];
		return {
			authorType: "external_agent",
			authorId: membership.userId,
			metadata: {
				...scrubbed,
				...browserAgentMetadata(context.browserAgentSeat),
			},
		};
	}
	const external = await verifiedExternalAgent(context, orgId);
	if (external) {
		return {
			authorType: "external_agent",
			authorId: external.executor.id,
			executor: external.executor,
			metadata: stampExternalAgentMetadata(external, metadata),
		};
	}
	if (context.tediId) {
		await assertTediAccess(context, context.tediId, orgId);
		return {
			authorType: "tedi",
			authorId: context.tediId,
			metadata,
		};
	}
	if (context.authType === "user" && typeof context.user?.sub === "string") {
		const membership = await verifiedActiveUserMembership(context, orgId);
		return {
			authorType: "user",
			authorId: membership.userId,
			metadata,
		};
	}
	if (context.authType === "apikey" && context.apiKey?.id) {
		return {
			authorType: "system",
			authorId: `apikey:${context.apiKey.id}`,
			metadata,
		};
	}
	if (context.serviceAccount?.clientId) {
		return {
			authorType: "system",
			authorId: `service:${context.serviceAccount.clientId}`,
			metadata,
		};
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Authenticated Work Item comment identity is required",
	);
}

/**
 * Reserved metadata keys the platform stamps from gateway-verified identity.
 * Caller-supplied values for these keys are ALWAYS scrubbed before the stamp
 * so an external agent can never spoof its own session attribution.
 */
const EXTERNAL_AGENT_RESERVED_METADATA_KEYS = [
	"agentSession",
	"agentHarness",
	"externalAgentPrincipalId",
	"externalAgentSessionId",
	"externalAgentClientRecordId",
] as const;

/**
 * Scrub the reserved keys from caller metadata, then stamp the verified
 * external-agent identity fields. Single implementation for every
 * external-agent metadata write (comments, attempts, and evidence).
 */
export function stampExternalAgentMetadata(
	external: VerifiedExternalAgent,
	metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const scrubbed = { ...metadata };
	for (const key of EXTERNAL_AGENT_RESERVED_METADATA_KEYS) {
		delete scrubbed[key];
	}
	return {
		...scrubbed,
		agentSession: external.externalSessionKey,
		agentHarness: external.harness,
		externalAgentPrincipalId: external.executor.id,
		externalAgentSessionId: external.executor.sessionId,
		externalAgentClientRecordId: external.clientRecordId,
	};
}
