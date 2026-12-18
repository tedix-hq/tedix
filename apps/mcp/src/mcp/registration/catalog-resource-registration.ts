import { createHash } from "node:crypto";
import { ResourceTemplate } from "@modelcontextprotocol/server";
import type { ServerContext } from "../server-context";
import { readUpstreamCatalogResource } from "./catalog-resource-reads";
import {
	MAX_RESOURCE_ID_LENGTH,
	protocolSafeResourceAnnotations,
	safeResourceId,
} from "./resource-template-helpers";

export function isSelfObservedCatalogResource(input: {
	appSlug: string;
	sourceAppSlug?: string | null;
}): boolean {
	return input.sourceAppSlug?.toLowerCase() === input.appSlug.toLowerCase();
}

export const GENERATED_MCP_APP_WIDGET_TEMPLATE =
	"ui://widgets/mcp-app/{appSlug}/{+widgetPath}";

export function isTedixOwnedResourceTemplate(uriTemplate: string): boolean {
	return uriTemplate === GENERATED_MCP_APP_WIDGET_TEMPLATE;
}

export function registerCatalogMcpResources(agent: ServerContext): void {
	const registered = new Set<string>();
	for (const resource of agent.catalogResources) {
		// Catalog inventory is an observation of the already-rendered MCP surface.
		// Re-registering a row observed from this same app feeds runtime resources
		// back into their source and collides with canonical bootstrap resources.
		// Aggregate/upstream resources retain a different source slug and remain.
		if (
			isSelfObservedCatalogResource({
				appSlug: agent.appSlug,
				sourceAppSlug: resource.sourceAppSlug,
			})
		)
			continue;
		if (registered.has(resource.uri)) continue;
		registered.add(resource.uri);
		const id = safeResourceId("catalog-resource", resource.uri);
		agent.server.registerResource(
			id,
			// MCP SDK runtime supports fixed URI strings and lists these under
			// resources/list. Its current declaration only exposes the template
			// overload, so contain that mismatch at this call boundary.
			resource.uri as never,
			{
				title: resource.title ?? undefined,
				description: resource.description ?? undefined,
				mimeType: resource.mimeType ?? undefined,
				icons: resource.icons ?? undefined,
				annotations: protocolSafeResourceAnnotations(resource.annotations),
				_meta: resource.meta ?? undefined,
			},
			async (uri: URL, ctx) =>
				readUpstreamCatalogResource(agent, resource, uri, ctx?.mcpReq?.signal),
		);
		agent.appResourceIds.add(id);
	}

	for (const template of agent.catalogResourceTemplates) {
		// The edge owns this generic template below. Catalog scans observe it on
		// every provider; replaying one observation here lets registration order
		// route an arbitrary generated Tedix view back to that provider.
		if (isTedixOwnedResourceTemplate(template.uriTemplate)) continue;
		if (
			isSelfObservedCatalogResource({
				appSlug: agent.appSlug,
				sourceAppSlug: template.sourceAppSlug,
			})
		)
			continue;
		if (registered.has(template.uriTemplate)) continue;
		registered.add(template.uriTemplate);
		const baseId = safeResourceId("catalog-resource-template", template.name);
		let id = baseId;
		if (agent.appResourceIds.has(id)) {
			const hash = createHash("sha256")
				.update(template.uriTemplate)
				.digest("hex")
				.slice(0, 8);
			// The hashed ID can itself be taken by a provider name or another hash.
			for (let index = 0; agent.appResourceIds.has(id); index++) {
				const suffix = index === 0 ? `-${hash}` : `-${hash}-${index}`;
				id = `${baseId.slice(0, MAX_RESOURCE_ID_LENGTH - suffix.length)}${suffix}`;
			}
		}
		agent.server.registerResource(
			id,
			new ResourceTemplate(template.uriTemplate, { list: undefined }),
			{
				title: template.title ?? undefined,
				description: template.description ?? undefined,
				mimeType: template.mimeType ?? undefined,
				icons: template.icons ?? undefined,
				annotations: protocolSafeResourceAnnotations(template.annotations),
				_meta: template.meta ?? undefined,
			},
			async (uri: URL, _variables, ctx) =>
				readUpstreamCatalogResource(agent, template, uri, ctx?.mcpReq?.signal),
		);
		agent.appResourceIds.add(id);
	}
}
