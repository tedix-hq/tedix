import type { McpServer } from "@tedix/mcp-shared/server";
import { expect, it, vi } from "vite-plus/test";
import { registerThemeTools } from "./tools-theme";
import type { SiteBuilderToolContext } from "./tools-shared";

type ListFiles = (args: { cursor?: number; limit?: number }) => Promise<{
	structuredContent: { files: unknown[]; nextCursor: number | null };
}>;

it("theme_list_files hands callers the cursor that reaches the next page", async () => {
	let listFiles: ListFiles | undefined;
	const server = {
		registerTool: (name: string, _definition: unknown, call: ListFiles) => {
			if (name === "theme_list_files") listFiles = call;
		},
	} as unknown as McpServer;
	const listThemeFiles = vi.fn(async () => ({
		entries: [{ relativePath: "pages/page-100.astro", size: 1 }],
		nextCursor: 101,
	}));
	registerThemeTools(server, {
		orgSlug: "acme",
		templateSlug: "tedix",
		sandbox: { listThemeFiles },
	} as unknown as SiteBuilderToolContext);

	const page = await listFiles!({ cursor: 100, limit: 1 });

	expect(listThemeFiles).toHaveBeenCalledWith("/workspace/src", {
		cursor: 100,
		limit: 1,
	});
	expect(page.structuredContent).toEqual({
		files: [{ path: "src/pages/page-100.astro", size: 1, status: "editable" }],
		nextCursor: 101,
	});
});
