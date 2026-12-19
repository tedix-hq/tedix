import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	themeArtifactRemote,
	themeArtifactRepoName,
} from "./theme-artifact-repo";
import {
	cancelThemeArtifactRepoSeed,
	readThemeArtifactRepoSeedStatus,
	startThemeArtifactRepoSeed,
} from "./theme-artifacts";
import {
	cmsThemeArtifactSeedStatusKey,
	forbidden,
	schema,
	themeArtifactSeedOutput,
	updateStoredJobReceipt,
	withSandboxTimeout,
	type SiteBuilderToolContext,
	type ThemeArtifactSeedOutput,
} from "./tools-shared";

export function registerThemeArtifactProvisionTool(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"provision_theme_artifact_repo",
		{
			title: "Provision Theme Artifact Repo",
			description:
				"Create or read the tenant's Cloudflare Artifacts Git repo and mint a short-lived Git token for editable theme source handoff. " +
				"Handing out a token asks a person. To only read the source, use read_theme_artifact_head, read_theme_artifact_file, read_theme_artifact_log and read_theme_artifact_diff instead; they need no token and no approval. " +
				"The repo is for agent/operator authoring and review; site styling ships through stage_theme and theme_deploy. " +
				"Pass seedFromSandbox:true with scope:'write' to start a pollable seed job that pushes the current sandbox theme source into the repo.",
			inputSchema: schema(
				z.object({
					scope: z
						.enum(["read", "write"])
						.optional()
						.describe("Token scope. Default read."),
					ttlSeconds: z
						.number()
						.int()
						.min(60)
						.max(3600)
						.optional()
						.describe("Short-lived Git token TTL. Default 1800 seconds."),
					seedFromSandbox: z
						.boolean()
						.optional()
						.describe(
							"Start a background seed job that pushes the current /workspace theme source into the Artifacts repo. Requires scope:'write'. Defaults to false.",
						),
					forceSeed: z
						.boolean()
						.optional()
						.describe(
							"Overwrite the target branch when seedFromSandbox is true and the repo already has that branch. Defaults to false.",
						),
				}),
			),
			outputSchema: schema(
				z
					.object({
						orgSlug: z.string(),
						repoName: z.string(),
						remote: z.string(),
						defaultBranch: z.string().optional(),
						scope: z.enum(["read", "write"]),
						token: z.string().optional(),
						expiresAt: z.union([z.string(), z.number()]).optional(),
						created: z.boolean(),
						seedJob: z
							.object({
								jobId: z.string(),
								status: z.enum([
									"running",
									"complete",
									"failed",
									"timeout",
									"cancelled",
								]),
								running: z.boolean(),
								startedAt: z.string().nullable(),
								durationMs: z.number().int().nullable(),
								seed: z.record(z.string(), z.unknown()).nullable(),
								message: z.string(),
							})
							.passthrough()
							.optional(),
					})
					.passthrough(),
			),
		},
		async (args: {
			forceSeed?: boolean;
			scope?: "read" | "write";
			seedFromSandbox?: boolean;
			ttlSeconds?: number;
		}) => {
			if (!ctx.artifacts) {
				return {
					content: [
						{
							type: "text" as const,
							text: "[ERROR] CMS Artifacts binding is not configured.",
						},
					],
					isError: true as const,
				};
			}

			const repoName = themeArtifactRepoName(ctx.orgSlug);
			const scope = args.scope ?? "read";
			const ttlSeconds = args.ttlSeconds ?? 1800;
			if (args.seedFromSandbox && scope !== "write") {
				return forbidden(
					"seedFromSandbox pushes theme source to Git; request scope:'write' so the short-lived token can push.",
				);
			}
			let created = false;
			let repo: ArtifactsRepo;
			try {
				repo = await ctx.artifacts.get(repoName);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!/not.?found|NOT_FOUND|404/i.test(message)) throw error;
				await ctx.artifacts.create(repoName, {
					description: `CMS theme source for ${ctx.orgSlug}`,
					readOnly: false,
					setDefaultBranch: "main",
				});
				repo = await ctx.artifacts.get(repoName);
				created = true;
			}

			const tokenResult = await repo.createToken(scope, ttlSeconds);
			const remote = themeArtifactRemote(
				ctx.artifactsAccountId,
				ctx.orgSlug,
				ctx.artifactsNamespace,
			);
			const defaultBranch = "main";
			const plaintext = await tokenResult.plaintext;
			const expiresAt = await tokenResult.expiresAt;
			const seedLaunch = args.seedFromSandbox
				? await withSandboxTimeout(
						ctx,
						"provision_theme_artifact_repo seedFromSandbox launch",
						startThemeArtifactRepoSeed(ctx, {
							branch: defaultBranch,
							forceSeed: args.forceSeed === true,
							remote,
							token: plaintext,
						}),
					)
				: undefined;
			let seedJob = seedLaunch
				? themeArtifactSeedOutput({
						jobId: seedLaunch.jobId,
						status: "running",
						exitCode: null,
						running: true,
						startedAt: seedLaunch.startedAt,
						durationMs: 0,
						seed: null,
						stdoutTail: "",
						stderrTail: "",
						logTail: "",
						message:
							"CMS theme artifact seed started; poll theme_artifact_seed_status with this jobId.",
					})
				: undefined;
			if (seedJob) {
				const initial = seedJob;
				seedJob = await updateStoredJobReceipt(
					ctx.storage,
					cmsThemeArtifactSeedStatusKey(ctx.orgSlug, initial.jobId),
					async () => initial,
				);
			}

			const output = {
				orgSlug: ctx.orgSlug,
				repoName,
				remote,
				defaultBranch,
				scope,
				token: plaintext,
				expiresAt,
				created,
				seedJob,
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

export function registerThemeArtifactSeedTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"theme_artifact_seed_status",
		{
			title: "Check Theme Artifact Seed Status",
			description:
				"Check a source-handoff seed job started by provision_theme_artifact_repo. " +
				"Uses short Sandbox process probes and returns the latest Git push result/log tails.",
			inputSchema: schema(
				z.object({
					jobId: z
						.string()
						.regex(/^[a-zA-Z0-9._-]{1,96}$/)
						.describe(
							"Seed job ID returned by provision_theme_artifact_repo.seedJob.jobId.",
						),
				}),
			),
			outputSchema: schema(
				z.object({
					jobId: z.string(),
					status: z.enum([
						"running",
						"complete",
						"failed",
						"timeout",
						"cancelled",
					]),
					exitCode: z.number().int().nullable(),
					running: z.boolean(),
					startedAt: z.string().nullable(),
					durationMs: z.number().int().nullable(),
					seed: z.record(z.string(), z.unknown()).nullable(),
					stdoutTail: z.string(),
					stderrTail: z.string(),
					logTail: z.string(),
					message: z.string(),
				}),
			),
			annotations: { readOnlyHint: true },
		},
		async (args: { jobId: string }) => {
			const output = await updateStoredJobReceipt<ThemeArtifactSeedOutput>(
				ctx.storage,
				cmsThemeArtifactSeedStatusKey(ctx.orgSlug, args.jobId),
				async () =>
					themeArtifactSeedOutput(
						await readThemeArtifactRepoSeedStatus(ctx.sandbox, args.jobId),
					),
			);
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
				isError:
					output.status === "failed" || output.status === "timeout"
						? (true as const)
						: undefined,
			};
		},
	);

	server.registerTool(
		"theme_artifact_seed_cancel",
		{
			title: "Cancel Theme Artifact Seed",
			description:
				"Cancel a running source-handoff seed job started by provision_theme_artifact_repo.",
			inputSchema: schema(
				z.object({
					jobId: z
						.string()
						.regex(/^[a-zA-Z0-9._-]{1,96}$/)
						.describe(
							"Seed job ID returned by provision_theme_artifact_repo.seedJob.jobId.",
						),
				}),
			),
			outputSchema: schema(
				z.object({
					jobId: z.string(),
					status: z.enum([
						"running",
						"complete",
						"failed",
						"timeout",
						"cancelled",
					]),
					exitCode: z.number().int().nullable(),
					running: z.boolean(),
					startedAt: z.string().nullable(),
					durationMs: z.number().int().nullable(),
					seed: z.record(z.string(), z.unknown()).nullable(),
					stdoutTail: z.string(),
					stderrTail: z.string(),
					logTail: z.string(),
					message: z.string(),
					cancelled: z.boolean(),
					previousStatus: z.string().nullable(),
				}),
			),
			annotations: { destructiveHint: true },
		},
		async (args: { jobId: string }) => {
			let cancellation:
				| { cancelled: boolean; previousStatus: string | null }
				| undefined;
			const receipt = await updateStoredJobReceipt<ThemeArtifactSeedOutput>(
				ctx.storage,
				cmsThemeArtifactSeedStatusKey(ctx.orgSlug, args.jobId),
				async () => {
					const snapshot = await cancelThemeArtifactRepoSeed(
						ctx.sandbox,
						args.jobId,
					);
					cancellation = snapshot;
					return themeArtifactSeedOutput(snapshot);
				},
			);
			const output = {
				...receipt,
				cancelled:
					receipt.status === "cancelled" && (cancellation?.cancelled ?? false),
				previousStatus: cancellation?.previousStatus ?? receipt.status,
			};
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(output, null, 2) },
				],
				structuredContent: output,
				isError:
					output.status === "failed" || output.status === "timeout"
						? (true as const)
						: undefined,
			};
		},
	);
}
