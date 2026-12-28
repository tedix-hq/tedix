import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import { assertConnectionResourceArguments } from "../../../services/connection-resource-policy";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	fetchNamedConnection,
	type CredentialResolutionTarget,
} from "./connection-candidates";
import { enforceConnectionConsumerGrants } from "./consumer-grant-resolution";
import {
	noteExpiredSharedAccount,
	saveNamedChecks,
} from "./personal-account-problems";
import type {
	AuthorizeTenantProvider,
	CredentialChainArgs,
	ResolvedCredential,
} from "./policy-resolution";

export async function assertNamedOrganizationAccount(
	context: BaseContext,
	args: CredentialChainArgs,
	connectionInstanceId: string,
) {
	if (args.scope !== "tenant")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose personal or organization scope for a named account",
		);
	const instance = await getConnectionInstance(
		context.db,
		{ organizationId: args.organizationId },
		connectionInstanceId,
		args.providerId,
	);
	if (!instance)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Selected organization account not found",
		);
	if (instance.allowedResources != null)
		await assertConnectionResourceArguments(
			context,
			instance,
			args.delegatedToolUse,
		);
}

/** Returns null only when a personal pin does not apply and default lookup is allowed. */
export async function resolveNamedCredential(
	context: BaseContext,
	args: CredentialChainArgs,
	connectionInstanceId: string,
	targets: CredentialResolutionTarget[],
	authorizeTenantProvider: AuthorizeTenantProvider,
): Promise<ResolvedCredential | null> {
	if (args.scope !== "user" && args.scope !== "tenant")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose personal or organization scope for a named account",
		);
	// A personal account pinned on a shared app is one person's choice. It
	// binds only that person; everyone else resolves their own default account.
	if (args.scope === "user") {
		const [target] = targets;
		const pinOwned =
			target?.kind === "user" &&
			(await getConnectionInstance(
				context.db,
				{ userId: target.userId },
				connectionInstanceId,
				args.providerId,
			));
		if (!pinOwned) {
			if (args.requireExactAccount)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Selected personal account not found",
				);
			return null;
		}
	}
	for (const target of targets) {
		if (args.scope === "user" && target.kind !== "user") continue;
		if (args.scope === "tenant" && target.kind !== "tenant") continue;
		const owner =
			target.kind === "user"
				? { userId: target.userId }
				: {
						organizationId: args.organizationId,
						tenantId: args.descopeTenantId,
					};
		if (target.kind === "tenant")
			await authorizeTenantProvider(args.providerId);
		else
			await enforceConnectionConsumerGrants(context, {
				...args,
				personalUserId: target.userId,
			});
		const previousPin = await getConnectionInstance(
			context.db,
			owner,
			connectionInstanceId,
			args.providerId,
		);
		const selected = await fetchNamedConnection(
			context,
			owner,
			args.providerId,
			connectionInstanceId,
			args.scopes,
			args.delegatedToolUse,
			args.delegatedToolUse && {
				userId:
					args.callerUserId ??
					context.gatewayEndUserId ??
					args.ownerUserId ??
					null,
			},
		);
		if (
			selected &&
			(selected.reconnectNeeded ||
				(selected.expiresAt !== undefined &&
					selected.expiresAt > 0 &&
					selected.expiresAt * 1000 <= Date.now()))
		) {
			// The person sees it on their next page.
			await saveNamedChecks(
				context,
				owner,
				new Map([[connectionInstanceId, "expired"]]),
			);
			if (target.kind === "tenant")
				await noteExpiredSharedAccount(context, {
					organizationId: args.organizationId,
					providerId: args.providerId,
					connectionInstanceId,
				});
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				`Reconnect ${args.providerId} in ${target.kind === "user" ? "My accounts (/account/connections)" : "Admin > Connections (/admin/connections)"}`,
			);
		}
		if (selected) {
			const pinned = await getConnectionInstance(
				context.db,
				owner,
				connectionInstanceId,
				args.providerId,
			);
			// It works again, for example after the provider's outage ended.
			if (pinned?.problem)
				await saveNamedChecks(
					context,
					owner,
					new Map([[connectionInstanceId, "present"]]),
				);
			let accountRevisionDigest: string | undefined;
			const masterKey = context.env.SECRETS_MASTER_KEY;
			if (
				masterKey &&
				selected.id &&
				selected.tokenSub &&
				previousPin?.tokenSub === selected.tokenSub &&
				previousPin.tokenIds.includes(selected.id) &&
				pinned?.tokenSub === selected.tokenSub &&
				pinned.tokenIds.includes(selected.id)
			) {
				const key = await deriveHkdfHmacKey(
					masterKey,
					"tedix:connection-account-revision:v1",
				);
				const bytes = await hmacSha256(
					key,
					JSON.stringify([
						args.organizationId,
						args.providerId,
						target.kind,
						target.kind === "user" ? target.userId : null,
						connectionInstanceId,
						selected.id,
						selected.tokenSub,
					]),
				);
				accountRevisionDigest = Array.from(bytes, (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
			}
			return {
				accessToken: selected.accessToken,
				expiresAt: selected.expiresAt,
				scopes: selected.scopes,
				selectedCredential:
					target.kind === "user"
						? {
								organizationId: args.organizationId,
								providerId: args.providerId,
								scope: "user",
								userId: target.userId,
								connectionInstanceId: connectionInstanceId,
								...(accountRevisionDigest ? { accountRevisionDigest } : {}),
							}
						: {
								organizationId: args.organizationId,
								providerId: args.providerId,
								scope: "tenant",
								connectionInstanceId: connectionInstanceId,
								...(accountRevisionDigest ? { accountRevisionDigest } : {}),
							},
			};
		}
	}
	throw createError(
		ErrorCodes.NOT_FOUND,
		"Selected account is not connected or does not belong to this scope. Choose or connect that exact account.",
	);
}
