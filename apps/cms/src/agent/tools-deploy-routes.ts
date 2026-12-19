import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { getActiveCmsSiteForPermit } from "./cms-restore-permit";
import { CMS_DEPLOY_JOB_ID_RE } from "./deploy-admission";
import {
	type PublicCmsRouteExpectation,
	verifyPublicCmsRoutes,
} from "./public-route-verification";
import {
	buildCmsPublishReceipt,
	parseCmsPublishJobId,
} from "./publish-receipt";
import { getCmsPublicBuildRoute } from "./storage";
import {
	schema,
	defaultCmsRouteExpectations,
	requirePlatformAdminForOrg,
	type SiteBuilderToolContext,
} from "./tools-shared";

const routeExpectationsSchema = z
	.array(
		z.object({
			path: z.string(),
			expectedLang: z.string().optional(),
			expectedTitle: z.string().optional(),
			expectedTitleContains: z.string().optional(),
			forbiddenTitle: z.string().optional(),
		}),
	)
	.min(1)
	.max(8)
	.optional();

const routeResultSchema = z.object({
	path: z.string(),
	url: z.string(),
	status: z.number().int().nullable(),
	ok: z.boolean(),
	title: z.string().nullable(),
	h1: z.string().nullable(),
	canonical: z.string().nullable(),
	lang: z.string().nullable(),
	error: z.string().optional(),
});

/** Registers read-only public route checks and the verified publish receipt. */
export function registerPublicRouteTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"theme_verify_public_routes",
		{
			title: "Verify Public CMS Routes",
			description:
				"Check public HTML routes at this tenant's configured canonical site URL without a browser. " +
				"Reports status, title, H1, language, and canonical URL for each bounded relative route. " +
				"Tedix landing defaults to its home, localized pages, blog, and a published article; other sites default to home. " +
				"Pass routes to check additional pages or stronger title expectations. This is read-only and does not publish content.",
			inputSchema: schema(
				z.object({
					routes: routeExpectationsSchema,
				}),
			),
			outputSchema: schema(
				z.object({
					ok: z.boolean(),
					checkedAt: z.string(),
					origin: z.string(),
					routes: z.array(routeResultSchema),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { routes?: PublicCmsRouteExpectation[] }) => {
			const guard = requirePlatformAdminForOrg(
				ctx,
				ctx.orgSlug,
				"verify public routes for",
			);
			if (guard) return guard;
			const configured = await getCmsPublicBuildRoute(ctx.db, ctx.orgSlug);
			if (!configured?.publicSiteUrl) {
				throw new Error(
					`No active canonical public site URL for CMS tenant ${ctx.orgSlug}`,
				);
			}
			const output = await verifyPublicCmsRoutes({
				canonicalUrl: configured.publicSiteUrl,
				routes: args.routes ?? defaultCmsRouteExpectations(ctx.orgSlug),
			});
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"theme_publish_receipt",
		{
			title: "Read Verified Theme Publish Receipt",
			description:
				"For a theme_deploy job, combine its terminal outcome, the currently active bundle and source, and fresh canonical public-page checks. " +
				"ready is true only when the same deployed version is still active and the public routes match. " +
				"A completed job alone is not publication proof.",
			inputSchema: schema(
				z.object({
					jobId: z
						.string()
						.regex(CMS_DEPLOY_JOB_ID_RE)
						.describe("Job ID returned from theme_deploy"),
					expectedSourceCommit: z
						.string()
						.regex(/^[a-f0-9]{40}$/)
						.optional(),
					routes: routeExpectationsSchema,
				}),
			),
			outputSchema: schema(
				z.object({
					jobId: z.string(),
					status: z.string(),
					deployedVersion: z.number().int().nullable(),
					activeVersion: z.number().int().nullable(),
					sourceRevision: z
						.discriminatedUnion("kind", [
							z.object({
								kind: z.literal("artifacts_commit"),
								value: z.string(),
							}),
							z.object({
								kind: z.literal("editable_source_digest"),
								value: z.string(),
							}),
						])
						.nullable(),
					liveUrl: z.string().nullable(),
					routeHealth: z
						.object({
							ok: z.boolean(),
							checkedAt: z.string(),
							origin: z.string().optional(),
							routes: z.array(routeResultSchema),
						})
						.nullable(),
					ready: z.boolean(),
					issues: z.array(z.string()),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: {
			jobId: string;
			expectedSourceCommit?: string;
			routes?: PublicCmsRouteExpectation[];
		}) => {
			const guard = requirePlatformAdminForOrg(
				ctx,
				ctx.orgSlug,
				"read publish receipt for",
			);
			if (guard) return guard;
			const site = await getActiveCmsSiteForPermit(ctx.db, ctx.orgSlug);
			parseCmsPublishJobId(args.jobId, site.siteId, site.restoreEpoch);
			const deploy = await ctx.getDeployStatus(args.jobId);
			let routeHealth:
				| Awaited<ReturnType<typeof verifyPublicCmsRoutes>>
				| undefined;
			if (deploy.status === "complete") {
				try {
					const configured = await getCmsPublicBuildRoute(ctx.db, ctx.orgSlug);
					if (configured?.publicSiteUrl) {
						routeHealth = await verifyPublicCmsRoutes({
							canonicalUrl: configured.publicSiteUrl,
							routes: args.routes ?? defaultCmsRouteExpectations(ctx.orgSlug),
						});
					}
				} catch {
					// Missing/unsafe public route configuration fails the receipt closed.
				}
			}
			const versions = await ctx.listVersions(ctx.orgSlug);
			const output = buildCmsPublishReceipt({
				orgSlug: ctx.orgSlug,
				siteId: site.siteId,
				restoreEpoch: site.restoreEpoch,
				jobId: args.jobId,
				deploy,
				versions,
				expectedSourceCommit: args.expectedSourceCommit,
				routeHealth,
			});
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
			};
		},
	);
}
