import { createRedirectBody, updateRedirectBody } from "emdash/api/schemas";
import type { McpServer } from "@tedix/mcp-shared/server";
import { WebsiteWorkReadToolSchema } from "@tedix/api-contract/schemas/mcp-governance";
import {
	authorizeCmsWorkRead,
	type CmsAgentScope,
	type CmsExternalAgent,
} from "./cms-external-agent-auth";
import { callCmsAgentRoute, isCmsPathSegment } from "./cms-proxy-agent-rest";
import { REST_ROUTES } from "./cms-proxy-rest-routes";
import { CMS_PROXY_BLOCKS_SCHEMAS } from "./cms-proxy-blocks-schemas";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./cms-proxy-content-schemas";
import { CMS_PROXY_MEDIA_SCHEMAS } from "./cms-proxy-media-schemas";
import { CMS_PROXY_SITE_SCHEMAS } from "./cms-proxy-site-schemas";
import { tenantMcpError } from "./cms-proxy-tenant-mcp-credential";
import type { ToolResult } from "./cms-proxy-runtime";
import { registerDeployTools } from "./tools-deploy";
import { registerThemeArtifactTools } from "./tools-theme-artifact";
import type { SiteBuilderToolContext } from "./tools-shared";
import { registerThemeFleetStatusTool } from "./tools-template-sync";

const WEBSITE_WORK_READ_INPUTS = {
	schema_list_block_types:
		CMS_PROXY_BLOCKS_SCHEMAS.schema_list_block_types.input,
	schema_get_block_type: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_block_type.input,
	media_list: CMS_PROXY_MEDIA_SCHEMAS.media_list.input,
	media_get: CMS_PROXY_MEDIA_SCHEMAS.media_get.input,
} satisfies Record<(typeof WebsiteWorkReadToolSchema.options)[number], unknown>;

type CmsAgentEnv = Parameters<typeof callCmsAgentRoute>[0] & {
	API_SERVICE: Fetcher;
};

/**
 * Sandbox-free Artifacts theme and workflow-backed candidate tools exposed to
 * admitted external-agent lanes, each gated by the matching content scope.
 */
const EXTERNAL_AGENT_THEME_TOOL_SCOPES: Readonly<
	Record<string, CmsAgentScope>
> = {
	read_theme_artifact_head: "mcp:content.read",
	read_theme_artifact_file: "mcp:content.read",
	read_theme_artifact_log: "mcp:content.read",
	read_theme_artifact_diff: "mcp:content.read",
	theme_list_versions: "mcp:content.read",
	theme_fleet_status: "mcp:content.read",
	get_theme_candidate: "mcp:content.read",
	theme_deploy_status: "mcp:content.read",
	theme_verify_public_routes: "mcp:content.read",
	theme_publish_receipt: "mcp:content.read",
	commit_theme_artifact_files: "mcp:content.write",
	theme_artifact_commit_status: "mcp:content.write",
	stage_theme: "mcp:content.write",
	theme_deploy: "mcp:content.admin",
	theme_rollback: "mcp:content.admin",
};

function scopedToolServer(
	server: McpServer,
	scopes: readonly CmsAgentScope[],
): McpServer {
	const target = server as unknown as {
		registerTool: (name: string, ...rest: unknown[]) => unknown;
	};
	return new Proxy(server, {
		get(obj, prop, receiver) {
			if (prop !== "registerTool") return Reflect.get(obj, prop, receiver);
			return (name: string, ...rest: unknown[]) => {
				const required = EXTERNAL_AGENT_THEME_TOOL_SCOPES[name];
				if (!required || !scopes.includes(required)) return undefined;
				return target.registerTool(name, ...rest);
			};
		},
	});
}

function invalid(message: string): Promise<ToolResult> {
	return Promise.resolve(tenantMcpError("INVALID_ARGUMENT", message));
}

function isRedirectId(id: unknown): id is string {
	// The literal 404s route lists or clears the log, rather than editing a rule.
	return isCmsPathSegment(id) && id.toLowerCase() !== "404s";
}

/**
 * The lane's CMS tools: fixed native routes and sandbox-free Artifacts theme
 * tools, each registered only when the session holds its scope. Native and
 * Site Builder handlers still validate every body and tenant precondition.
 */
