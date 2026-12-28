import { ORPCError } from "@orpc/server";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import {
	fetchConnectionTokenByScopes,
	fetchTenantConnectionTokenByScopes,
	isPersonalConnectionAbsent,
} from "@tedix/auth/connection-token-scopes";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { getDescopeManagement } from "../../../lib/descope-management";
import { type BaseContext, ErrorCodes } from "../../orpc";
import type { CredentialResolutionTarget } from "./connection-candidates";
import {
	CONNECTION_CONSUMER_NOT_GRANTED,
	enforceConnectionConsumerGrants,
} from "./consumer-grant-resolution";
import type {
	AuthorizeTenantProvider,
	CredentialChainArgs,
} from "./policy-resolution";

export async function lookupDefaultCredential(
	context: BaseContext,
	args: CredentialChainArgs,
	targets: CredentialResolutionTarget[],
	authorizeTenantProvider: AuthorizeTenantProvider,
) {
	let lookupFailure: ConnectionTokenLookupError | undefined;
	const canFallBackToTenant =
		args.scope === "hybrid" && targets.at(-1)?.kind === "tenant";
	const { providerId } = args;
	for (const target of targets) {
		let token: Awaited<ReturnType<typeof fetchConnectionToken>> | null = null;
		if (target.kind === "tenant") await authorizeTenantProvider(providerId);
		if (target.kind === "user") {
			try {
				await enforceConnectionConsumerGrants(context, {
					...args,
					personalUserId: target.userId,
				});
			} catch (error) {
				if (
					!canFallBackToTenant ||
					!(error instanceof ORPCError) ||
					error.code !== ErrorCodes.FORBIDDEN ||
					(error.data as { reason?: string } | undefined)?.reason !==
						CONNECTION_CONSUMER_NOT_GRANTED
				)
					throw error;
				const client = getDescopeManagement(context.env, true);
				// An account that does not exist cannot grant access. Only a
				// definite miss permits separately authorizing the tenant target.
				if (
					(await isPersonalConnectionAbsent(
						client,
						providerId,
						target.userId,
						args.descopeTenantId,
					)) &&
					(await isPersonalConnectionAbsent(client, providerId, target.userId))
				)
					continue;
				throw error;
			}
		}
		try {
			const client = getDescopeManagement(context.env, true);
			if (target.kind === "user") {
				const fetchPersonal = (tenantId?: string) =>
					args.scopes?.length
						? fetchConnectionTokenByScopes(
								client,
								providerId,
								target.userId,
								args.scopes,
								tenantId,
							)
						: fetchConnectionToken(client, providerId, target.userId, tenantId);
				// Prefer this organization's personal key. Plain personal
				// OAuth grants remain usable after a tenant-specific miss.
				token =
					(await fetchPersonal(args.descopeTenantId)) ??
					(await fetchPersonal());
			} else {
				token = args.scopes?.length
					? await fetchTenantConnectionTokenByScopes(
							client,
							providerId,
							target.tenantId,
							args.scopes,
						)
					: await fetchTenantConnectionToken(
							client,
							providerId,
							target.tenantId,
						);
			}
		} catch (error) {
			const failure =
				error instanceof ConnectionTokenLookupError
					? error
					: new ConnectionTokenLookupError();
			// Token Vault answers 401 E151103 when no token is stored for this
			// app, for a tenant as for a user: ask to connect, not an outage.
			if (!(failure.status === 401 && failure.upstreamCode === "E151103"))
				lookupFailure = failure;
		}
		if (token) {
			const selectedCredential: SelectedConnectionCredential =
				target.kind === "user"
					? {
							organizationId: args.organizationId,
							providerId,
							scope: "user",
							userId: target.userId,
						}
					: {
							organizationId: args.organizationId,
							providerId,
							scope: "tenant",
						};
			return { selected: { token, selectedCredential }, lookupFailure };
		}
	}
	return { selected: null, lookupFailure };
}
