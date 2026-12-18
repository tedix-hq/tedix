import { createBuild, updateBuildProgress } from "./registry";
import { docsSourceAuthPath, getDocsSandbox } from "./sandbox";
import { gitProviderAuthorization, shellQuote } from "./source";
import type { DocsToolContext } from "./tool-context";
import type { DocsSite } from "./types";

export async function queueBuild(
	ctx: DocsToolContext,
	input: {
		site: DocsSite;
		sourceBranch: string;
		proposalId?: string | null;
		publish?: boolean;
	},
) {
	let authorization: string | null = null;
	if (input.site.sourceAuthMode === "connection") {
		authorization = ctx.providerAuthorization
			? gitProviderAuthorization(
					input.site.sourceProvider,
					ctx.providerAuthorization,
				)
			: null;
		if (
			!authorization ||
			authorization.length > 4096 ||
			!/^[A-Za-z][A-Za-z0-9_-]* [^\r\n]+$/.test(authorization)
		) {
			throw new Error(
				"Private source build requires a governed tenant connection",
			);
		}
	}
	const build = await createBuild(ctx.env, {
		siteId: input.site.id,
		sourceBranch: input.sourceBranch,
		proposalId: input.proposalId,
		requestedBy: ctx.actor,
	});
	const tokenPath = docsSourceAuthPath(build.id);
	const sandbox = getDocsSandbox(ctx.env, build.id);
	let workflow: { id: string };
	try {
		if (authorization) {
			await sandbox.writeFile(tokenPath, authorization);
			const protectedFile = await (
				await sandbox.exec([
					"bash",
					"-lc",
					`chmod 600 ${shellQuote(tokenPath)}`,
				])
			).output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 });
			if (
				protectedFile.exitCode !== 0 ||
				protectedFile.timedOut ||
				protectedFile.signal !== undefined ||
				protectedFile.truncated
			) {
				throw new Error("Unable to protect private source credential");
			}
		}
		workflow = await ctx.env.DOCS_BUILD_WORKFLOW.create({
			id: build.id,
			params: {
				siteId: input.site.id,
				buildId: build.id,
				...(input.publish && { publish: true }),
				...(authorization && {
					credentialSource: {
						provider: input.site.sourceProvider,
						repositoryUrl: input.site.repositoryUrl,
					},
				}),
			},
		});
	} catch (error) {
		if (authorization) {
			await (
				await sandbox.exec(["bash", "-lc", `rm -f ${shellQuote(tokenPath)}`])
			)
				.output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 })
				.catch(() => undefined);
		}
		await updateBuildProgress(ctx.env, build.id, {
			status: "failed",
			phase: "failed",
			error: (error instanceof Error ? error.message : String(error)).slice(
				0,
				4000,
			),
		}).catch(() => undefined);
		throw error;
	}
	return {
		build,
		previewPath: `/preview/${build.id}/?org=${encodeURIComponent(ctx.orgSlug)}`,
		workflowId: workflow.id,
	};
}
