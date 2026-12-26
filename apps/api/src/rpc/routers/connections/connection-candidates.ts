import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { missingConnectionScopes } from "@tedix/api-contract/utils/connection-scopes";
import { fetchConnectionToken } from "@tedix/auth/connections";
import {
	fetchPersonalConnectionToken,
	fetchNamedTenantConnectionToken,
} from "@tedix/auth/named-connection-tokens";
import {
	getConnectionInstance,
	recordConnectionGrant,
} from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getDescopeManagement } from "../../../lib/descope-management";
import { assertConnectionResourceArguments } from "../../../services/connection-resource-policy";
import { assertOwnAccessForToolCall } from "../../../services/connection-access-check";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createReasonedError,
} from "../../orpc";
import { tenantConnectionHandoffUrl } from "../catalog/tenant-install-handoff";
import { enforceConnectionConsumerGrants } from "./consumer-grant-resolution";

export type CredentialScope = "tenant" | "user" | "hybrid";

export type CredentialPreference = "user-first" | "tenant-first";

export type CredentialResolutionTarget =
	| {
			kind: "user";
			source: "caller" | "owner";
			userId: string;
	  }
	| {
			kind: "tenant";
			tenantId: string;
	  };

export function buildCredentialResolutionTargets(args: {
	descopeTenantId: string;
	scope?: CredentialScope;
	preference?: CredentialPreference;
	callerUserId?: string;
	ownerUserId?: string | null;
	/** Whether the acting human owns the target organization. */
	actingUserOwnsOrganization?: boolean;
}): CredentialResolutionTarget[] {
	const scope = args.scope ?? "tenant";
	const userTargets: CredentialResolutionTarget[] = [];
	// A user-scoped connection is always the authenticated human's personal
	// credential. In particular, never substitute a Tedi owner's credential for
	// another human: doing so would let a guest execute an external call as that
	// owner. Hybrid keeps its explicit user-first opt-in for visiting operators.
	const callerPersonalAllowed =
		scope === "user" ||
		args.actingUserOwnsOrganization === true ||
		(scope === "hybrid" && args.preference === "user-first");
	if (args.callerUserId && callerPersonalAllowed) {
		userTargets.push({
			kind: "user",
			source: "caller",
			userId: args.callerUserId,
		});
	}
	if (
		args.ownerUserId &&
		// A Tedi may use its owner credential when there is no authenticated
		// human caller. Once a human is present, user scope is strictly theirs.
		!(scope === "user" && args.callerUserId) &&
		!userTargets.some(
			(target) => target.kind === "user" && target.userId === args.ownerUserId,
		)
	) {
		userTargets.push({
			kind: "user",
			source: "owner",
			userId: args.ownerUserId,
		});
	}
	const tenantTarget: CredentialResolutionTarget = {
		kind: "tenant",
		tenantId: args.descopeTenantId,
	};
	if (scope === "user") return userTargets;
	if (scope === "hybrid") {
		const effectivePreference =
			args.preference ??
			(args.actingUserOwnsOrganization === true
				? "user-first"
				: "tenant-first");
		return effectivePreference === "tenant-first"
			? [tenantTarget, ...userTargets]
			: [...userTargets, tenantTarget];
	}
	return [tenantTarget];
}

/** Suffixes that distinguish a credential-vault outbound app id from its base
 * provider name (e.g. `promptwatch-api-key` → base `promptwatch`). */
export const PROVIDER_CREDENTIAL_SUFFIX_RE =
	/-(?:db-api-key|api-key|api-token|pat-key|key|token)$/;

/** Connection labels are operator-config slugs — reject anything else so a
 * forwarded header can't be abused to probe arbitrary outbound app ids. */
export const CONNECTION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Candidate label-scoped provider (Descope outbound app) ids for a
 * `providerId` + connection label pair, in preference order.
 *
 * Labeled credentials are stored as project-specific outbound apps (see
 * `uploadTenantApiKeyToken` doc in `@tedix/auth/connections`): e.g. the
 * `promptwatch` provider keeps its default key under `promptwatch-api-key`
 * and per-project keys under `promptwatch-{project}`, such as
 * `promptwatch-tedix`. Given (providerId="promptwatch-api-key", label="tedix")
 * this returns ["promptwatch-tedix", "promptwatch-api-key-tedix"].
 *
 * Returns [] when there is no label, the label is malformed, or the
 * providerId already targets the labeled app (ends with `-{label}`).
 */
export function buildLabeledProviderCandidates(
	providerId: string,
	label?: string,
): string[] {
	const normalized = label?.trim();
	if (!normalized || !CONNECTION_LABEL_RE.test(normalized)) return [];
	if (providerId === normalized || providerId.endsWith(`-${normalized}`)) {
		return [];
	}
	const candidates: string[] = [];
	const base = providerId.replace(PROVIDER_CREDENTIAL_SUFFIX_RE, "");
	if (base && base !== providerId) candidates.push(`${base}-${normalized}`);
	candidates.push(`${providerId}-${normalized}`);
	return candidates;
}

/**
 * Resolve a token preferring the label-scoped credential when a connection
 * label is provided. Falls back to the default (unlabeled) provider id —
 * with a warn — when no labeled credential exists, so providers without
 * per-label tokens keep working unchanged.
 */
