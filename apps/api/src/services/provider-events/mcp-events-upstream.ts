import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/mcp-events";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { readAppMcpConfig } from "@tedix/db/queries/catalog/app-mcp-config";
import { getToolsByAppId } from "@tedix/db/queries/tools/app-tools";
import { guardedFetch, validateUrl } from "@tedix/ssrf-guard";
import { requestMcpMethod } from "../../lib/mcp-client";
import type { BaseContext } from "../../rpc/orpc";
import { mcpEventSettings, type Subscription } from "./types";

type Upstream = { url: string; headers: Record<string, string> };

/**
 * The upstream endpoint and auth of the subscription's app. Only an enabled
 * tool whose connection auth names this subscription's provider qualifies, so
 * a subscription can never borrow a credential the app does not already use.
 */
export async function resolveMcpEventsUpstream(
	context: BaseContext,
	row: Pick<Subscription, "mcpAppId" | "organizationId" | "providerId">,
	token: string,
): Promise<Upstream> {
	if (!row.mcpAppId) throw new Error("MCP event subscription has no app");
	const app = await getAppByIdForOrganization(
		context.db,
		row.mcpAppId,
		row.organizationId,
	);
	if (!app) throw new Error("Connected MCP app not found");
	const mcpConfig = readAppMcpConfig(app);
	const binding = mcpConfig.tenantMcpBinding;
	if (binding) {
		if (
			// An app bound without a catalog base is its own source.
			binding.sourceAppId !== (app.sourceAppId ?? app.id) ||
			binding.organizationId !== row.organizationId ||
			binding.providerId !== row.providerId ||
			validateUrl(binding.endpoint)
		)
			throw new Error(
				"Verified tenant MCP endpoint and provider binding required",
			);
		return {
			url: binding.endpoint,
			headers: { Authorization: `Bearer ${token}` },
		};
	}
	if (mcpConfig.tenantMcpEndpointRequired)
		throw new Error(
			"Verified tenant MCP endpoint and provider binding required",
		);
	for (const tool of await getToolsByAppId(context.db, app.id)) {
		const config = tool.config as Record<string, unknown> | null;
		const auth = config?.auth;
		if (
			!tool.enabled ||
			typeof config?.mcpServerUrl !== "string" ||
			!isRecord(auth) ||
			auth.type !== "connection" ||
			auth.connectionId !== row.providerId ||
			auth.clientCredentials
		)
			continue;
		if (validateUrl(config.mcpServerUrl))
			throw new Error("Connected MCP app endpoint is not a public HTTPS URL");
		const header =
			typeof auth.header === "string" ? auth.header : "Authorization";
		const template =
			typeof auth.template === "string" ? auth.template : "Bearer {token}";
		const useBase64 = auth.encoding === "base64";
		if (useBase64 && /[\u0100-\uffff]/.test(token))
			throw new Error(
				"Base64 connection tokens must contain only Latin-1 characters",
			);
		const value = useBase64 ? btoa(token) : token;
		return {
			url: config.mcpServerUrl,
			headers: { [header]: template.replace("{token}", () => value) },
		};
	}
	throw new Error(
		"Connected MCP app has no upstream endpoint authorized by this connection",
	);
}

export function callUpstream(
	upstream: Upstream,
	method: string,
	params: Record<string, unknown>,
) {
	return requestMcpMethod(upstream.url, method, params, {
		fetchFn: (url, init) => guardedFetch(url, init, { maxRedirects: 0 }),
		headers: upstream.headers,
		clientCapabilities: { extensions: { [MCP_EVENTS_EXTENSION]: {} } },
	});
}

/** events/list: the subscribed event must exist and offer the chosen delivery. */
export async function assertEventOffered(
	upstream: Upstream,
	row: Subscription,
) {
	const mode = row.deliveryMode === "poll" ? "poll" : "webhook";
	let cursor: string | undefined;
	for (let page = 0; page < 5; page++) {
		const { result } = await callUpstream(
			upstream,
			"events/list",
			cursor ? { cursor } : {},
		);
		const events = Array.isArray(result.events) ? result.events : [];
		const match = events.find(
			(event) => isRecord(event) && event.name === row.resourceKey,
		) as Record<string, unknown> | undefined;
		if (match) {
			const delivery = Array.isArray(match.delivery) ? match.delivery : [];
			if (!delivery.includes(mode))
				throw new Error(
					`Upstream event does not offer ${mode} delivery (offers: ${delivery.join(", ") || "none"})`,
				);
			// An upstream may ignore an argument it does not know and send every
			// event, so a misspelled filter must fail here, not widen silently.
			const schema = isRecord(match.inputSchema) ? match.inputSchema : null;
			const declared = isRecord(schema?.properties)
				? Object.keys(schema.properties)
				: null;
			const unknown = declared
				? Object.keys(mcpEventSettings(row).args).filter(
						(key) => !declared.includes(key),
					)
				: [];
			if (unknown.length)
				throw new Error(
					`Upstream event has no argument ${unknown.join(", ")} (it takes: ${declared!.join(", ") || "none"})`,
				);
			return;
		}
		if (typeof result.nextCursor !== "string") break;
		cursor = result.nextCursor;
	}
	throw new Error("Upstream MCP app does not list this event");
}
