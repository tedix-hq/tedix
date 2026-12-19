import type { McpServer } from "@tedix/mcp-shared/server";
import {
	signThemePreview,
	THEME_PREVIEW_PATH,
} from "@tedix/provisioning/cms-theme-candidate";
import {
	buildSurfaceUrl,
	platformDomainForEnvironment,
} from "@tedix/tenant-directory";
import * as z from "zod";
import { getActiveCmsSiteForPermit } from "./cms-restore-permit";
import { CMS_DEPLOY_JOB_ID_RE } from "./deploy-admission";
import { readThemeCandidate } from "./theme-candidate";
import { schema, type SiteBuilderToolContext } from "./tools-shared";

/** Registers staging and private preview of a theme candidate before activation. */
export function registerThemeCandidateTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"stage_theme",
		{
			title: "Stage Theme Candidate",
			description:
				"Build a pinned theme commit and retain its exact bundle for private preview without activating it. Poll theme_deploy_status, then get_theme_candidate. Activation is a separate human-approved theme_deploy call with candidateId.",
			inputSchema: schema(
				z.object({
					sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
					summary: z.string().optional(),
				}),
			),
			annotations: { destructiveHint: false },
			// A private, non-activated preview; activation is theme_deploy.
			_meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "tenant",
				},
			},
		},
		async (args: { sourceCommit: string; summary?: string }) => {
			const result = await ctx.startDeploy(
				ctx.orgSlug,
				args.summary,
				args.sourceCommit,
				{ stageOnly: true },
			);
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							...result,
							candidateId: result.jobId,
							status: "queued",
						}),
					},
				],
			};
		},
	);
	server.registerTool(
		"get_theme_candidate",
		{
			title: "Get Theme Candidate Preview",
			description:
				"Read a staged candidate and return a signed private preview URL valid for up to one hour. Candidates expire after 24 hours. Preview uses published content read-only. To activate, request the exact human-approved theme_deploy({candidateId}) call.",
			inputSchema: schema(
				z.object({ candidateId: z.string().regex(CMS_DEPLOY_JOB_ID_RE) }),
			),
			annotations: { readOnlyHint: true, destructiveHint: false },
		},
		async (args: { candidateId: string }) => {
			const candidate = await readThemeCandidate(
				ctx.bundlesBucket,
				ctx.orgSlug,
				args.candidateId,
			);
			const site = await getActiveCmsSiteForPermit(ctx.db, ctx.orgSlug);
			if (
				site.siteId !== candidate.siteId ||
				site.restoreEpoch !== candidate.restoreEpoch
			)
				throw new Error("Candidate site identity changed");
			const token = await signThemePreview(ctx.internalAuthToken, candidate);
			const origin = buildSurfaceUrl("cms", ctx.orgSlug, {
				platformDomain: platformDomainForEnvironment(
					ctx.environment || "production",
				),
			});
			if (!origin) throw new Error("CMS preview origin unavailable");
			const versions = await ctx.listVersions(ctx.orgSlug);
			const activeVersion = versions.find((v) => v.active)?.version ?? null;
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							...candidate,
							status: activeVersion === candidate.version ? "active" : "staged",
							predecessorMatches:
								activeVersion === candidate.expectedActiveVersion,
							previewUrl: `${origin}${THEME_PREVIEW_PATH}${candidate.id}/${token}/`,
							previewExpiresAt: new Date(
								Number(token.split(".")[0]),
							).toISOString(),
						}),
					},
				],
			};
		},
	);
}
