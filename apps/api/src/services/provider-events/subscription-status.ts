import { ProviderEventStatusSchema } from "@tedix/api-contract/schemas/provider-events";
import { getProviderEventSubscription } from "@tedix/db/queries/provider-events";
import { createError, ErrorCodes, type BaseContext } from "../../rpc/orpc";
import { eventArgumentsReadback, type Subscription } from "./types";

export function statusProjection(row: Subscription) {
	const { eventArguments: _stored, ...rest } = row;
	return ProviderEventStatusSchema.parse({
		...rest,
		...eventArgumentsReadback(row),
		...(row.adapter === "github_webhook" &&
		row.eventArguments?.pullRequestOpenedOnly === true
			? { pullRequestOpenedOnly: true }
			: {}),
	});
}

export async function loadSubscription(
	context: BaseContext,
	organizationId: string,
	id: string,
) {
	const row = await getProviderEventSubscription(
		context.db,
		organizationId,
		id,
	);
	if (!row)
		throw createError(ErrorCodes.NOT_FOUND, "Provider subscription not found");
	if (row.connectionScope === "user") {
		const owner =
			context.authType === "user" &&
			!context.tediId &&
			context.user?.sub === row.personalOwnerUserId;
		const internal =
			context.authType === "service-binding" &&
			!context.user &&
			!context.tediId &&
			!context.externalAgentPrincipalId &&
			!context.gatewayEndUserId &&
			!context.headers.get("X-Tedix-Mcp-Tool-Id");
		if (!owner && !internal) {
			if (
				!row.delegationId ||
				!row.workspaceId ||
				!row.workspaceResourceId ||
				!row.executionToolId ||
				!row.connectionInstanceId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider subscription not found",
				);
			const { authorizePersonalResourceDelegation } =
				await import("../personal-resource-delegation-authority");
			const grant = await authorizePersonalResourceDelegation(context, {
				delegationId: row.delegationId,
				tediId: row.tediId,
				skillId: row.skillId,
				skillRevision: row.skillRevision,
				workspaceId: row.workspaceId,
				resourceId: row.workspaceResourceId,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				providerResourceId: row.resourceKey,
				operation: "subscribe",
				toolId: row.executionToolId,
				requiredScopes: [],
			});
			if (grant.ownerUserId !== row.personalOwnerUserId)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider subscription not found",
				);
		}
	}
	return row;
}
