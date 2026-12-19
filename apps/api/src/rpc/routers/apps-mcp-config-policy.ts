import { isPlatformPrincipal } from "@tedix/auth/types";
import type { DbClient } from "@tedix/db/client";
import { isAggregateSourceAllowed } from "@tedix/db/queries/app-aggregate-sources";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppBySlug } from "@tedix/db/queries/apps";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope, userHoldsPermission } from "../orpc-authorization";

/**
 * mcpConfig keys that redirect authentication, token scoping, or the upstream
 * proxy target. A tenant must not set these on their own app — doing so could
 * forward query params/credentials, bind another tenant's project-global
 * connection provider or Descope resource, or point the MCP server at an
 * arbitrary upstream. They are computed/managed by the platform. (Audit #6/#7.)
 */
const TENANT_FORBIDDEN_MCP_KEYS = [
	"inactiveAggregateApps",
	"forwardedQueryParams",
	"connectionProviderId",
	"descopeResourceId",
	"upstreamMcpUrl",
	"tenantMcpEndpointRequired",
	"tenantMcpBinding",
] as const;

/**
 * Guard supplied `mcpConfig` on app create/update.
 *
 * For ALL principals (platform included) this rejects a same-zone
 * `upstreamMcpUrl`: pointing the upstream proxy at another `*.mcp.tedix.dev`
 * app loops the request back into the Worker serving it. Platform principals
 * are otherwise unrestricted. Tenant callers need connection administration
 * authority to publish a Poppy allowance and may not set platform-managed keys.
 * Cross-org aggregate sources require installation trust or a provider grant.
 */
export async function assertTenantMcpConfigAllowed(
	db: DbClient,
	context: BaseContext,
	callerOrgId: string,
	opts: {
		mcpConfig?: Record<string, unknown> | null;
		aggregateApps?: unknown;
	},
): Promise<void> {
	const mc = opts.mcpConfig;
	if (
		mc?.poppyConnection &&
		!isPlatformPrincipal(context) &&
		!(context.authType === "user"
			? userHoldsPermission(context, "integrations:manage") &&
				hasRequiredScope(context, "connections.admin")
			: context.authType === "service-binding"
				? hasScope(context.tediScopes ?? [], "connections.admin")
				: hasRequiredScope(context, "connections.admin"))
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Publishing a Poppy connection allowance requires connection administration authority",
		);
	}

	// UPSTREAM_SAME_ZONE — reject-write for every principal: this config is
	// provably broken at serve time, not a policy preference.
	const upstream = mc && typeof mc === "object" ? mc.upstreamMcpUrl : undefined;
	if (typeof upstream === "string" && upstream.length > 0) {
		let hostname: string | null = null;
		try {
			hostname = new URL(upstream).hostname.toLowerCase();
		} catch {
			hostname = null;
		}
		if (
			hostname &&
			(hostname === "mcp.tedix.dev" || hostname.endsWith(".mcp.tedix.dev"))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`mcpConfig.upstreamMcpUrl points at the same-zone MCP edge (${hostname}) — proxying another *.mcp.tedix.dev app through upstreamMcpUrl loops the request back into this Worker. Use D1 tools or mcpConfig.connectionLabel instead.`,
			);
		}
	}

	if (isPlatformPrincipal(context)) return;

	if (mc && typeof mc === "object") {
		const violated = TENANT_FORBIDDEN_MCP_KEYS.filter(
			(key) => mc[key] !== undefined,
		);
		if (violated.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`These mcpConfig fields are platform-managed and cannot be set by a tenant: ${violated.join(", ")}.`,
			);
		}
	}

	const aggregates =
		opts.aggregateApps ??
		(mc && typeof mc === "object" ? mc.aggregateApps : undefined);
	if (!Array.isArray(aggregates)) return;

	for (const entry of aggregates) {
		const record =
			entry && typeof entry === "object"
				? (entry as Record<string, unknown>)
				: undefined;
		const slug = record?.slug;
		const appId =
			typeof record?.appId === "string" && record.appId.length > 0
				? record.appId
				: undefined;
		if (!appId && (typeof slug !== "string" || slug.length === 0)) continue;

		// The read path resolves an entry by its stable `appId` when present, so
		// that is the link the ownership rule must check.
		const sourceApp = appId
			? await getAppById(db, appId)
			: await getAppBySlug(db, slug as string);
		if (!sourceApp) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				appId
					? `aggregateApps references unknown app id "${appId}".`
					: `aggregateApps references unknown app slug "${slug}".`,
			);
		}
		if (sourceApp.organizationId === callerOrgId) continue;

		if (
			!(await isAggregateSourceAllowed(
				db,
				callerOrgId,
				sourceApp.organizationId,
			))
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`aggregateApps cannot reference app "${appId ?? slug}" outside your organization.`,
			);
		}
	}
}