export function registerCmsExternalAgentTools(
	server: McpServer,
	env: CmsAgentEnv,
	orgSlug: string,
	agent: CmsExternalAgent,
	siteBuilderCtx?: SiteBuilderToolContext,
): void {
	const call = (request: Parameters<typeof callCmsAgentRoute>[2]) =>
		callCmsAgentRoute(env, orgSlug, request);
	const { scopes } = agent;

	if (scopes.includes("mcp:content.read")) {
		for (const name of WebsiteWorkReadToolSchema.options) {
			const route = REST_ROUTES[name]!;
			server.registerTool(
				name,
				{
					inputSchema: WEBSITE_WORK_READ_INPUTS[name],
					annotations: { readOnlyHint: true },
				},
				async (args: Record<string, unknown>) => {
					if (
						(name === "media_get" && !isCmsPathSegment(args.id)) ||
						(name === "schema_get_block_type" && !isCmsPathSegment(args.slug))
					)
						return invalid("A valid media ID or block type slug is required");
					if (
						!(await authorizeCmsWorkRead(env.API_SERVICE, agent, orgSlug, name))
					)
						return tenantMcpError(
							"UNAUTHORIZED",
							"This CMS read requires current website authorization on your active Work Item.",
						);
					return call({
						method: "GET",
						path: route.path(args),
						query: route.query?.(args),
					});
				},
			);
		}
		server.registerTool(
			"content_get",
			{
				inputSchema: CMS_PROXY_CONTENT_SCHEMAS.content_get.input,
				annotations: { readOnlyHint: true },
			},
			({ collection, id, locale }) =>
				isCmsPathSegment(collection) && isCmsPathSegment(id)
					? call({
							method: "GET",
							path: `/content/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
							query: typeof locale === "string" ? { locale } : {},
						})
					: invalid("A collection and content ID or slug are required"),
		);
		server.registerTool(
			"settings_get",
			{
				description: "Get native site settings, including URL and SEO.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.settings_get.input,
				annotations: { readOnlyHint: true },
			},
			() => call({ method: "GET", path: "/settings" }),
		);
		server.registerTool(
			"schema_get_collection",
			{
				description:
					"Get a collection's schema, including its features and fields.",
				inputSchema: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_collection.input,
				annotations: { readOnlyHint: true },
			},
			({ slug }) =>
				isCmsPathSegment(slug)
					? call({
							method: "GET",
							path: `/schema/collections/${encodeURIComponent(slug)}`,
							query: { includeFields: "true" },
						})
					: invalid("A collection slug is required"),
		);
		server.registerTool(
			"list_redirects",
			{
				description: "List native redirect rules.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.list_redirects.input,
				annotations: { readOnlyHint: true },
			},
			(args) =>
				call({
					method: "GET",
					path: "/redirects",
					query: REST_ROUTES.list_redirects!.query!(args),
				}),
		);
		server.registerTool(
			"get_redirect",
			{
				description: "Read one native redirect rule.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.get_redirect.input,
				annotations: { readOnlyHint: true },
			},
			({ id }) =>
				isRedirectId(id)
					? call({
							method: "GET",
							path: REST_ROUTES.get_redirect!.path({ id }),
						})
					: invalid("A valid redirect rule ID is required"),
		);
		server.registerTool(
			"list_404_log",
			{
				description: "List recent 404 requests for this site.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.list_404_log.input,
				annotations: { readOnlyHint: true },
			},
			(args) => {
				const route = REST_ROUTES.list_404_log!;
				return call({
					method: route.method,
					path: route.path(args),
					query: route.query!(args),
				});
			},
		);
		server.registerTool(
			"get_404_summary",
			{
				description: "Summarize this site's 404 requests by path.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.get_404_summary.input,
				annotations: { readOnlyHint: true },
			},
			(args) => {
				const route = REST_ROUTES.get_404_summary!;
				return call({
					method: route.method,
					path: route.path(args),
					query: route.query!(args),
				});
			},
		);
	}

	if (scopes.includes("mcp:content.admin")) {
		server.registerTool(
			"settings_update",
			{
				description:
					"Partially update native site settings, such as URL or SEO.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.settings_update.input,
				annotations: { readOnlyHint: false, idempotentHint: true },
			},
			(args) => call({ method: "POST", path: "/settings", body: args }),
		);
		server.registerTool(
			"create_redirect",
			{
				description: "Create a native redirect rule.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.create_redirect.input,
				annotations: { destructiveHint: true },
			},
			(args) => {
				const body = createRedirectBody.safeParse(args);
				return body.success
					? call({ method: "POST", path: "/redirects", body: body.data })
					: invalid(body.error.issues.map((issue) => issue.message).join("; "));
			},
		);
		server.registerTool(
			"update_redirect",
			{
				description: "Update a native redirect rule.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.update_redirect.input,
				annotations: { destructiveHint: true, idempotentHint: true },
			},
			({ id, ...changes }) => {
				if (!isRedirectId(id))
					return invalid("A valid redirect rule ID is required");
				const body = updateRedirectBody.safeParse(changes);
				return body.success
					? call({
							method: "PUT",
							path: REST_ROUTES.update_redirect!.path({ id }),
							body: body.data,
						})
					: invalid(body.error.issues.map((issue) => issue.message).join("; "));
			},
		);
		server.registerTool(
			"delete_redirect",
			{
				description: "Delete a native redirect rule.",
				inputSchema: CMS_PROXY_SITE_SCHEMAS.delete_redirect.input,
				annotations: { destructiveHint: true },
			},
			({ id }) =>
				isRedirectId(id)
					? call({
							method: "DELETE",
							path: REST_ROUTES.delete_redirect!.path({ id }),
						})
					: invalid("A valid redirect rule ID is required"),
		);
	}

	if (siteBuilderCtx) {
		const scoped = scopedToolServer(server, scopes);
		registerThemeArtifactTools(scoped, siteBuilderCtx);
		registerDeployTools(scoped, siteBuilderCtx);
		registerThemeFleetStatusTool(scoped, siteBuilderCtx, { tenantOnly: true });
	}
}
