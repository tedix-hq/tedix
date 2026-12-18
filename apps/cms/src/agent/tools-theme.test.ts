import { createMcpServer, type McpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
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

it("theme_delete_file times out when the sandbox never answers", async () => {
	type DeleteFile = (args: { path: string }) => Promise<unknown>;
	let deleteThemeFile: DeleteFile | undefined;
	const server = {
		registerTool: (name: string, _definition: unknown, call: DeleteFile) => {
			if (name === "theme_delete_file") deleteThemeFile = call;
		},
	} as unknown as McpServer;
	const deleteFile = vi.fn(() => new Promise<never>(() => {}));
	registerThemeTools(server, {
		orgSlug: "acme",
		templateSlug: "tedix",
		sandbox: { deleteFile },
	} as unknown as SiteBuilderToolContext);

	const path = "src/pages/custom.astro";
	vi.useFakeTimers();
	try {
		const result = expect(deleteThemeFile!({ path })).rejects.toThrow(
			/timed out .* during theme_delete_file src\/pages\/custom\.astro/,
		);
		await vi.runAllTimersAsync();
		await result;
		expect(deleteFile).toHaveBeenCalledWith(`/workspace/${path}`);
	} finally {
		vi.useRealTimers();
	}
});

it("validates batch size before writing and reports UTF-8 bytes for both write tools", async () => {
	const writeFile = vi.fn(async () => {});

	async function callTool(name: string, args: Record<string, unknown>) {
		const server = createMcpServer({ name: "cms", version: "0.1.0" });
		registerThemeTools(server, {
			orgSlug: "acme",
			templateSlug: "tedix",
			sandbox: { writeFile },
		} as unknown as SiteBuilderToolContext);
		const request = new Request("https://example.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const response = await mountMcp(server, request, { route: "/mcp" });
		const data = (await response.text())
			.split("\n")
			.find((line) => line.startsWith("data:"))!;
		const body = JSON.parse(data.slice("data:".length)) as { result: unknown };
		return body.result;
	}

	const files = Array.from({ length: 51 }, (_, index) => ({
		path: `src/pages/page-${index}.astro`,
		content: "é",
	}));
	for (const invalidFiles of [[], files]) {
		expect(
			await callTool("theme_write_files", { files: invalidFiles }),
		).toMatchObject({
			isError: true,
			structuredContent: { error: "input_validation_error" },
		});
	}
	expect(writeFile).not.toHaveBeenCalled();

	const file = files[0]!;
	const written = `Written ${file.path} (2 bytes)`;
	expect(await callTool("theme_write_file", file)).toMatchObject({
		content: [{ type: "text", text: written }],
	});
	const batch = files.slice(0, 50);
	expect(await callTool("theme_write_files", { files: batch })).toMatchObject({
		content: [
			{
				type: "text",
				text: batch.map(({ path }) => `Written ${path} (2 bytes)`).join("\n"),
			},
		],
	});
	expect(writeFile).toHaveBeenCalledTimes(51);
});
