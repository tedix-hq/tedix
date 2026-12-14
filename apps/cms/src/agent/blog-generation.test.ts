import type { McpServer } from "@tedix/mcp-shared/server";
import { expect, it, vi } from "vite-plus/test";
import { registerBlogGenerationTool } from "./blog-generation";

it("generates a blog post through the site owner's admitted model", async () => {
	let generatePost!: (args: { keyword: string }) => Promise<unknown>;
	const server = {
		registerTool: (
			_name: string,
			_schema: unknown,
			handler: typeof generatePost,
		) => {
			generatePost = handler;
		},
	} as unknown as McpServer;
	const generateModel = vi.fn(async () => ({
		modality: "text" as const,
		model: "tenant-writer",
		text: JSON.stringify({
			title: "Green roofs",
			content: "## Planting choices",
		}),
	}));

	registerBlogGenerationTool(server, {
		cms: {
			orgSlug: "fictional-site",
			environment: "test",
			forwardedAuth: undefined,
			serviceApiKey: undefined,
			internalAuthToken: undefined,
		},
		generateModel,
	});
	const result = (await generatePost({ keyword: "rooftop gardens" })) as {
		content: Array<{ text: string }>;
	};
	expect(JSON.parse(result.content[0]!.text)).toMatchObject({
		slug: "green-roofs",
		content: "## Planting choices",
	});
	expect(generateModel).toHaveBeenCalledWith(
		expect.objectContaining({
			orgSlug: "fictional-site",
			modality: "text",
			prompt: expect.stringContaining("rooftop gardens"),
		}),
	);
});
