import { ListAgentSessionRequestsInputSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { ListWorkItemsInputSchema } from "@tedix/api-contract/schemas/work-item-list-input";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getApiClient } from "../lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "../log";
import type { ToolExecutionContext } from "./handler-types";
import { hasPlatformMcpScope } from "./handler-caller-scope";
import { isOperationalTediRecord } from "./handler-connection-credentials";
import { endpointConsumesPathParam } from "./handler-egress";
import { readToolConfigExtension } from "./tool-config-extensions";

const log = createMcpLogger("mcp.tool_handler");

// These strict contracts take caller context from headers. Drop what the gateway
// added even if its tool schema is missing or stale. Keep what the caller sent:
// the API names an unknown filter, while dropping it returned the whole list as
// if the filter had matched.
const strictRpcBodyShapes: ReadonlyMap<string, object> = new Map<
	string,
	object
>([
	["workAgentSessions/listRequests", ListAgentSessionRequestsInputSchema.shape],
	["workItems/list", ListWorkItemsInputSchema.shape],
]);

export function retainDeclaredRpcParams(
	endpoint: string,
	params: Record<string, unknown>,
	input: Record<string, unknown>,
): void {
	const shape = strictRpcBodyShapes.get(endpoint);
	if (!shape) return;
	for (const key of Object.keys(params)) {
		if (!Object.hasOwn(shape, key) && !Object.hasOwn(input, key))
			delete params[key];
	}
}

/**
 * Does this tool's input schema actually accept `field`?
 *
 * A tool whose schema sets `additionalProperties: false` and does not
 * declare the field will have the whole call rejected downstream when we
 * inject it — the oRPC contract validates strictly. Injecting is also
 * pointless there: a procedure that does not declare the field cannot read
 * it, so the defence-in-depth value is nil while the breakage is total.
 *
 * Many destructive tools declare a strict schema. Every one would be
 * unreachable by an agent, because the confirmed-destructive path
 * requires a `reason`, and supplying it drove this injection into a strict
 * contract that answered "Unrecognized key: appId" — an error naming a key
 * the caller never sent. This is the same reasoning already applied to
 * external and MCP transports above, which deliberately skip enforcement
 * because upstreams "may reject or misroute on unknown fields".
 *
 * Laxness is not acceptance. This guard runs only on the internal
 * rest/rpc transports, whose target is our own oRPC/zod router: a
 * non-strict zod object strips undeclared keys (the injection is inert)
 * and a strict one rejects the whole call on the unknown key. The stored
 * D1 schema can also lag a contract that turned strict: gateway rows still
 * advertising the lax pre-strict schema would make every call die on
 * "Unrecognized key: appId" — a key the caller never sent and the
 * advertised schema never showed. So a
 * schema that declares a property map accepts only declared fields;
 * explicit passthrough (`additionalProperties: true` or a catchall
 * schema) and schemas with no property map at all keep the permissive
 * read. A field the endpoint consumes as a path placeholder is always
 * accepted: it is spent on the route and never reaches the body.
 */
export function schemaAccepts(
	schema: Record<string, unknown> | undefined,
	field: string,
	endpoint?: string,
): boolean {
	if (endpoint && endpointConsumesPathParam(endpoint, field)) return true;
	if (!schema) return true;
	// The gateway adds properties like _fields at the root of projected
	// unions. A context field is safe to inject only if every variant accepts it.
	if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
		return schema.oneOf.every(
			(variant) => isRecord(variant) && schemaAccepts(variant, field),
		);
	}
	const properties = schema.properties;
	const hasPropertyMap = isRecord(properties);
	if (hasPropertyMap && Object.hasOwn(properties, field)) return true;
	const additional = schema.additionalProperties;
	if (additional === true || isRecord(additional)) return true;
	if (additional === false) return false;
	// additionalProperties unspecified: only a schema without a property map
	// keeps the legacy permissive read (hand-authored free-form rows).
	return !hasPropertyMap;
}

/**
 * Enforce appId and tediId on the outgoing params object.
 *
 * For both values the logic is:
 * - If the tool config opts in via `allowExplicit*` and the caller already
 *   supplied the field, leave it alone (API layer enforces org-scoped authz).
 * - Otherwise, overwrite with the authenticated context value, logging a
 *   warning when the caller tried to send a different value.
 *
 * `label` is the configured endpoint template (also used in warning
 * messages): schemaAccepts() reads it to keep injecting fields the route
 * spends as path placeholders.
 */
