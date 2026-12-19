import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	cancelCmsSandboxBuild,
	readCmsSandboxBuildStatus,
	resolveCmsPrivacyBannerEnabled,
	startCmsSandboxBuild,
} from "./build-runner";
import { getCmsPublicBuildRoute } from "./storage";
import {
	schema,
	buildStatusOutput,
	type BuildStatusOutput,
	cmsBuildStatusKey,
	updateStoredJobReceipt,
	type SiteBuilderToolContext,
} from "./tools-shared";

const buildJobInputSchema = z.object({
	jobId: z
		.string()
		.regex(/^[a-zA-Z0-9._-]{1,128}$/)
		.describe("Build job ID returned by theme_build."),
});

const buildStatusSchema = z.object({
	jobId: z.string(),
	status: z.enum(["running", "complete", "failed", "timeout", "cancelled"]),
	exitCode: z.number().int().nullable(),
	running: z.boolean(),
	message: z.string(),
	startedAt: z.string().nullable(),
	durationMs: z.number().int().nullable(),
	successMarkerDetected: z.boolean(),
	logTail: z.string(),
	launchLog: z.string().optional(),
});

/** Registers the build-only check tools: theme_build, its status, and cancel. */
export function registerThemeBuildTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	server.registerTool(
		"theme_build",
		{
			title: "Build Theme",
			description:
				"Start a build-only check for the current theme without holding a long Sandbox control request open. " +
				"Returns a jobId immediately; poll theme_build_status until complete or failed.",
			inputSchema: schema(
				z.object({
					waitMs: z
						.number()
						.int()
						.min(0)
						.max(45_000)
						.optional()
						.describe(
							"Optional initial wait before returning status. Default 5000ms, max 45000ms.",
						),
				}),
			),
			outputSchema: schema(buildStatusSchema),
		},
		async (args: { waitMs?: number }) => {
			const privacyBannerEnabled = await resolveCmsPrivacyBannerEnabled(
				ctx.db,
				ctx.orgSlug,
			);
			const publicBuildRoute = await getCmsPublicBuildRoute(
				ctx.db,
				ctx.orgSlug,
			);
			if (!publicBuildRoute)
				throw new Error(
					`CMS site ${ctx.orgSlug} has no active public build route`,
				);
			const build = await startCmsSandboxBuild(ctx.sandbox, {
				orgSlug: ctx.orgSlug,
				privacyBannerEnabled,
				...publicBuildRoute,
			});
			let snapshot = await readCmsSandboxBuildStatus(ctx.sandbox, build.jobId);
			const waitMs = args.waitMs ?? 5000;
			const deadline = Date.now() + waitMs;
			while (snapshot.status === "running" && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 1000));
				snapshot = await readCmsSandboxBuildStatus(ctx.sandbox, build.jobId);
			}
			const output = await updateStoredJobReceipt(
				ctx.storage,
				cmsBuildStatusKey(ctx.orgSlug, snapshot.jobId),
				async () => buildStatusOutput(snapshot),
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
		"theme_build_status",
		{
			title: "Check Theme Build Status",
			description:
				"Check a build-only job started by theme_build. Uses short Sandbox control probes and returns the current log tail.",
			inputSchema: schema(buildJobInputSchema),
			outputSchema: schema(buildStatusSchema),
			annotations: { readOnlyHint: true },
		},
		async (args: { jobId: string }) => {
			const output = await updateStoredJobReceipt<BuildStatusOutput>(
				ctx.storage,
				cmsBuildStatusKey(ctx.orgSlug, args.jobId),
				async () =>
					buildStatusOutput(
						await readCmsSandboxBuildStatus(ctx.sandbox, args.jobId),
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
		"theme_build_cancel",
		{
			title: "Cancel Theme Build",
			description:
				"Cancel a running build-only job started by theme_build. Uses the Sandbox SDK process API for the build process instead of a shell fallback.",
			inputSchema: schema(buildJobInputSchema),
			outputSchema: schema(
				buildStatusSchema.extend({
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
			const receipt = await updateStoredJobReceipt<BuildStatusOutput>(
				ctx.storage,
				cmsBuildStatusKey(ctx.orgSlug, args.jobId),
				async () => {
					const snapshot = await cancelCmsSandboxBuild(ctx.sandbox, args.jobId);
					cancellation = snapshot;
					return buildStatusOutput(snapshot);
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
