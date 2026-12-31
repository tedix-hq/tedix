import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { CMS_DEPLOY_JOB_ID_RE } from "./deploy-admission";
import { themeReleaseSchema } from "./theme-release";
import { registerThemeBuildTools } from "./tools-deploy-build";
import { registerThemeCandidateTools } from "./tools-deploy-candidate";
import { registerPublicRouteTools } from "./tools-deploy-routes";
import {
	schema,
	readThemeDeployHumanAuthority,
	requirePlatformAdminForOrg,
	type SiteBuilderToolContext,
} from "./tools-shared";

export function registerDeployTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	registerThemeBuildTools(server, ctx);
	registerThemeCandidateTools(server, ctx);

	server.registerTool(
		"theme_deploy",
		{
			title: "Deploy Theme to Live CMS",
			description:
				"Activate candidateId without rebuilding its staged bundle, or kick off an async deploy of the current theme to {slug}.cms.tedix.dev. Activation requires the existing human-approved exact call. " +
				"Returns immediately with a jobId. The deploy runs in a Cloudflare Workflow: " +
				"build → snapshot → dispatch upload → version finalize, with per-step retries. " +
				"Poll theme_deploy_status with the jobId to see progress and the final URL. " +
				"Pass sourceCommit to build the editable theme from that commit of the tenant's Artifacts theme repo " +
				"(a private build workspace preserves authoring drafts, and the bundle records the commit); " +
				"without it the builder's current workspace is built only when no prior Artifacts-backed bundle exists. " +
				"A new site nobody has edited builds its own starter template. " +
				"Once a deploy without sourceCommit is healthy, its theme is saved to that repo and later deploys need sourceCommit.",
			inputSchema: schema(
				z.object({
					candidateId: z
						.string()
						.regex(CMS_DEPLOY_JOB_ID_RE)
						.optional()
						.describe(
							"Exact staged candidate to activate; omit sourceCommit. Keeps the candidate\'s original predecessor check.",
						),
					summary: z
						.string()
						.optional()
						.describe("Brief description of the changes (for version history)"),
					sourceCommit: z
						.string()
						.regex(/^[a-f0-9]{40}$/)
						.optional()
						.describe(
							"Full 40-character commit in the tenant's cms-theme-{slug} Artifacts repo to build and record as the bundle source.",
						),
				}),
			),
			annotations: { destructiveHint: true },
		},
		async (args: any) => {
			const guard = requirePlatformAdminForOrg(ctx, ctx.orgSlug, "deploy");
			if (guard) return guard;
			const { jobId } = await ctx.startDeploy(
				ctx.orgSlug,
				args.summary,
				args.sourceCommit,
				{ candidateId: args.candidateId },
			);
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(
							{
								status: "queued",
								jobId,
								summary: args.summary,
								hint: "Call theme_deploy_status with this jobId to check progress. Builds typically finish within 60-120s.",
							},
							null,
							2,
						),
					},
				],
			};
		},
	);

	server.registerTool(
		"theme_deploy_status",
		{
			title: "Get Theme Deploy Status",
			description:
				"Check the status of a deploy started with theme_deploy. " +
				"Returns one of: queued, running, complete, failed. Includes the latest " +
				"workflow phase plus recent phase history (preflight, build-and-snapshot, " +
				"publish-bundle, health-check). On 'complete' the response includes the deployed version and live URL. " +
				"Every response carries a read-only humanAuthority object ({ state: active | stale | none, markerEtag, activeEtag, hint }) " +
				"describing whether the site's human assertion marker matches the currently active bundle; a deploy activates a new bundle, " +
				"so 'stale' means human cms_* OAuth calls fail until a Tedix platform admin runs get_human_auth_activation then set_human_auth_activation. " +
				"While the job is still running it reports the currently active bundle.",
			inputSchema: schema(
				z.object({
					jobId: z
						.string()
						.regex(CMS_DEPLOY_JOB_ID_RE)
						.describe("Job ID returned from theme_deploy"),
				}),
			),
			outputSchema: schema(
				z
					.object({
						status: z.enum([
							"queued",
							"running",
							"complete",
							"failed",
							"errored",
							"terminated",
							"paused",
							"unknown",
						]),
						jobId: z.string(),
						output: z
							.object({
								version: z.number().int(),
								url: z.string(),
							})
							.optional(),
						error: z.string().optional(),
						phase: z.string().optional(),
						message: z.string().optional(),
						updatedAt: z.string().optional(),
						history: z
							.array(
								z.object({
									phase: z.string(),
									status: z.string(),
									message: z.string().optional(),
									timestamp: z.string(),
									details: z.record(z.string(), z.unknown()).optional(),
								}),
							)
							.optional(),
						details: z.record(z.string(), z.unknown()).optional(),
						humanAuthority: z.object({
							state: z.enum(["active", "stale", "none"]),
							markerEtag: z.string().nullable(),
							activeEtag: z.string().nullable(),
							hint: z.string().optional(),
						}),
					})
					.passthrough(),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: any) => {
			const [status, humanAuthority] = await Promise.all([
				ctx.getDeployStatus(args.jobId),
				readThemeDeployHumanAuthority(ctx.db, ctx.orgSlug),
			]);
			const output = { ...status, humanAuthority };
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
				isError:
					status.status === "failed" || status.status === "errored"
						? (true as const)
						: undefined,
			};
		},
	);

	registerPublicRouteTools(server, ctx);

	server.registerTool(
		"theme_list_versions",
		{
			title: "List Theme Versions",
			description:
				"List all deployed theme versions with active status, source identity, release inputs, supported block versions, timestamps, and summaries. " +
				"Use a version number with theme_rollback to restore a previous theme.",
			inputSchema: schema(z.object({})),
			outputSchema: schema(
				z
					.object({
						versions: z.array(
							z.object({
								version: z.number().int(),
								active: z.boolean(),
								deployedAt: z.string(),
								promptSummary: z.string().nullable(),
								release: themeReleaseSchema.nullable().optional(),
								sourceRevision: z
									.discriminatedUnion("kind", [
										z.object({
											kind: z.literal("artifacts_commit"),
											value: z.string().regex(/^[a-f0-9]{40}$/),
										}),
										z.object({
											kind: z.literal("editable_source_digest"),
											value: z.string().regex(/^[a-f0-9]{64}$/),
										}),
									])
									.nullable(),
							}),
						),
					})
					.passthrough(),
			),
			annotations: { readOnlyHint: true },
		},
		async () => {
			const guard = requirePlatformAdminForOrg(
				ctx,
				ctx.orgSlug,
				"list versions for",
			);
			if (guard) return guard;
			const versions = await ctx.listVersions(ctx.orgSlug);
			const output = { versions };
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"theme_rollback",
		{
			title: "Rollback Theme",
			description:
				"Restore a previous theme version to the live CMS. " +
				"Use theme_list_versions to see available versions.",
			inputSchema: schema(
				z.object({
					version: z
						.number()
						.int()
						.positive()
						.describe("Version number to restore"),
				}),
			),
			annotations: { destructiveHint: true },
		},
		async (args: any) => {
			const guard = requirePlatformAdminForOrg(ctx, ctx.orgSlug, "rollback");
			if (guard) return guard;
			const { url } = await ctx.rollback(ctx.orgSlug, args.version);
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(
							{ status: "rolled_back", version: args.version, url },
							null,
							2,
						),
					},
				],
			};
		},
	);
}
