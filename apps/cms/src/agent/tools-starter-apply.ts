import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	ARTIFACTS_ZERO_OID,
	commitRepoFiles,
	type ThemeArtifactFileChange,
} from "./theme-artifact-commit";
import { themeArtifactRemote } from "./theme-artifact-repo";
import { readThemeArtifactBlob } from "./theme-artifacts";
import {
	listStarterChanges,
	listStarterCommits,
	resolveStarterBaseline,
	themeSourceWithStarterCommit,
} from "./starter-source";
import { schema, type SiteBuilderToolContext } from "./tools-shared";
import { commitSha, starterRepos } from "./tools-starter-repos";

export function registerStarterApply(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"theme_starter_apply",
		{
			title: "Apply Starter Template Updates",
			description:
				"Commit clean starter-template updates (plus caller-resolved conflicts) to a " +
				"starter-update-* branch in the site's theme repo, record the new starter commit " +
				"in src/theme-source.json, and stage a preview candidate. Never publishes — " +
				"publishing stays on the normal stage, preview, publish flow. Conflicting files " +
				"must be resolved via resolutions[] ({path, content} or {path, delete:true}); " +
				"clean and current changes need no resolution.",
			inputSchema: schema(
				z.object({
					summary: z
						.string()
						.optional()
						.describe("Version-history note for the staged candidate"),
					fromCommit: commitSha
						.optional()
						.describe("Baseline starter commit override (40-hex)"),
					resolutions: z
						.array(
							z.object({
								path: z.string(),
								content: z
									.string()
									.optional()
									.describe("Full replacement file content"),
								delete: z
									.literal(true)
									.optional()
									.describe("Delete the file instead of writing content"),
							}),
						)
						.optional()
						.describe(
							"One entry per conflicting path from theme_starter_diff. Exactly one of content/delete per entry.",
						),
				}),
			),
			annotations: { destructiveHint: true },
			_meta: {
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "tenant",
				},
			},
		},
		async (args: {
			summary?: string;
			fromCommit?: string;
			resolutions?: Array<{
				path: string;
				content?: string;
				delete?: true;
			}>;
		}) => {
			try {
				const repos = await starterRepos(ctx);
				const baseline = await resolveStarterBaseline({
					siteRepo: repos.siteRepo,
					siteHead: repos.siteHead,
					starterRepo: repos.starterRepo,
					templateSlug: repos.templateSlug,
					fromCommit: args.fromCommit,
				});
				if (!baseline) {
					const recentStarterCommits = await listStarterCommits(
						repos.starterRepo,
						10,
					);
					throw new Error(
						`No starter baseline for ${ctx.orgSlug}. Call theme_starter_diff and re-run with fromCommit set to one of: ` +
							recentStarterCommits.map((c) => c.commit).join(", "),
					);
				}
				const changeset = await listStarterChanges({
					siteRepo: repos.siteRepo,
					siteHead: repos.siteHead,
					starterRepo: repos.starterRepo,
					fromCommit: baseline.commit,
					toCommit: repos.starterHead,
					templateSlug: repos.templateSlug,
				});
				const actionable = changeset.changes.filter(
					(change) => change.status !== "current",
				);
				const conflicts = actionable.filter(
					(change) => change.status === "conflict",
				);
				const conflictPaths = new Set(conflicts.map((c) => c.path));
				const resolutions = new Map<
					string,
					{ content?: string; delete?: true }
				>();
				for (const resolution of args.resolutions ?? []) {
					if (!conflictPaths.has(resolution.path)) {
						throw new Error(
							`Resolution for ${resolution.path} is not a conflicting starter change`,
						);
					}
					if (
						(resolution.content === undefined) ===
						(resolution.delete === undefined)
					) {
						throw new Error(
							`Resolution for ${resolution.path} needs exactly one of content or delete`,
						);
					}
					resolutions.set(resolution.path, resolution);
				}
				const unresolved = conflicts
					.map((c) => c.path)
					.filter((path) => !resolutions.has(path));
				if (unresolved.length > 0) {
					throw new Error(
						`Unresolved starter conflicts: ${unresolved.join(", ")}. ` +
							"Re-run theme_starter_diff and pass resolutions[] for each.",
					);
				}

				const files: ThemeArtifactFileChange[] = [];
				const applied: string[] = [];
				const resolved: string[] = [];
				for (const change of actionable) {
					const resolution = resolutions.get(change.path);
					if (resolution) {
						files.push(
							resolution.delete
								? { path: change.path, delete: true }
								: { path: change.path, content: resolution.content! },
						);
						resolved.push(change.path);
						continue;
					}
					if (change.headHash === null) {
						files.push({ path: change.path, delete: true });
					} else {
						const blob = await readThemeArtifactBlob(
							repos.starterRepo,
							change.headHash,
						);
						files.push({ path: change.path, content: blob.content });
					}
					applied.push(change.path);
				}
				// Record the starter commit the site now tracks, even when no
				// editable file changed (e.g. only locked files moved).
				files.push(
					await themeSourceWithStarterCommit(
						repos.siteRepo,
						repos.siteHead,
						repos.starterHead,
					),
				);

				const branch = `starter-update-${repos.starterHead.slice(0, 12)}`;
				const [branchCommit] = await repos.siteRepo.log({
					ref: branch,
					limit: 1,
				});
				const branchHead =
					branchCommit && /^[a-f0-9]{40}$/.test(branchCommit.hash)
						? branchCommit.hash
						: null;
				const baseCommit = branchHead ?? repos.siteHead;
				const result = await commitRepoFiles({
					repo: repos.siteRepo,
					remote: themeArtifactRemote(
						ctx.artifactsAccountId,
						ctx.orgSlug,
						ctx.artifactsNamespace,
					),
					ref: branch,
					baseCommit,
					expectedOldOid: branchHead ?? ARTIFACTS_ZERO_OID,
					files,
					message:
						args.summary ??
						`Apply ${repos.templateSlug} starter updates through ${repos.starterHead.slice(0, 12)}`,
				});
				if (!result.committed && "conflict" in result) {
					throw new Error(
						`Branch ${branch} moved during commit (remote head ${result.remoteHead ?? "unknown"}); retry theme_starter_apply`,
					);
				}
				const commit = result.committed ? result.commit : baseCommit;
				const unchanged = !result.committed && "unchanged" in result;
				const { jobId } = await ctx.startDeploy(
					ctx.orgSlug,
					args.summary ??
						`Starter updates for ${repos.templateSlug} (branch ${branch})`,
					commit,
					{ stageOnly: true },
				);
				const output = {
					status: "staged" as const,
					templateSlug: repos.templateSlug,
					branch,
					commit,
					candidateJobId: jobId,
					baseline: baseline.commit,
					toCommit: repos.starterHead,
					applied,
					resolved,
					skipped: changeset.changes.length - actionable.length,
					unchanged,
					hint: "Poll theme_deploy_status with candidateJobId; publish stays on the normal preview/publish flow.",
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
