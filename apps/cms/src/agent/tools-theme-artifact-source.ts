import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	readThemeArtifactDiff,
	readThemeArtifactLog,
} from "./artifact-source-history";
import {
	readThemeArtifactFile,
	readThemeArtifactHead,
} from "./artifact-source-read";
import {
	digestEditableThemeSource,
	materializeEditableThemeSource,
} from "./source-provenance";
import {
	themeArtifactRemote,
	themeArtifactRepoName,
} from "./theme-artifact-repo";
import {
	forbidden,
	schema,
	WORKSPACE,
	type SiteBuilderToolContext,
} from "./tools-shared";

export function registerThemeArtifactSourceTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"read_theme_artifact_head",
		{
			title: "Read Current Theme Artifact Branch",
			description:
				"Read the current main commit in this tenant's Artifacts theme repository without starting the Site Builder sandbox or creating credentials. Compare it with theme_list_versions before editing; commits ahead of the active version may contain unpublished work. This does not inspect or replace sandbox drafts.",
			inputSchema: schema(z.object({})),
			outputSchema: schema(
				z.object({
					branch: z.literal("main"),
					sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async () => {
			if (!ctx.artifacts)
				return forbidden("CMS Artifacts binding is not configured");
			const output = await readThemeArtifactHead({
				orgSlug: ctx.orgSlug,
				artifacts: ctx.artifacts,
			});
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"read_theme_artifact_file",
		{
			title: "Read Theme Artifact File",
			description:
				"Read editable text, package.json or bun.lock at an exact tenant theme commit, without a sandbox or new credentials. Package files are read-only. Decode contentBase64 for exact UTF-8 bytes; verify sizeBytes and sha256. The gateway may sanitize content.",
			inputSchema: schema(
				z.object({
					sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
					path: z.string().min(1),
				}),
			),
			outputSchema: schema(
				z.object({
					sourceCommit: z.string(),
					path: z.string(),
					content: z.string(),
					contentBase64: z.string(),
					sha256: z.string(),
					sizeBytes: z.number(),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { sourceCommit: string; path: string }) => {
			if (!ctx.artifacts) {
				return forbidden("CMS Artifacts binding is not configured");
			}
			const output = await readThemeArtifactFile({
				orgSlug: ctx.orgSlug,
				templateSlug: ctx.templateSlug,
				sourceCommit: args.sourceCommit,
				path: args.path,
				artifacts: ctx.artifacts,
			});
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"read_theme_artifact_log",
		{
			title: "Read Theme Artifact Commit Log",
			description:
				"List commits in this tenant's Artifacts theme repository (newest first along main, or from an exact commit): sourceCommit, message, author, authoredAt. Use it with theme_list_versions to see every commit a candidate carries beyond the live version, then read_theme_artifact_diff to inspect them. Read-only; needs no sandbox or credentials.",
			inputSchema: schema(
				z.object({
					limit: z.number().int().min(1).max(100).optional(),
					offset: z.number().int().min(0).optional(),
					ref: z
						.string()
						.regex(/^(main|[a-f0-9]{40})$/)
						.optional()
						.describe("main (default) or a full commit ID to walk back from."),
				}),
			),
			outputSchema: schema(
				z.object({
					ref: z.string(),
					commits: z.array(
						z.object({
							sourceCommit: z.string(),
							message: z.string(),
							author: z.string(),
							authoredAt: z.string(),
							parents: z.array(z.string()),
						}),
					),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { limit?: number; offset?: number; ref?: string }) => {
			if (!ctx.artifacts)
				return forbidden("CMS Artifacts binding is not configured");
			const output = await readThemeArtifactLog({
				orgSlug: ctx.orgSlug,
				artifacts: ctx.artifacts,
				...args,
			});
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"read_theme_artifact_diff",
		{
			title: "Read Theme Artifact Diff",
			description:
				"Show the changed files and a unified diff between two exact tenant theme commits, for example the live version's sourceCommit (from theme_list_versions) and a candidate's. Patches cover editable theme source, package.json and bun.lock; other changed paths are listed without a patch. Large or binary files and output past the size budget are listed with patchOmitted. Read-only; needs no sandbox or credentials.",
			inputSchema: schema(
				z.object({
					from: z.string().regex(/^[a-f0-9]{40}$/),
					to: z.string().regex(/^[a-f0-9]{40}$/),
				}),
			),
			outputSchema: schema(
				z.object({
					from: z.string(),
					to: z.string(),
					files: z.array(
						z.object({
							path: z.string(),
							status: z.enum(["added", "modified", "deleted"]),
							patch: z.string().optional(),
							patchOmitted: z
								.enum(["binary", "too_large", "budget", "not_readable"])
								.optional(),
						}),
					),
					truncated: z.boolean(),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { from: string; to: string }) => {
			if (!ctx.artifacts)
				return forbidden("CMS Artifacts binding is not configured");
			const output = await readThemeArtifactDiff({
				orgSlug: ctx.orgSlug,
				templateSlug: ctx.templateSlug,
				artifacts: ctx.artifacts,
				...args,
			});
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"checkout_theme_artifact_source",
		{
			title: "Check Out Theme Artifact Source",
			description:
				"Load the editable Astro/CSS files from one exact commit in this tenant's Artifacts theme repo into the disposable Site Builder sandbox. " +
				"Use theme_read_file after this to inspect and edit the current source. This replaces unsaved editable sandbox files but does not deploy or publish. Locked template files remain platform-owned. The read token stays server-side.",
			inputSchema: schema(
				z.object({
					sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
					confirmReplaceSandbox: z.literal(true),
				}),
			),
			annotations: { destructiveHint: true },
		},
		async (args: { sourceCommit: string; confirmReplaceSandbox: true }) => {
			if (!ctx.artifacts)
				return forbidden("CMS Artifacts binding is not configured");
			const repo = await ctx.artifacts.get(themeArtifactRepoName(ctx.orgSlug));
			const tokenResult = await repo.createToken("read", 600);
			await materializeEditableThemeSource(ctx.sandbox, {
				remote: themeArtifactRemote(
					ctx.artifactsAccountId,
					ctx.orgSlug,
					ctx.artifactsNamespace,
				),
				token: await tokenResult.plaintext,
				commit: args.sourceCommit,
				templateSlug: ctx.templateSlug,
			});
			const source = await digestEditableThemeSource(
				ctx.sandbox,
				ctx.templateSlug,
			);
			const output = {
				sourceCommit: args.sourceCommit,
				...source,
				sandboxPath: WORKSPACE,
			};
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
			};
		},
	);
}
