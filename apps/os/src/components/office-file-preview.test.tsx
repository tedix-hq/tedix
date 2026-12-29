import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OfficeFilePreview } from "./office-file-preview";

vi.mock("@tedix/api-contract/utils/office-file-read", () => ({
	readOfficeFile: vi.fn(),
}));
const { createCopy } = vi.hoisted(() => ({ createCopy: vi.fn() }));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: {
			outputs: {
				create: { mutationOptions: () => ({ mutationFn: createCopy }) },
			},
			gadgets: {
				installOutputEditor: {
					mutationOptions: () => ({
						mutationFn: async () => ({ gadget: { id: "editor" } }),
					}),
				},
			},
			resources: {
				list: { queryOptions: () => ({ queryKey: ["resources"] }) },
			},
		},
	},
	osQueryKeys: { outputs: () => ["outputs"], gadgets: () => ["gadgets"] },
}));

const previews = [
	{
		content: {
			kind: "sheet",
			format: "csv",
			truncated: false,
			sheets: [{ name: "Sheet 1", rows: [["Quarter"]], formulas: [] }],
		},
		selector: "td",
		text: "Quarter",
	},
	{
		content: {
			kind: "document",
			format: "docx",
			truncated: false,
			blocks: [{ type: "heading", level: 1, text: "Meeting notes" }],
		},
		selector: "article h2",
		text: "Meeting notes",
	},
	{
		content: {
			kind: "slides",
			format: "pptx",
			truncated: false,
			slides: [{ title: "Next steps", text: [] }],
		},
		selector: "ol h3",
		text: "Next steps",
	},
] satisfies { content: OfficeFileContent; selector: string; text: string }[];

it.each(previews)(
	"renders $content.kind content through the file preview",
	async ({ content, selector, text }) => {
		const host = document.createElement("div");
		const root = createRoot(host);
		vi.mocked(readOfficeFile).mockResolvedValueOnce(content);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("file")));

		try {
			await act(async () => {
				root.render(
					<OfficeFilePreview
						workspaceId="workspace"
						resourceId="file"
						url="/file"
						filename={`file.${content.format}`}
						format={content.format}
						allowEditableCopy={false}
					/>,
				);
			});
			expect(host.querySelector(selector)?.textContent).toBe(text);
		} finally {
			await act(() => root.unmount());
			vi.unstubAllGlobals();
		}
	},
);

it("discloses Word copy losses before creating a separate editable file", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const content = previews[1]!.content;
	vi.mocked(readOfficeFile).mockResolvedValueOnce(content);
	createCopy.mockResolvedValueOnce({ output: { id: "copy" } });
	const fetchFile = vi.fn().mockResolvedValue(new Response("file"));
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", fetchFile);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OfficeFilePreview
						workspaceId="workspace"
						resourceId="upload"
						url="/original.docx"
						filename="Original.docx"
						format="docx"
					/>
				</QueryClientProvider>,
			);
		});
		const button = host.querySelector("button")!;
		const notice = host.querySelector("p[id]");
		expect(button.getAttribute("aria-describedby")).toBe(notice?.id);
		expect(notice?.textContent).toContain(
			"out images, page breaks and Word formatting",
		);
		expect(createCopy).not.toHaveBeenCalled();

		await act(async () => button.click());
		expect(createCopy.mock.calls[0]?.[0]).toMatchObject({
			kind: "document",
			title: "Original",
			workspaceId: "workspace",
			content: {
				includeTitleInWordExport: false,
				blocks: [{ type: "heading", level: 1, text: "Meeting notes" }],
			},
		});
		expect(fetchFile.mock.calls).toEqual([["/original.docx"]]);
	} finally {
		await act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("discloses picture and layout loss before making an editable PowerPoint copy", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	vi.mocked(readOfficeFile).mockResolvedValueOnce(previews[2]!.content);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("file")));

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OfficeFilePreview
						workspaceId="workspace"
						resourceId="file"
						url="/file"
						filename="next-steps.pptx"
						format="pptx"
					/>
				</QueryClientProvider>,
			);
		});
		const button = host.querySelector("button");
		expect(button?.textContent).toBe("Make an editable copy");
		const warning = button?.previousElementSibling;
		expect(warning?.id).toBe(button?.getAttribute("aria-describedby"));
		expect(warning?.textContent).toContain(
			"Pictures and the original slide layout and formatting will not carry over.",
		);
	} finally {
		await act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
