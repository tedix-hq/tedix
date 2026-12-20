import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OfficeFilePreview } from "./office-file-preview";

vi.mock("@tedix/api-contract/utils/office-file-read", () => ({
	readOfficeFile: vi.fn(),
}));
vi.mock("@/lib/os-query-options", () => ({ osQuery: {} }));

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
