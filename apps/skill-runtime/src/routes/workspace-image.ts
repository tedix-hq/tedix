import { WorkspaceImageGenerationSchema } from "@tedix/api-contract/schemas/workspace-image";
import type { Hono } from "hono";
import type { AppEnv } from "../control-requests";
import { WORKSPACE_IMAGE_PATH } from "../outbound-provider-image-handlers";
import { VIDEO_ASSET_IMPORT_ORIGIN } from "../outbound-proxy";
import type { SkillRuntimeExportFactories } from "../runner-context";
import { outboundProxyConfig } from "../workflow-runtime-compatibility";

export function registerWorkspaceImageRoutes(app: Hono<AppEnv>) {
	/**
	 * POST /workspace-image — one picture for a workspace chat turn. It runs
	 * through the same outbound proxy as skill media calls, so the
	 * organization's Providers decide who pays and the usage is recorded.
	 */
	app.post("/workspace-image", async (c) => {
		const parsed = WorkspaceImageGenerationSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success)
			return c.json(
				{ error: "invalid_request", message: parsed.error.message },
				400,
			);
		const { organizationId, runId, prompt, aspectRatio } = parsed.data;
		const { exports } = c.executionCtx as unknown as {
			exports: SkillRuntimeExportFactories;
		};
		return exports
			.OutboundProxy({
				props: { ...outboundProxyConfig(c.env), organizationId, runId },
			})
			.fetch(`${VIDEO_ASSET_IMPORT_ORIGIN}${WORKSPACE_IMAGE_PATH}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ prompt, aspectRatio }),
			});
	});
}
