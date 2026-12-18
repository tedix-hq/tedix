import { DocsGitHubConnectionSchema } from "@tedix/api-contract/contracts/docs";
import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { listSites, upsertSite } from "./registry";
import {
	assertArtifactsRepository,
	assertArtifactsRepositoryUrl,
	assertBranch,
	assertContentRoot,
	assertRepositoryUrl,
	assertSlug,
} from "./source";
import {
	ownedSite,
	runTool,
	schema,
	type DocsToolContext,
} from "./tool-context";
import type { DocsSite, SourceAuthMode, SourceProvider } from "./types";

const providerSchema = z.enum(["artifacts", "github", "gitlab", "generic"]);

function sourceFields(input: {
	sourceProvider: SourceProvider;
	repositoryUrl?: string | null;
	artifactsRepository?: string | null;
}): { repositoryUrl: string | null; artifactsRepository: string | null } {
	if (input.sourceProvider === "artifacts") {
		if (!input.artifactsRepository) {
			throw new Error(
				"artifactsRepository is required for Cloudflare Artifacts sources",
			);
		}
		const artifactsRepository = assertArtifactsRepository(
			input.artifactsRepository,
		);
		return {
			repositoryUrl: input.repositoryUrl
				? assertArtifactsRepositoryUrl(input.repositoryUrl, artifactsRepository)
				: null,
			artifactsRepository,
		};
	}
	if (!input.repositoryUrl) {
		throw new Error("repositoryUrl is required for external Git sources");
	}
	return {
		repositoryUrl: assertRepositoryUrl(
			input.sourceProvider,
			input.repositoryUrl,
		),
		artifactsRepository: null,
	};
}

export function registerSiteTools(server: McpServer, ctx: DocsToolContext) {
	server.registerTool(
		"list_docs_sites",
		{
			title: "List Documentation Sites",
			description: "List documentation sites owned by the selected tenant.",
			inputSchema: schema(z.object({})),
			annotations: { readOnlyHint: true },
		},
		async () =>
			runTool(ctx, "list_docs_sites", async () => ({
				sites: await listSites(ctx.env, ctx.orgSlug),
			})),
	);

	server.registerTool(
		"get_docs_site",
		{
			title: "Get Documentation Site",
			description: "Get one tenant documentation site.",
			inputSchema: schema(z.object({ siteId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ siteId }: { siteId: string }) =>
			runTool(ctx, "get_docs_site", async () => ({
				site: await ownedSite(ctx, siteId),
			})),
	);

	server.registerTool(
		"upsert_docs_site",
		{
			title: "Create or Update Documentation Site",
			description:
				"Create or update a documentation site. Set sourceAuthMode to connection for a private external Git source available through this tenant's governed connection.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid().optional(),
					slug: z.string(),
					title: z.string().min(1).max(120),
					description: z.string().min(1).max(300),
					locale: z
						.string()
						.regex(/^[a-z]{2}(?:-[A-Z]{2})?$/)
						.default("en"),
					canonicalUrl: z.string().url().optional(),
					sourceProvider: providerSchema,
					sourceAuthMode: z.enum(["public", "connection"]).default("public"),
					githubConnection: DocsGitHubConnectionSchema.optional(),
					repositoryUrl: z.string().url().nullable().optional(),
					artifactsRepository: z.string().nullable().optional(),
					branch: z.string().default("main"),
					contentRoot: z.string().default("docs/public"),
					accessMode: z.enum(["public", "organization"]).default("public"),
				}),
			),
			annotations: { openWorldHint: true },
		},
		async (input: {
			siteId?: string;
			slug: string;
			title: string;
			description: string;
			locale: string;
			canonicalUrl?: string;
			sourceProvider: SourceProvider;
			sourceAuthMode: SourceAuthMode;
			githubConnection?: DocsSite["githubConnection"];
			repositoryUrl?: string | null;
			artifactsRepository?: string | null;
			branch: string;
			contentRoot: string;
			accessMode: DocsSite["accessMode"];
		}) =>
			runTool(ctx, "upsert_docs_site", async () => {
				const slug = assertSlug(input.slug);
				const source = sourceFields(input);
				const canonicalUrl =
					input.canonicalUrl ?? `https://${slug}.${ctx.env.DOCS_BASE_DOMAIN}`;
				const parsedCanonical = new URL(canonicalUrl);
				if (parsedCanonical.protocol !== "https:") {
					throw new Error("Canonical URL must use HTTPS");
				}
				return {
					site: await upsertSite(ctx.env, {
						id: input.siteId,
						orgSlug: ctx.orgSlug,
						slug,
						title: input.title.trim(),
						description: input.description.trim(),
						locale: input.locale,
						canonicalUrl: parsedCanonical.origin,
						sourceProvider: input.sourceProvider,
						sourceAuthMode:
							input.sourceProvider === "artifacts"
								? "public"
								: input.sourceAuthMode,
						githubConnection:
							input.sourceProvider === "github" &&
							input.sourceAuthMode === "connection"
								? input.githubConnection
								: null,
						repositoryUrl: source.repositoryUrl,
						artifactsRepository: source.artifactsRepository,
						branch: assertBranch(input.branch),
						contentRoot: assertContentRoot(input.contentRoot),
						accessMode: input.accessMode,
					}),
				};
			}),
	);

	server.registerTool(
		"import_docs_repository",
		{
			title: "Import Documentation Repository",
			description:
				"Import a public HTTPS Git repository into Cloudflare Artifacts and make the imported repository the site's source.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					repositoryUrl: z.string().url(),
					branch: z.string().default("main"),
				}),
			),
			annotations: { openWorldHint: true },
		},
		async (input: { siteId: string; repositoryUrl: string; branch: string }) =>
			runTool(ctx, "import_docs_repository", async () => {
				if (!ctx.env.ARTIFACTS) {
					throw new Error("Cloudflare Artifacts binding is unavailable");
				}
				const site = await ownedSite(ctx, input.siteId);
				const repositoryUrl = assertRepositoryUrl(
					"generic",
					input.repositoryUrl,
				);
				const branch = assertBranch(input.branch);
				const artifactsRepository = assertArtifactsRepository(
					`docs-${ctx.orgSlug}-${site.slug}`,
				);
				const imported = await ctx.env.ARTIFACTS.import({
					source: { url: repositoryUrl, branch, depth: 1 },
					target: {
						name: artifactsRepository,
						description: `Source mirror for ${site.title}`,
						setDefaultBranch: branch,
					},
				});
				const importedRemote = await imported.remote;
				return {
					site: await upsertSite(ctx.env, {
						...site,
						id: site.id,
						repositoryUrl: assertArtifactsRepositoryUrl(
							importedRemote,
							artifactsRepository,
						),
						artifactsRepository,
						sourceProvider: "artifacts",
						githubConnection: null,
						branch,
					}),
					imported: true,
				};
			}),
	);
}