export async function resolveTokenPreferringLabel<T>(args: {
	providerId: string;
	label?: string;
	fetchTokenForProvider: (providerId: string) => Promise<T | null>;
}): Promise<T | null> {
	const labeledCandidates = buildLabeledProviderCandidates(
		args.providerId,
		args.label,
	);
	for (const candidate of labeledCandidates) {
		const token = await args.fetchTokenForProvider(candidate);
		if (token) return token;
	}
	if (labeledCandidates.length > 0) {
		console.warn(
			`[Connections] No labeled credential for provider=${args.providerId} label=${args.label} (tried: ${labeledCandidates.join(", ")}); falling back to default credential resolution`,
		);
	}
	return args.fetchTokenForProvider(args.providerId);
}

export async function fetchNamedConnection(
	context: BaseContext,
	owner:
		| { userId: string; consent?: "verified-owner-consent" }
		| { organizationId: string; tenantId: string },
	providerId: string,
	instanceId: string,
	scopes?: string[],
	delegatedToolUse?: { appId: string; arguments: JsonValue } | "inventory",
	/** The person a live tool call reads for; checks their own provider access. */
	reader?: { userId: string | null },
) {
	const instance = await getConnectionInstance(
		context.db,
		owner,
		instanceId,
		providerId,
	);
	if (!instance) return null;
	if (context.tediId && "userId" in owner) {
		if (!context.organizationId)
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"personal_connection_org_required",
				"Personal connection consumers require an organization",
			);
		await enforceConnectionConsumerGrants(
			context,
			{
				organizationId: context.organizationId,
				providerId,
				connectionInstanceId: instanceId,
				personalUserId: owner.userId,
			},
			owner.consent,
		);
	}
	// Inventory consumes credential metadata internally; RPC inputs cannot select this mode.
	if (instance.allowedResources != null && delegatedToolUse !== "inventory") {
		const providerResourceId = await assertConnectionResourceArguments(
			context,
			instance,
			delegatedToolUse,
		);
		if (reader && "organizationId" in owner)
			await assertOwnAccessForToolCall(context, reader.userId, {
				organizationId: owner.organizationId,
				providerId,
				providerResourceId,
				connectionInstanceId: instance.id,
			});
	}
	const selection = {
		appId: providerId,
		externalIdentifier: `tedix_${instance.id}`,
		scopes,
	};
	const token =
		"userId" in owner
			? await fetchPersonalConnectionToken(context.env, {
					...selection,
					userId: owner.userId,
					activatedTokenIds: instance.tokenIds,
				})
			: await fetchNamedTenantConnectionToken(context.env, {
					...selection,
					tenantId: owner.tenantId,
				});
	if (!token)
		return "userId" in owner
			? fetchAdoptedDefaultConnection(context, owner.userId, instance, scopes)
			: null;
	if (!token.id) return null;
	// Vault presence is not activation: only ticket redemption may pin a new
	// personal grant, including a reconnect with the same provider subject.
	if ("userId" in owner && !instance.tokenIds.includes(token.id)) return null;
	if (instance.tokenSub && token.tokenSub !== instance.tokenSub)
		throw createError(
			ErrorCodes.CONFLICT,
			"This account slot was reconnected as a different external identity. Reconnect the original account or add a new slot.",
		);
	if (
		!instance.tokenIds.includes(token.id) ||
		(!instance.tokenSub && token.tokenSub)
	) {
		const recorded = await recordConnectionGrant(context.db, {
			owner,
			providerId,
			id: instance.id,
			tokenId: token.id,
			tokenSub: token.tokenSub,
		});
		if (!recorded.length)
			throw createError(
				ErrorCodes.CONFLICT,
				"Account identity changed during verification",
			);
	}
	return token;
}

/**
 * A slot adopted from the owner's unlabeled default login carries no vault
 * selector. It serves only the exact default grant pinned at adoption: same
 * Descope token id and provider subject. A reconnect mints a new grant and
 * fails closed until the owner adopts it again; nothing is recorded here.
 */
async function fetchAdoptedDefaultConnection(
	context: BaseContext,
	userId: string,
	instance: { providerId: string; tokenIds: string[]; tokenSub: string | null },
	scopes?: string[],
) {
	if (!instance.tokenSub || !instance.tokenIds.length) return null;
	const token = await fetchConnectionToken(
		getDescopeManagement(context.env, true),
		instance.providerId,
		userId,
	);
	if (
		!token?.id ||
		!instance.tokenIds.includes(token.id) ||
		token.tokenSub !== instance.tokenSub ||
		missingConnectionScopes(scopes ?? [], token.scopes ?? []).length > 0
	)
		return null;
	return token;
}

/** Pin the owner's current default login into a new slot without a second OAuth round trip. */
export async function adoptDefaultPersonalConnection(
	context: BaseContext,
	input: { userId: string; providerId: string },
) {
	const token = await fetchConnectionToken(
		getDescopeManagement(context.env, true),
		input.providerId,
		input.userId,
	);
	if (!token?.id || !token.tokenSub)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"No verified default account is connected for this provider",
		);
	return { tokenId: token.id, tokenSub: token.tokenSub };
}

/** Plain answer for a missing connection, with a link that starts connecting it. */
export async function connectToUseMessage(
	context: BaseContext,
	input: {
		organizationId: string;
		providerId: string;
		appName?: string;
		personal: boolean;
	},
): Promise<string> {
	const app = input.appName || input.providerId;
	const org = await getOrganizationById(context.db, input.organizationId).catch(
		() => undefined,
	);
	if (!org?.slug)
		return `Connect ${app} to use this, in ${input.personal ? "My accounts (/account/connections)" : "Admin > Connections (/admin/connections)"}.`;
	return `Connect ${app} to use this: ${tenantConnectionHandoffUrl({
		environment: context.env.ENVIRONMENT,
		organizationSlug: org.slug,
		providerId: input.providerId,
		personal: input.personal,
	})}`;
}
