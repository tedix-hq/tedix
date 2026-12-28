import {
	deleteConnectionTokens,
	deleteTenantTokens,
} from "@tedix/auth/stored-connection-tokens";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import {
	fetchPersonalConnectionToken,
	fetchNamedTenantConnectionToken,
} from "@tedix/auth/named-connection-tokens";
import {
	getConnectionInstance,
	listConnectionInstances,
	clearConnectionGrants,
} from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	personalConnectionEntry,
	updatePersonalConnections,
} from "@tedix/db/queries/personal-connection-records";
import { clearRefusedAccounts } from "@tedix/db/queries/refused-accounts";
import { updateSharedConnections } from "@tedix/db/queries/shared-connection-records";
import { disableProviderEventSubscriptionsByConnection } from "@tedix/db/queries/provider-events";
import { getDescopeManagement } from "../../../lib/descope-management";
import { requireOrgId } from "../../org-scope";
import { userHoldsPermission } from "../../orpc-authorization";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createUnavailableError,
} from "../../orpc";
import { connectionOwner } from "./connection-instances";
import { requireUserId } from "./connection-tenant-resolution";
import { readConnectionProviders } from "./provider-read";

export async function disconnectProviderHandler({
	input,
	context,
}: {
	input: {
		appId: string;
		tokenScope: "tenant" | "user";
		connectionInstanceId?: string;
	};
	context: BaseContext;
}) {
	const orgId = requireOrgId(context);
	const userId = requireUserId(context);
	const requiredPermission =
		input.tokenScope === "user" ? "apps:read" : "integrations:manage";
	if (!userHoldsPermission(context, requiredPermission)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Insufficient permissions. Required: ${requiredPermission}`,
		);
	}
	const client = getDescopeManagement(context.env, true);
	const owner = connectionOwner(context, input.tokenScope);
	const org =
		input.tokenScope === "tenant" || !input.connectionInstanceId
			? await getOrganizationById(context.db, orgId)
			: null;
	if (
		input.connectionInstanceId &&
		input.tokenScope === "tenant" &&
		!org?.descopeTenantId
	)
		throw createUnavailableError(
			"disconnect_tenant_id_missing",
			"Organization account verification is unavailable",
		);

	const fetchSelected = (id: string) =>
		input.tokenScope === "user"
			? fetchPersonalConnectionToken(context.env, {
					appId: input.appId,
					userId,
					externalIdentifier: `tedix_${id}`,
				})
			: org?.descopeTenantId
				? fetchNamedTenantConnectionToken(context.env, {
						appId: input.appId,
						tenantId: org.descopeTenantId,
						externalIdentifier: `tedix_${id}`,
					})
				: Promise.resolve(null);

	const personalApiKey =
		input.tokenScope === "user" &&
		!input.connectionInstanceId &&
		(await readConnectionProviders(context)).data.some(
			(provider) =>
				provider.appId === input.appId && provider.connectionType === "api_key",
		);
	if (personalApiKey) {
		if (!org?.descopeTenantId)
			throw createUnavailableError(
				"disconnect_tenant_id_missing",
				"Personal API key verification is unavailable in this organization",
			);
		const token = await fetchConnectionToken(
			client,
			input.appId,
			userId,
			org.descopeTenantId,
		);
		if (token) {
			if (!token.id)
				throw createUnavailableError(
					"disconnect_default_token_id_missing",
					"Personal API key disconnect could not be verified",
				);
			const response =
				await client.management.outboundApplication.deleteTokenById(token.id);
			if (!response.ok && response.code !== 404)
				throw createUnavailableError(
					"disconnect_default_token_delete_failed",
					"Personal API key disconnect failed",
				);
		}
	} else if (input.connectionInstanceId) {
		const instance = await getConnectionInstance(
			context.db,
			owner,
			input.connectionInstanceId,
			input.appId,
		);
		if (!instance) throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		await disableProviderEventSubscriptionsByConnection(
			context.db,
			owner,
			instance.id,
		);
		// A wrong-account reconnect cannot be used, but its owner must
		// still be able to disconnect that exact slot and recover.
		const current = await fetchSelected(instance.id);
		for (const id of new Set([
			...instance.tokenIds,
			...(current?.id ? [current.id] : []),
		])) {
			const response =
				await client.management.outboundApplication.deleteTokenById(id);
			if (!response.ok && response.code !== 404)
				throw createUnavailableError(
					"disconnect_known_token_delete_failed",
					"Account disconnect failed; retry to finish",
				);
		}
		// Different historical scope sets can have independent grants.
		// Drain the native selector, never a provider-wide user query.
		const seen = new Set(instance.tokenIds);
		if (current?.id) seen.add(current.id);
		for (;;) {
			const remaining = await fetchSelected(instance.id);
			if (!remaining) break;
			if (!remaining.id || seen.has(remaining.id) || seen.size >= 100)
				throw createUnavailableError(
					"disconnect_drain_not_converged",
					"Account disconnect could not be fully verified; retry to finish",
				);
			seen.add(remaining.id);
			const response =
				await client.management.outboundApplication.deleteTokenById(
					remaining.id,
				);
			if (!response.ok && response.code !== 404)
				throw createUnavailableError(
					"disconnect_drained_token_delete_failed",
					"Account disconnect failed; retry to finish",
				);
		}
		await clearConnectionGrants(context.db, owner, instance.id);
		await clearRefusedAccounts(context.db, owner, [instance.id]);
	} else if (
		(await listConnectionInstances(context.db, owner)).some(
			(instance) => instance.providerId === input.appId,
		)
	) {
		// A provider-wide delete would also revoke every named account.
		const token =
			input.tokenScope === "user"
				? await fetchConnectionToken(client, input.appId, userId)
				: org?.descopeTenantId
					? await fetchTenantConnectionToken(
							client,
							input.appId,
							org.descopeTenantId,
						)
					: null;
		if (token?.id) {
			const response =
				await client.management.outboundApplication.deleteTokenById(token.id);
			if (!response.ok && response.code !== 404)
				throw createUnavailableError(
					"disconnect_default_token_delete_failed",
					"Account disconnect failed",
				);
		}
	} else if (input.tokenScope === "user")
		await deleteConnectionTokens(client, input.appId, userId);
	else if (org?.descopeTenantId)
		await deleteTenantTokens(client, input.appId, org.descopeTenantId);
	if (!input.connectionInstanceId) {
		if (input.tokenScope === "tenant") {
			await updateSharedConnections(context.db, orgId, {
				disconnected: [input.appId],
			});
			await clearRefusedAccounts(context.db, { organizationId: orgId }, [
				input.appId,
			]);
		} else
			await updatePersonalConnections(context.db, userId, {
				disconnected: [
					personalConnectionEntry(
						input.appId,
						personalApiKey ? orgId : undefined,
					),
				],
			});
	}

	console.log(
		`[Connections] Disconnected provider: appId=${input.appId} userId=${userId} scope=${input.tokenScope}`,
	);
	return {
		success: true as const,
		message: `Provider disconnected (${input.tokenScope} tokens deleted)`,
	};
}
