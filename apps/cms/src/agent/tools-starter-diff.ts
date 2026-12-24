import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	listStarterChanges,
	listStarterCommits,
	resolveStarterBaseline,
} from "./starter-source";
import { schema, type SiteBuilderToolContext } from "./tools-shared";
import { commitSha, starterRepos, trimChangeset } from "./tools-starter-repos";

export function registerStarterDiff(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"theme_starter_diff",
		{
			title: "Diff Starter Template Updates",
			description:
				"List editable-file changes the site's starter template shipped since the commit " +
				"the site last recorded (src/theme-source.json starterCommit, or the oldest starter " +
				"commit matching the site's theme-release.json upstreamStarterRevision). Each change " +
				"is marked clean (site file still matches the old starter, safe to overwrite), " +
				"current (site already has the new content), or conflict (site edited the file). " +
				"Read-only for the site; it may create or advance the shared cms-starter-* repo " +
				"so the diff covers the newest bundled template snapshot.",
			inputSchema: schema(
				z.object({
					fromCommit: commitSha
						.optional()
						.describe(
							"Override the baseline starter commit (40-hex). Use a commit listed in recentStarterCommits when no baseline resolves.",
						),
				}),
			),
			outputSchema: schema(
				z
					.object({
						status: z.enum(["ok", "no_baseline"]),
						templateSlug: z.string(),
						starterRepo: z.string(),
						baseline: z
							.object({
								commit: z.string(),
								via: z.enum(["explicit", "theme_source", "upstream_revision"]),
							})
							.nullable(),
						toCommit: z.string().nullable(),
						counts: z
							.object({
								clean: z.number().int(),
								conflict: z.number().int(),
								current: z.number().int(),
							})
							.nullable(),
						changes: z.array(
							z.object({
								path: z.string(),
								kind: z.enum(["added", "modified", "deleted"]),
								status: z.enum(["clean", "conflict", "current"]),
								baseHash: z.string().nullable(),
								headHash: z.string().nullable(),
								siteHash: z.string().nullable(),
							}),
						),
						truncated: z.boolean(),
						recentStarterCommits: z.array(z.unknown()),
						message: z.string().optional(),
					})
					.passthrough(),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { fromCommit?: string }) => {
			try {
				const repos = await starterRepos(ctx);
				const baseline = await resolveStarterBaseline({
					siteRepo: repos.siteRepo,
					siteHead: repos.siteHead,
					starterRepo: repos.starterRepo,
					templateSlug: repos.templateSlug,
					fromCommit: args.fromCommit,
				});
				const recentStarterCommits = await listStarterCommits(
					repos.starterRepo,
					5,
				);
				if (!baseline) {
					const output = {
						status: "no_baseline" as const,
						templateSlug: repos.templateSlug,
						starterRepo: `cms-starter-${repos.templateSlug}`,
						baseline: null,
						toCommit: repos.starterHead,
						counts: null,
						changes: [],
						truncated: false,
						recentStarterCommits,
						message:
							"No recorded starter commit and no theme-release.json upstreamStarterRevision match. " +
							"Pass fromCommit with one of recentStarterCommits to diff against a chosen baseline.",
					};
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify(output, null, 2),
							},
						],
						structuredContent: output,
					};
				}
				const changeset = trimChangeset(
					await listStarterChanges({
						siteRepo: repos.siteRepo,
						siteHead: repos.siteHead,
						starterRepo: repos.starterRepo,
						fromCommit: baseline.commit,
						toCommit: repos.starterHead,
						templateSlug: repos.templateSlug,
					}),
				);
				const { changes, counts, ...rest } = changeset;
				const output = {
					status: "ok" as const,
					templateSlug: repos.templateSlug,
					starterRepo: `cms-starter-${repos.templateSlug}`,
					baseline,
					...rest,
					counts,
					changes,
					recentStarterCommits,
				};
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(output, null, 2),
						},
					],
					structuredContent: output,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text" as const, text: `[ERROR] ${msg}` }],
					isError: true as const,
				};
			}
		},
	);
}
