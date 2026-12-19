import type { DbClient } from "../../client";
import { filterAppConnectionResourceTools } from "../app-connection-resource-access";
import { getToolsByAppId } from "../tools/app-tools";
import {
	groupAppsBySlug,
	listAppsByIds,
	listOrganizationGatewayAppIds,
	preferGatewayApp,
	readBindings,
	type SkillMcpAppBindings,
} from "./skill-mcp-binding-apps";
import {
	bindableNamespaces,
	mcpNamespaceSlugCandidates,
} from "./skill-mcp-slugs";
import { parseSkillFrontmatterCapabilities } from "./skill-tool-metadata";

/**
 * Bindings for the namespaces a skill body declares. An existing binding is
 * kept while its app still exists and stays bindable (this is what survives a
 * rename); otherwise the namespace is bound to the app slug matching selects
 * today, when that app is bindable. Returns null when nothing is bound.
 */
export async function resolveSkillMcpAppBindings(
	db: DbClient,
	params: {
		organizationId: string;
		content: string;
		existing?: unknown;
	},
): Promise<SkillMcpAppBindings | null> {
	const namespaces = bindableNamespaces(
		Object.keys(parseSkillFrontmatterCapabilities(params.content).mcp),
	);
	if (!namespaces.length) return null;
	const existing = readBindings(params.existing);
	const boundIds = namespaces.flatMap((namespace) =>
		existing[namespace] ? [existing[namespace]] : [],
	);
	const byId = new Map(
		(boundIds.length ? await listAppsByIds(db, boundIds) : []).map((app) => [
			app.id,
			app,
		]),
	);
	const out: SkillMcpAppBindings = {};
	const gatewayAppIds = await listOrganizationGatewayAppIds(
		db,
		params.organizationId,
	);
	const bySlug = await groupAppsBySlug(
		db,
		namespaces.flatMap(mcpNamespaceSlugCandidates),
	);
	for (const namespace of namespaces) {
		const bound = existing[namespace]
			? byId.get(existing[namespace])
			: undefined;
		const app = preferGatewayApp(
			namespace,
			params.organizationId,
			bound,
			bySlug,
			gatewayAppIds,
		);
		if (app) {
			if (app.metadata?.mcpConfig?.connectionProviderId) {
				const tools = (await getToolsByAppId(db, app.id)).filter(
					(tool) => tool.enabled,
				);
				const allowed = new Set(
					(await filterAppConnectionResourceTools(db, app, tools)).map(
						(tool) => tool.id,
					),
				);
				const methods =
					parseSkillFrontmatterCapabilities(params.content).mcp[namespace] ??
					[];
				if (
					tools.some(
						(tool) =>
							!allowed.has(tool.id) &&
							(methods.includes("*") || methods.includes(tool.toolId)),
					)
				)
					throw new Error(
						`Connection resource limits refuse a declared method in ${namespace}`,
					);
			}
			out[namespace] = app.id;
		}
	}
	return Object.keys(out).length ? out : null;
}
