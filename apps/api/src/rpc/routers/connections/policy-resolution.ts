import { implement } from "@orpc/server";
import { connectionsContract } from "@tedix/api-contract/contracts/connections";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import { outboundAppExists } from "@tedix/auth/connection-providers";
import {
	IssuerPinDriftError,
	assertPinnedIssuerMatches,
} from "@tedix/auth/oauth-iss";
import {
	getConnectionProviderByDescopeAppId,
	getConnectionProviderIssuerPin,
} from "@tedix/db/queries/connection-providers";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { assertOrganizationConnectionResourceArguments } from "../../../services/connection-resource-policy";
import { defaultTenantCredentialReference } from "../../../services/default-connection-reference";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createErrorWithData,
	createUnavailableError,
} from "../../orpc";
import { withAuth, withTediAuth } from "../../orpc-forwarded-identity";
import {
	buildCredentialResolutionTargets,
	connectToUseMessage,
	type CredentialPreference,
	type CredentialScope,
} from "./connection-candidates";
import {
	type ConsentReviewConsumer,
	enforceConnectionConsumerGrants,
} from "./consumer-grant-resolution";
import { lookupDefaultCredential } from "./default-credential-resolution";
import {
	assertNamedOrganizationAccount,
	resolveNamedCredential,
} from "./named-credential-resolution";
import {
	noteExpiredPersonalAccount,
	noteExpiredSharedAccount,
	noteMissingPersonalAccount,
} from "./personal-account-problems";

export const connectionsOs =
	implement(connectionsContract).$context<BaseContext>();

export const authedOs = connectionsOs.use(withAuth);

export const mcpOrAuthOs = connectionsOs.use(withAuth);

export const tediOs = connectionsOs.use(withTediAuth);

export type CredentialChainArgs = {
	organizationId: string;
	descopeTenantId: string;
	providerId: string;
	scopes?: string[];
	scope?: CredentialScope;
	preference?: CredentialPreference;
	callerUserId?: string;
	ownerUserId?: string | null;
	/** Connection label — prefers the label-scoped credential when set. */
	label?: string;
	connectionInstanceId?: string;
	requireExactAccount?: true;
	includeAccountRevision?: true;
	delegatedToolUse?: { appId: string; arguments: JsonValue };
	/** Consent review only: never return the resolved credential to the caller. */
	consentReview?: ConsentReviewConsumer;
};

export type AuthorizeTenantProvider = (providerId: string) => Promise<void>;

export type ResolvedCredential = {
	accessToken: string;
	expiresAt?: number;
	scopes?: string[];
	selectedCredential: SelectedConnectionCredential;
};