export function enforceContextParams(
	params: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	label: string,
	toolInputSchema?: Record<string, unknown>,
): void {
	if (ctx.appId && schemaAccepts(toolInputSchema, "appId", label)) {
		if (config.allowExplicitAppId && params.appId) {
			// Allow explicit appId — API layer handles org-scoped authorization
		} else if (config.allowExplicitAppId && !params.appId) {
			// Tool expects an explicit appId but caller didn't provide one.
			// Do not inject ctx.appId — that would silently target the calling
			// app itself (e.g. delete_app without appId would self-destruct).
			// Leave params.appId undefined so the API layer rejects the request.
		} else {
			// _sourceAppId: set by aggregateAndPrefixTools() — routes RPC calls to the
			// source app so adapter lookup, content queries, etc. resolve correctly.
			const sourceAppId = readToolConfigExtension(config, "_sourceAppId") as
				| string
				| undefined;
			if (sourceAppId) {
				params.appId = sourceAppId;
			} else {
				if (params.appId && params.appId !== ctx.appId) {
					log.warn("Caller app identifier overridden", {
						event: "handler.caller_app_id_overridden",
						appId: ctx.appId,
						toolName: ctx.toolId,
						outcome: "invalid",
						reason: "caller_app_id_mismatch",
					});
				}
				params.appId = ctx.appId;
			}
		}
	}
	if (
		config.staticParams?.__tedixOmitAggregateTediId !== true &&
		ctx.callerIdentity?.tediId &&
		schemaAccepts(toolInputSchema, "tediId", label)
	) {
		if (config.allowExplicitTediId && params.tediId) {
			// Allow explicit tediId — API layer handles org-scoped authorization
		} else if (config.allowExplicitTediId && !params.tediId) {
			// Same guard as appId: leave undefined for API-layer rejection.
		} else {
			if (params.tediId && params.tediId !== ctx.callerIdentity.tediId) {
				log.warn("Caller tedi identifier overridden", {
					event: "handler.caller_tedi_id_overridden",
					appId: ctx.appId,
					toolName: ctx.toolId,
					outcome: "invalid",
					reason: "caller_tedi_id_mismatch",
				});
			}
			params.tediId = ctx.callerIdentity.tediId;
		}
	}
	// Opt-in: inject the caller's org into a required organizationId input so
	// tenant-scoped callers don't pass (or spoof) their own org UUID. A verified
	// platform caller keeps its explicit target; apps/api independently checks
	// its platform authority before accepting a cross-org request.
	//
	// Prefer ctx.app.organizationId: it is always a D1 org UUID (the served
	// root app's org = the caller's org for a per-tenant server). For a
	// forwarded human OAuth user, ctx.callerIdentity.organizationId is the
	// Descope tenant id (org_*), not a D1 UUID, so it must not win — the API
	// resolves org by UUID. Mirrors the ctx.app-first pattern used elsewhere
	// in this handler (e.g. the RPC orgId header).
	if (
		config.injectOrganizationId &&
		!hasPlatformMcpScope(ctx.callerIdentity) &&
		// Same acceptance rule as appId/tediId: a contract that does not
		// declare organizationId strips (lax) or rejects (strict) the key, so
		// injecting it is inert at best and fatal on a strict contract whose
		// D1 row lags the schema sync. Path-placeholder endpoints stay exempt.
		schemaAccepts(toolInputSchema, "organizationId", label)
	) {
		const orgId = ctx.app?.organizationId ?? ctx.callerIdentity?.organizationId;
		if (orgId) {
			if (params.organizationId && params.organizationId !== orgId) {
				log.warn("Caller organization identifier overridden", {
					event: "handler.caller_organization_id_overridden",
					appId: ctx.appId,
					toolName: ctx.toolId,
					outcome: "invalid",
					reason: "caller_organization_id_mismatch",
				});
			}
			params.organizationId = orgId;
		}
	}
}

/**
 * Resolve a tedi slug to its UUID via the typed oRPC client.
 * Returns null if the slug can't be resolved.
 */
export async function resolveTediSlug(
	ctx: ToolExecutionContext<ToolConfig>,
	slug: string,
): Promise<string | null> {
	try {
		const orgId = ctx.app?.organizationId ?? ctx.callerIdentity?.organizationId;
		const client = getApiClient({
			serviceFetch: ctx.env.API_SERVICE,
			orgId: orgId ?? undefined,
		});
		const result = await client.tedis.list({ search: slug, limit: 100 });
		const match = result.data?.find(
			(t: { slug?: string }) => t.slug === slug && isOperationalTediRecord(t),
		);
		return (match as { id?: string })?.id ?? null;
	} catch (err) {
		log.warn("Tedi slug lookup failed", {
			event: "handler.tedi_slug_lookup_failed",
			appId: ctx.appId,
			toolName: ctx.toolId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
		return null;
	}
}
