import type { McpServer } from "@tedix/mcp-shared/server";
import type { SiteBuilderToolContext } from "./tools-shared";
import { registerThemeArtifactCommitTools } from "./tools-theme-artifact-commit";
import {
	registerThemeArtifactProvisionTool,
	registerThemeArtifactSeedTools,
} from "./tools-theme-artifact-seed";
import { registerThemeArtifactSourceTools } from "./tools-theme-artifact-source";

export function registerThemeArtifactTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	registerThemeArtifactProvisionTool(server, ctx);
	registerThemeArtifactSourceTools(server, ctx);
	registerThemeArtifactCommitTools(server, ctx);
	registerThemeArtifactSeedTools(server, ctx);
}
