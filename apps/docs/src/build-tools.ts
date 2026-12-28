import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { getBuildPagesTitledFromHeading } from "./preview";
import { createPreviewAccess } from "./preview-access";
import { publicationReceipt } from "./publication";
import { queueBuild } from "./queue-build";
import { activateBuild, getBuild, listBuilds, listReleases } from "./registry";
import {
	ownedSite,
	runTool,
	schema,
	type DocsToolContext,
} from "./tool-context";

export function registerBuildTools(server: McpServer, ctx: DocsToolContext) {
	server.registerTool(
		"start_docs_build",
		{
			title: "Build Documentation Preview",
			description:
				"Start a durable documentation build from the site's configured branch. Private Git sources require this tenant's governed connection. Success creates an immutable private preview and never changes the live site.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					expectedRepositoryUrl: z.string().url().optional(),
					publish: z.boolean().optional(),
				}),
			),
			annotations: { openWorldHint: true },
		},
		async ({
			siteId,
			expectedRepositoryUrl,
			publish,
		}: {
			siteId: string;
			expectedRepositoryUrl?: string;
			publish?: boolean;
		}) =>
			runTool(
				ctx,
				publish ? "publish_docs_build" : "start_docs_build",
				async () => {
					const site = await ownedSite(ctx, siteId);
					if (
						expectedRepositoryUrl &&
						(site.repositoryUrl !== expectedRepositoryUrl ||
							site.sourceProvider !== "github" ||
							site.sourceAuthMode !== "connection")
					)
						throw new Error("The GitHub source changed. Start a new build.");
					if (publish && (!expectedRepositoryUrl || site.activeBuildId)) {
						throw new Error(
							"Automatic publication is available only for the first build of a GitHub site.",
						);
					}
					return queueBuild(ctx, { site, sourceBranch: site.branch, publish });
				},
			),
	);

	server.registerTool(
		"publish_docs_build",
		{
			title: "Publish Documentation Build",
			description:
				"Atomically make a completed build from the configured branch live. The site's access mode continues to enforce either public or organization-only delivery.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					buildId: z.string().uuid(),
				}),
			),
			annotations: { destructiveHint: true, openWorldHint: true },
		},
		async ({ siteId, buildId }: { siteId: string; buildId: string }) =>
			runTool(ctx, "publish_docs_build", async () => {
				const site = await ownedSite(ctx, siteId);
				const build = await getBuild(ctx.env, buildId);
				if (
					!build ||
					build.siteId !== site.id ||
					build.sourceBranch !== site.branch ||
					build.proposalId
				) {
					throw new Error(
						"Only a completed preview from the configured branch can be published",
					);
				}
				const activated = await activateBuild(ctx.env, {
					buildId,
					orgSlug: ctx.orgSlug,
					siteId,
					action: "publish",
					actor: ctx.actor,
				});
				return publicationReceipt(ctx.env, activated);
			}),
	);

	server.registerTool(
		"rollback_docs_build",
		{
			title: "Roll Back Documentation Build",
			description:
				"Atomically restore a previous successful immutable build without rebuilding it.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					buildId: z.string().uuid(),
				}),
			),
			annotations: { destructiveHint: true, openWorldHint: true },
		},
		async ({ siteId, buildId }: { siteId: string; buildId: string }) =>
			runTool(ctx, "rollback_docs_build", async () => {
				const site = await ownedSite(ctx, siteId);
				const build = await getBuild(ctx.env, buildId);
				if (!build || build.siteId !== site.id) {
					throw new Error("Documentation build not found");
				}
				const activated = await activateBuild(ctx.env, {
					buildId,
					orgSlug: ctx.orgSlug,
					siteId,
					action: "rollback",
					actor: ctx.actor,
				});
				return publicationReceipt(ctx.env, activated);
			}),
	);

	server.registerTool(
		"list_docs_builds",
		{
			title: "List Documentation Builds",
			description: "List recent previews and builds for a site.",
			inputSchema: schema(z.object({ siteId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ siteId }: { siteId: string }) =>
			runTool(ctx, "list_docs_builds", async () => {
				await ownedSite(ctx, siteId);
				return { builds: await listBuilds(ctx.env, siteId) };
			}),
	);

	server.registerTool(
		"get_docs_build",
		{
			title: "Get Documentation Build",
			description:
				"Get preview phase, source revision, failure details, and any pages named by their first heading because their header has no title.",
			inputSchema: schema(z.object({ buildId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ buildId }: { buildId: string }) =>
			runTool(ctx, "get_docs_build", async () => {
				const build = await getBuild(ctx.env, buildId);
				if (!build) throw new Error("Documentation build not found");
				await ownedSite(ctx, build.siteId);
				const pagesTitledFromHeading = build.manifestKey
					? await getBuildPagesTitledFromHeading(
							ctx.env.DOCS_BUILDS,
							build.manifestKey,
						)
					: [];
				return pagesTitledFromHeading.length
					? { build, pagesTitledFromHeading }
					: { build };
			}),
	);

	server.registerTool(
		"get_docs_preview_link",
		{
			title: "Create Documentation Preview Link",
			description:
				"Create a short-lived browser link for one completed private preview build.",
			inputSchema: schema(z.object({ buildId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ buildId }: { buildId: string }) =>
			runTool(ctx, "get_docs_preview_link", async () => {
				const build = await getBuild(ctx.env, buildId);
				if (build?.status !== "complete") {
					throw new Error("Documentation preview is not ready");
				}
				await ownedSite(ctx, build.siteId);
				return createPreviewAccess({
					buildId,
					env: ctx.env,
					orgSlug: ctx.orgSlug,
				});
			}),
	);

	server.registerTool(
		"list_docs_releases",
		{
			title: "List Documentation Releases",
			description: "List the immutable publish and rollback ledger for a site.",
			inputSchema: schema(z.object({ siteId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ siteId }: { siteId: string }) =>
			runTool(ctx, "list_docs_releases", async () => {
				await ownedSite(ctx, siteId);
				return { releases: await listReleases(ctx.env, siteId) };
			}),
	);
}
