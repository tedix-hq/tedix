import { QueryClient } from "@tanstack/react-query";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { documentBlocksToMarkdown } from "@/components/outputs-webmcp-documents";
import { buildOutputsWebMcpTools } from "@/components/outputs-webmcp-tools";
import { osApi } from "@/lib/api";
import type { ModelContextLike } from "@tedix/webmcp-core/model-context";
import {
	registerWebMcpScope,
	setModelContextResolverForTests,
	webMcpRegisteredToolNames,
} from "@tedix/webmcp-core/registry";

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: {
				list: vi.fn(),
				get: vi.fn(),
				revise: vi.fn(),
				patchDocument: vi.fn(),
				patchSlides: vi.fn(),
				setSheetRange: vi.fn(),
			},
		},
	},
}));

// The tools module imports the app QueryClient singleton for its hook wiring;
// mocking it keeps the whole route tree out of this unit test.
vi.mock("@/router", () => ({ osQueryClient: {} }));

const outputsApi = osApi.osWorkspaces.outputs as unknown as {
	revise: ReturnType<typeof vi.fn>;
	patchDocument: ReturnType<typeof vi.fn>;
	patchSlides: ReturnType<typeof vi.fn>;
	setSheetRange: ReturnType<typeof vi.fn>;
};

function tools() {
	const built = buildOutputsWebMcpTools({ queryClient: new QueryClient() });
	return { byName: new Map(built.map((tool) => [tool.name, tool])) };
}

const OUTPUT_ID = "3f6f0c8a-1d2e-4b3c-9a4d-5e6f7a8b9c0d";

afterEach(() => {
	setModelContextResolverForTests(null);
	vi.clearAllMocks();
});

describe("buildOutputsWebMcpTools", () => {
	it("marks output content untrusted and CAS editors as writes", () => {
		const { byName } = tools();
		expect(byName.get("read_output")?.annotations).toEqual({
			readOnlyHint: true,
			untrustedContentHint: true,
		});
		expect(byName.get("patch_document")?.annotations).toEqual({
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		});
	});

	it("registers the six outputs tools on the WebMCP surface", () => {
		const context: ModelContextLike = { registerTool: () => {} };
		setModelContextResolverForTests(() => context);
		const dispose = registerWebMcpScope(
			"outputs",
			buildOutputsWebMcpTools({ queryClient: new QueryClient() }),
		);
		expect(webMcpRegisteredToolNames()).toEqual([
			"list_outputs",
			"read_output",
			"revise_output",
			"patch_document",
			"patch_slides",
			"set_sheet_range",
		]);
		dispose();
	});

	it("the write verbs require expectedRevision locally without calling the API", async () => {
		const { byName } = tools();
		for (const [name, args] of [
			["revise_output", { content: "body" }],
			["patch_slides", { ops: [{ op: "delete", index: 0 }] }],
			["patch_document", { ops: [{ op: "delete", index: 0 }] }],
			["set_sheet_range", { startRow: 0, startColumn: 0, cells: [["x"]] }],
		] as const) {
			const result = await byName.get(name)!.execute({
				outputId: OUTPUT_ID,
				...args,
			});
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("expectedRevision");
		}
		expect(outputsApi.revise).not.toHaveBeenCalled();
		expect(outputsApi.patchSlides).not.toHaveBeenCalled();
		expect(outputsApi.patchDocument).not.toHaveBeenCalled();
		expect(outputsApi.setSheetRange).not.toHaveBeenCalled();
	});
});

describe("markdown round trip", () => {
	it("saves projected document blocks through revise_output", async () => {
		const blocks: OsDocumentBlock[] = [
			{ type: "heading", level: 2, text: "Plan" },
			{ type: "paragraph", text: "Intro **kept literal**." },
			{ type: "list", ordered: true, items: ["first", "second"] },
			{ type: "list", ordered: false, items: ["x", "y"] },
			{ type: "code", language: "ts", text: "const a = 1;" },
			{ type: "quote", text: "line one\nline two" },
		];
		const markdown = documentBlocksToMarkdown(blocks);
		outputsApi.revise.mockResolvedValueOnce({ revision: { revision: 2 } });

		const { byName } = tools();
		const result = await byName.get("revise_output")!.execute({
			outputId: OUTPUT_ID,
			expectedRevision: 1,
			content: markdown,
		});

		expect(result.isError).not.toBe(true);
		expect(outputsApi.revise).toHaveBeenCalledWith({
			outputId: OUTPUT_ID,
			expectedRevision: 1,
			content: { kind: "document", blocks, richText: expect.any(Object) },
		});
	});
});

it("retries the runtime imports after a load fails", async () => {
	vi.resetModules();
	const failure = new Error("Could not load the router chunk");
	vi.doMock("@/router", () => {
		throw failure;
	});
	const { loadRuntime } = await import("@/components/outputs-webmcp-helpers");

	await expect(loadRuntime()).rejects.toMatchObject({ cause: failure });

	const osQueryClient = new QueryClient();
	vi.doMock("@/router", () => ({ osQueryClient }));
	await expect(loadRuntime()).resolves.toMatchObject({ osQueryClient });
});
