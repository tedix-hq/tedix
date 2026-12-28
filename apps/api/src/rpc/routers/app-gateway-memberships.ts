import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import type { DbClient } from "@tedix/db/client";
import {
	aggregateAppEntryMatches,
	aggregateAppLink,
} from "@tedix/db/queries/aggregate-app-links";
import { setAppGatewayMembership } from "@tedix/db/queries/app-gateway-membership";
import { getCmsSiteByAuthoringApp } from "@tedix/db/queries/cms-sites/records";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	getPlatformCmsApp,
	isCmsAuthoringProxy,
	linkCmsAuthoringGateway,
} from "./sites-shared";
import { purgeMcpAggregateCache } from "../../lib/mcp-cache-invalidation";
import { purgeMcpDiscoveryCache } from "./app-discovery-cache";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

/** Resolve the same tenant gateway used by the organization directory. */
async function gatewayMembershipContext(
	db: DbClient,
	orgId: string,
	appId: string,
) {
	const [records, gateways] = await Promise.all([
		getAppsByOrganization(db, orgId),
		getOrganizationAggregatorGateways(db, [orgId]),
	]);
	const app = records.find((record) => record.id === appId);
	if (!app)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"App not found in this organization",
		);
	const gateway = records.find(
		(record) => record.slug === gateways.get(orgId)?.slug,
	);
	// Reject a tenant graph that already reaches the gateway. Catalog base apps
	// live outside this tenant; their installation is an existing trust boundary.
	const visited = new Set<string>();
	const reachesGateway = (candidate: (typeof records)[number]): boolean => {
		if (candidate.id === gateway?.id) return true;
		if (visited.has(candidate.id)) return false;
		visited.add(candidate.id);
		const members = candidate.metadata?.mcpConfig?.aggregateApps;
		return (
			Array.isArray(members) &&
			members.some((entry) => {
				const target = records.find((record) =>
					aggregateAppEntryMatches(entry, aggregateAppLink(record)),
				);
				return target !== undefined && reachesGateway(target);
			})
		);
	};
	const createsCycle = gateway && reachesGateway(app);
	const cmsSiteSlug = isCmsAuthoringProxy(
		app,
		orgId,
		await getPlatformCmsApp(db),
	)
		? ((
				await getCmsSiteByAuthoringApp(db, {
					authoringAppId: app.id,
					organizationId: orgId,
				})
			)?.slug ?? null)
		: null;
	const unavailableReason = !gateway
		? "This organization has no Chat gateway yet. Ask your organization admin to set one up."
		: app.id === gateway.id
			? "This app is the gateway itself. To make another app available in Chat, open that app’s settings."
			: createsCycle
				? "This app already reaches the Chat gateway through its app links. Remove the link back to the gateway before turning this on."
				: app.visibility === "disabled"
					? "This app is disabled. In App details, change Visibility to Private or Public and save before turning this on."
					: null;
	const members = gateway?.metadata?.mcpConfig?.aggregateApps;
	const enabled =
		Array.isArray(members) &&
		members.some((entry) =>
			aggregateAppEntryMatches(entry, { appId: app.id, slug: app.slug }),
		);
	return { app, gateway, enabled, unavailableReason, cmsSiteSlug };
}

export const getGatewayMembership = authedAppsOs.getGatewayMembership
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const state = await gatewayMembershipContext(
			context.db,
			requireOrgId(context),
			input.appId,
		);
		return {
			gateway: state.gateway
				? {
						id: state.gateway.id,
						name: state.gateway.name,
						slug: state.gateway.slug,
					}
				: null,
			enabled: state.enabled,
			unavailableReason: state.unavailableReason,
		};
	});

export const listGatewayMemberships = authedAppsOs.listGatewayMemberships
	.use(AUTHZ.appsRead)
	.handler(async ({ context }: { context: BaseContext }) => {
		const orgId = requireOrgId(context);
		const [records, gateways] = await Promise.all([
			getAppsByOrganization(context.db, orgId),
			getOrganizationAggregatorGateways(context.db, [orgId]),
		]);
		const gateway = records.find(
			(record) => record.slug === gateways.get(orgId)?.slug,
		);
		const gatewayMembers = gateway?.metadata?.mcpConfig?.aggregateApps;
		const members: unknown[] = Array.isArray(gatewayMembers)
			? gatewayMembers
			: [];
		return {
			gateway: gateway
				? { id: gateway.id, name: gateway.name, slug: gateway.slug }
				: null,
			memberships: records.map((record) => ({
				appId: record.id,
				enabled: members.some((entry) =>
					aggregateAppEntryMatches(entry, {
						appId: record.id,
						slug: record.slug,
					}),
				),
			})),
		};
	});

export const setGatewayMembership = authedAppsOs.setGatewayMembership
	.use(AUTHZ.appsWrite)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; enabled: boolean };
			context: BaseContext;
		}) => {
			const orgId = requireOrgId(context);
			const state = await gatewayMembershipContext(
				context.db,
				orgId,
				input.appId,
			);
			if (
				!state.gateway ||
				(input.enabled && state.unavailableReason) ||
				state.app.id === state.gateway.id
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					state.unavailableReason ?? "Gateway is unavailable",
				);

			const changed = await setAppGatewayMembership(
				context.db,
				orgId,
				state.gateway.id,
				{ appId: state.app.id, slug: state.app.slug },
				input.enabled,
			);
			if (!changed.length)
				throw createError(
					ErrorCodes.CONFLICT,
					"Gateway changed. Refresh and try again.",
				);
			const { auditActor, emitAuditEvent } = await import("../audit-helpers");
			const actor = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: orgId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: input.enabled
					? "app.gateway_membership.enabled"
					: "app.gateway_membership.disabled",
				resourceType: "app",
				resourceId: state.app.id,
				metadata: {
					...actor.actorMetadata,
					gatewayId: state.gateway.id,
					enabled: input.enabled,
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});

			if (input.enabled && state.cmsSiteSlug) {
				const gateway = await linkCmsAuthoringGateway(
					context,
					orgId,
					state.cmsSiteSlug,
					state.app,
				);
				if (!gateway)
					throw createError(
						ErrorCodes.CONFLICT,
						"Gateway changed. Refresh and try again.",
					);
				return { success: true };
			}
			await purgeMcpDiscoveryCache(context.env, state.gateway.id, [
				state.gateway,
			]);
			await purgeMcpAggregateCache(context.env, "gateway-membership-changed");
			return { success: true };
		},
	);
