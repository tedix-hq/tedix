import { ORPCError } from "@orpc/server";
import { UpstreamProviderEventDataSchema } from "@tedix/api-contract/schemas/mcp-events";
import {
	getLatestUpstreamProviderEventPosition,
	listMcpProviderEventSubscriptions,
	listUpstreamProviderEventDeliveries,
} from "@tedix/db/queries/provider-events";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { enforceConnectionConsumerGrants } from "./connections/consumer-grant-resolution";
import { authenticatedOs } from "./mcp-event-authorization";
import { EMPTY_POSITION, readPage } from "./mcp-event-cursor";

/**
 * Upstream provider events re-exposed to the gateway: `mcp:apps.read` gates the
 * feed, and the user plane is handler-owned because visibility is the verified
 * organization plus each connection's consumer grants.
 */
const upstreamReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each upstream event type is scoped to the verified organization and filtered by the connection's consumer grants",
		},
		"mcp:apps.read",
	),
);

/**
 * The org's live `mcp_events` subscriptions this caller may consume. The same
 * grant evaluation that gates connection execution runs here on every list and
 * every poll, so a revoked grant stops delivery at once.
 */
async function grantedUpstreamSubscriptions(
	context: BaseContext,
	organizationId: string,
	filters?: { eventName?: string; subscriptionId?: string },
) {
	const rows = await listMcpProviderEventSubscriptions(
		context.db,
		organizationId,
		filters,
	);
	const granted: typeof rows = [];
	for (const row of rows) {
		// A personal subscription with no recorded owner cannot be grant-checked.
		if (row.connectionScope === "user" && !row.personalOwnerUserId) continue;
		try {
			await enforceConnectionConsumerGrants(context, {
				organizationId,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId ?? undefined,
				personalUserId:
					row.connectionScope === "user"
						? (row.personalOwnerUserId ?? undefined)
						: undefined,
			});
			granted.push(row);
		} catch (error) {
			if (error instanceof ORPCError && error.code === "FORBIDDEN") continue;
			throw error;
		}
	}
	return granted;
}

export const listUpstreamProviderEventsProcedure =
	upstreamReadOs.listUpstreamProviderEvents.handler(async ({ context }) => {
		const orgId = requireOrgId(context, "Upstream provider events");
		const subs = await grantedUpstreamSubscriptions(context, orgId);
		const byName = new Map<
			string,
			{ name: string; appId: string | null; subscriptionId: string }
		>();
		for (const row of subs) {
			if (byName.has(row.resourceKey)) continue;
			byName.set(row.resourceKey, {
				name: row.resourceKey,
				appId: row.mcpAppId,
				subscriptionId: row.id,
			});
		}
		return { events: [...byName.values()] };
	});

export const pollUpstreamProviderEventsProcedure =
	upstreamReadOs.pollUpstreamProviderEvents.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context, "Upstream provider events");
			const { eventName, subscriptionId } = input;
			const subs = await grantedUpstreamSubscriptions(context, orgId, {
				eventName,
				subscriptionId,
			});
			// Treat inaccessible subscriptions as missing so IDs cannot reveal them.
			if (subscriptionId !== undefined && subs.length === 0)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Upstream provider event subscription not found",
				);
			const subscriptionIds = subs.map((row) => row.id);
			if (input.after == null)
				return {
					events: [],
					after:
						(await getLatestUpstreamProviderEventPosition(
							context.db,
							orgId,
							subscriptionIds,
						)) ?? EMPTY_POSITION,
					hasMore: false,
				};
			const after = input.after;
			const { page, last, hasMore } = await readPage(input.limit, (limit) =>
				listUpstreamProviderEventDeliveries(context.db, {
					organizationId: orgId,
					subscriptionIds,
					after,
					limit,
				}),
			);
			const subscriptionById = new Map(subs.map((row) => [row.id, row]));
			return {
				events: page.map((row) => {
					const parsed = UpstreamProviderEventDataSchema.safeParse(row.payload);
					const sub = subscriptionById.get(row.subscriptionId);
					return {
						eventId: `evt_upstream_${row.id}`,
						timestamp: row.createdAt,
						data: parsed.success
							? parsed.data
							: {
									trust: "untrusted" as const,
									source: "mcp_events",
									appId: sub?.mcpAppId ?? null,
									eventName: sub?.resourceKey ?? "",
									eventId: row.id,
									timestamp: null,
									notice:
										"This upstream event payload could not be read and is untrusted data.",
									content: "",
									truncated: false,
								},
					};
				}),
				after: last ? { at: last.createdAt, id: last.id } : input.after,
				hasMore,
			};
		},
	);