/** Resolve a named account when pinned, otherwise try the label and default credentials. */
export async function resolveCredentialChain(
	context: BaseContext,
	args: CredentialChainArgs,
): Promise<ResolvedCredential> {
	if (args.requireExactAccount && !args.connectionInstanceId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An exact connection account is required",
		);
	if (args.scope !== "user")
		await assertOrganizationConnectionResourceArguments(
			context,
			args.organizationId,
			args.providerId,
			args.delegatedToolUse,
		);
	const authorizedProviders = new Set<string>();
	const authorizeTenantProvider: AuthorizeTenantProvider = async (
		providerId,
	) => {
		if (authorizedProviders.has(providerId)) return;
		await enforceConnectionConsumerGrants(context, { ...args, providerId });
		authorizedProviders.add(providerId);
	};
	if ((args.scope ?? "tenant") === "tenant")
		await authorizeTenantProvider(args.providerId);
	if (args.connectionInstanceId && args.scope !== "user")
		await assertNamedOrganizationAccount(
			context,
			args,
			args.connectionInstanceId,
		);
	const registeredProvider = await resolveAvailableProvider(context, args);
	let actingUserOwnsOrganization = false;
	const actingUserId = args.callerUserId ?? args.ownerUserId ?? undefined;
	if (actingUserId && (args.scope === "user" || args.scope === "hybrid")) {
		try {
			const membership = await getMemberByUserId(
				context.db,
				args.organizationId,
				actingUserId,
			);
			actingUserOwnsOrganization =
				membership?.status === "active" && membership.role === "owner";
		} catch (error) {
			console.error(
				`[Connections] Credential ownership lookup failed for org=${args.organizationId}; applying tenant-safe precedence`,
				{ exception: safeExceptionTopology(error) },
			);
		}
	}
	const targets = buildCredentialResolutionTargets({
		...args,
		actingUserOwnsOrganization,
	});
	if (args.connectionInstanceId) {
		const named = await resolveNamedCredential(
			context,
			args,
			args.connectionInstanceId,
			targets,
			authorizeTenantProvider,
		);
		if (named) return named;
		return resolveCredentialChain(context, {
			...args,
			connectionInstanceId: undefined,
		});
	}
	const { selected, lookupFailure } = await lookupDefaultCredential(
		context,
		args,
		targets,
		authorizeTenantProvider,
	);
	if (!selected) {
		if (lookupFailure)
			throw createUnavailableError(
				"credential_lookup_unavailable",
				lookupFailure.message,
				[
					lookupFailure.lookupKind,
					lookupFailure.status,
					lookupFailure.upstreamCode,
				]
					.filter(Boolean)
					.join(":"),
			);
		const [target] = targets;
		if (args.scope === "user" && target?.kind === "user")
			await noteMissingPersonalAccount(context, {
				userId: target.userId,
				providerId: args.providerId,
				scoped: Boolean(args.scopes?.length),
			});
		// A caller cannot connect an account for the tedi's owner, so name the
		// personal account only when it is the caller's own.
		const accountOwnerId = args.callerUserId ?? args.ownerUserId;
		throw createErrorWithData(
			ErrorCodes.NOT_FOUND,
			await connectToUseMessage(context, {
				organizationId: args.organizationId,
				providerId: args.providerId,
				appName: registeredProvider?.name,
				personal: args.scope === "user",
			}),
			{
				accountScopes: targets
					.filter(
						(item) => item.kind === "tenant" || item.userId === accountOwnerId,
					)
					.map((item) => item.kind),
			},
		);
	}
	const { token, selectedCredential } = selected;
	if (token.reconnectNeeded || !token.accessToken) {
		if (selectedCredential.scope === "user")
			await noteExpiredPersonalAccount(context, {
				userId: selectedCredential.userId,
				providerId: selectedCredential.providerId,
				tokenId: token.id,
			});
		else await noteExpiredSharedAccount(context, selectedCredential);
		throw createErrorWithData(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			`Reconnect ${args.providerId} in ${selectedCredential.scope === "user" ? "My accounts (/account/connections)" : "Admin > Connections (/admin/connections)"}`,
			{
				reason: "reconnect_needed",
				accountScopes: [selectedCredential.scope],
			},
		);
	}
	const expiresAt =
		typeof token.expiresAt === "number" && token.expiresAt > 0
			? token.expiresAt
			: typeof token.expiresAt === "string" && Number(token.expiresAt) > 0
				? Number(token.expiresAt)
				: undefined;
	return {
		accessToken: token.accessToken,
		expiresAt,
		scopes: token.scopes ?? undefined,
		selectedCredential:
			args.includeAccountRevision &&
			selectedCredential.scope === "tenant" &&
			selectedCredential.providerId === args.providerId &&
			registeredProvider
				? ((await defaultTenantCredentialReference({
						masterKey: context.env.SECRETS_MASTER_KEY,
						organizationId: args.organizationId,
						tenantId: args.descopeTenantId,
						providerId: args.providerId,
						providerType: registeredProvider.type,
						token: { ...token, expiresAt },
					})) ?? selectedCredential)
				: selectedCredential,
	};
}

/** Unregistered providers are usable only while their Descope outbound app exists. */
async function resolveAvailableProvider(
	context: BaseContext,
	args: CredentialChainArgs,
) {
	const registeredProvider = await getConnectionProviderByDescopeAppId(
		context.db,
		args.providerId,
	);
	if (!registeredProvider) {
		const stillLiveInDescope = await outboundAppExists(
			args.providerId,
			context.env,
		);
		if (!stillLiveInDescope) {
			console.warn(
				`[Connections] Refusing credentials for retired provider=${args.providerId} org=${args.organizationId} (no D1 registry row and no Descope outbound app)`,
			);
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Connection provider ${args.providerId} has been retired. Its credentials are no longer served.`,
			);
		}
	}
	return registeredProvider;
}

/**
 * ADR tedi-client-oauth-cimd phase 1a drift gate: compare the freshly
 * discovered authorization-server issuer against the issuer pinned on the
 * `connection_providers` row at first discovery. Drift → typed CONFLICT
 * refusal (fail closed, no re-provisioning). No row / NULL pin (not yet
 * pinned) → pass-through; the caller pins after a successful provision.
 */
export async function enforceConnectionProviderIssuerPin(input: {
	db: BaseContext["db"];
	providerId: string;
	discoveredIssuer: string;
}): Promise<void> {
	const pin = await getConnectionProviderIssuerPin(input.db, input.providerId);
	try {
		assertPinnedIssuerMatches({
			providerId: input.providerId,
			pinnedIssuer: pin?.pinnedIssuer ?? null,
			discoveredIssuer: input.discoveredIssuer,
		});
	} catch (error) {
		if (error instanceof IssuerPinDriftError) {
			console.error(
				`[Connections] issuer drift refused: provider=${error.providerId} pinned=${error.pinnedIssuer} discovered=${error.discoveredIssuer}`,
			);
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		throw error;
	}
}
