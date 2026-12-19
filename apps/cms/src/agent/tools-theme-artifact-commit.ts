import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { isPathEditable } from "./constraints";
import {
	commitThemeArtifactFiles,
	type ThemeArtifactFileChange,
} from "./theme-artifact-commit";
import {
	themeArtifactRemote,
	themeArtifactRepoName,
} from "./theme-artifact-repo";
import {
	isIsolatedThemeArtifactCommit,
	readThemeArtifactRepoCommitStatus,
	themeArtifactCommitSandbox,
} from "./theme-artifacts";
import { themeReleaseDeclarationSchema } from "./theme-release";
import {
	cmsThemeArtifactCommitStatusKey,
	forbidden,
	schema,
	themeArtifactSeedOutput,
	updateStoredJobReceipt,
	type SiteBuilderToolContext,
	type ThemeArtifactSeedOutput,
} from "./tools-shared";

export function registerThemeArtifactCommitTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"commit_theme_artifact_files",
		{
			title: "Commit Theme Files to Artifacts",
			description:
				"Commit complete editable Astro/CSS file contents to the tenant's existing Artifacts Git main branch. " +
				"Pass themeRelease as a structured declaration to write src/theme-release.json; use files: [] for a declaration-only migration. " +
				"Each file supplies either content (including an empty string) or delete: true to remove an editable regular file. Missing files are already deleted. " +
				"Successful commits report deletedPaths after exact-commit readback. Unrelated tree entries are preserved. " +
				"The server handles the short-lived Git token; no credential is returned. Pass the current full main commit as expectedHead. " +
				"Pass result.commit from a successful commit to theme_deploy.sourceCommit. The result can also be read using theme_artifact_commit_status. " +
				"A changed main branch is reported as a conflict; this tool never force-pushes or deploys.",
			inputSchema: schema(
				z.object({
					expectedHead: z.string().regex(/^[a-f0-9]{40}$/),
					message: z.string().min(1).max(200),
					themeRelease: themeReleaseDeclarationSchema.strict().optional(),
					files: z
						.array(
							z.union([
								z
									.object({
										path: z.string().min(1),
										content: z.string().max(256_000),
									})
									.strict(),
								z
									.object({ path: z.string().min(1), delete: z.literal(true) })
									.strict(),
							]),
						)
						.max(20),
				}),
			),
			// The tenant's own theme repo; never force-pushes, builds or deploys.
			annotations: { destructiveHint: false },
			_meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "tenant",
				},
			},
		},
		async (args: {
			expectedHead: string;
			message: string;
			files: ThemeArtifactFileChange[];
			themeRelease?: z.infer<typeof themeReleaseDeclarationSchema>;
		}) => {
			if (!ctx.artifacts)
				return forbidden("CMS Artifacts binding is not configured");
			if (!args.message.trim() || args.message.includes("\0"))
				return forbidden(
					"Theme commit message must be nonblank and contain no NUL",
				);
			const files = [...args.files];
			if (args.themeRelease) {
				const declaration = themeReleaseDeclarationSchema
					.strict()
					.safeParse(args.themeRelease);
				if (!declaration.success)
					return forbidden("Theme release declaration is invalid");
				files.push({
					path: "src/theme-release.json",
					content: `${JSON.stringify(declaration.data, null, "\t")}\n`,
				});
			}
			if (files.length < 1 || files.length > 20)
				return forbidden("Provide between 1 and 20 theme file changes");
			const paths = files.map((file) => file.path);
			if (
				new Set(paths).size !== paths.length ||
				paths.some((path) => !isPathEditable(path, ctx.templateSlug))
			) {
				return forbidden(
					"Every path must be unique and editable for this tenant template",
				);
			}
			if (
				paths.some(
					(path) =>
						!/^[a-zA-Z0-9._/\[\]-]+$/.test(path) ||
						path
							.split("/")
							.some(
								(segment) =>
									!segment ||
									segment === "." ||
									segment === ".." ||
									segment.toLowerCase() === ".git",
							),
				)
			) {
				return forbidden(
					"Theme artifact paths may contain only letters, numbers, dot, underscore, dash, slash, and brackets",
				);
			}
			const startedAt = Date.now();
			const jobId = `tac-${crypto.randomUUID()}`;
			using repo = await ctx.artifacts.get(themeArtifactRepoName(ctx.orgSlug));
			const result = await commitThemeArtifactFiles({
				...args,
				files,
				repo,
				remote: themeArtifactRemote(
					ctx.artifactsAccountId,
					ctx.orgSlug,
					ctx.artifactsNamespace,
				),
			});
			const receipt = await updateStoredJobReceipt(
				ctx.storage,
				cmsThemeArtifactCommitStatusKey(ctx.orgSlug, jobId),
				async () =>
					themeArtifactSeedOutput({
						jobId,
						status: "complete",
						exitCode: 0,
						running: false,
						startedAt,
						durationMs: Date.now() - startedAt,
						seed: { ...result, ok: true },
						stdoutTail: "",
						stderrTail: "",
						logTail: "",
						message: "CMS theme artifact commit complete",
					}),
			);
			const output = {
				jobId,
				status: receipt.status,
				message: receipt.message,
				result: receipt.seed,
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"theme_artifact_commit_status",
		{
			title: "Check Theme Artifact Commit Status",
			description:
				"Read the result of commit_theme_artifact_files. A complete result may report a conflict or unchanged files instead of a new commit.",
			inputSchema: schema(
				z.object({ jobId: z.string().regex(/^[a-zA-Z0-9._-]{1,96}$/) }),
			),
		},
		async (args: { jobId: string }) => {
			const receipt = await updateStoredJobReceipt<ThemeArtifactSeedOutput>(
				ctx.storage,
				cmsThemeArtifactCommitStatusKey(ctx.orgSlug, args.jobId),
				async (previous) => {
					if (
						isIsolatedThemeArtifactCommit(args.jobId) &&
						(!previous || previous.jobId !== args.jobId)
					)
						throw new Error("CMS artifact commit job receipt was not found");
					return themeArtifactSeedOutput(
						await readThemeArtifactRepoCommitStatus(
							themeArtifactCommitSandbox(ctx, args.jobId),
							args.jobId,
						),
					);
				},
			);
			const { seed, ...rest } = receipt;
			const output = { ...rest, result: seed };
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
			};
		},
	);
}
