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
			kind: "sheet",
			format: "xlsx",
			truncated: false,
			sheets: [
				{
					name: "Ledger",
					rows: [[46024]],
					formulas: [],
					cellFormats: [
						{ row: 0, column: 0, format: { numberFormat: "date" } },
					],
				},
			],
		},
		selector: "td",
		text: "2026-01-02",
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

const picture = {
	src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
	width: 1,
	height: 1,
	alt: "Example",
};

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

it("copies a Word picture, bold text, a page break and a table into a separate editable file", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const content: OfficeFileContent = {
		kind: "document",
		format: "docx",
		truncated: false,
		copyLosses: { comments: 2, endnotes: 1, deletions: 1, pictures: 0 },
		blocks: [
			{
				type: "paragraph",
				text: "Meeting notes",
				parts: [
					{ type: "text", text: "Meeting notes", bold: true },
					{ type: "picture", picture },
					{ type: "footnote", text: "Only at high water." },
					{ type: "pageBreak" },
				],
			},
			{ type: "table", rows: [["Topic"], ["Budget"]] },
			{
				type: "paragraph",
				text: "Meeting notes",
				comments: [
					{
						authorName: "Alex Reed",
						body: "Can Mia verify the north dock?",
						from: 0,
						to: 13,
						sourceText: "Meeting notes",
					},
				],
			},
		],
	};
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
		expect(notice?.textContent).toContain("imports 1 open comment");
		expect(notice?.textContent).toContain(
			"The copy leaves out 1 comment and 1 endnote.",
		);
		expect(notice?.textContent).toContain(
			"Footnotes appear inline in the copy and as footnotes in Word exports.",
		);
		expect(notice?.textContent).toContain("1 deletion");
		expect(notice?.textContent).toContain("fonts and table styles");
		expect(notice?.textContent).toContain(
			"Comments aren’t included in Word exports.",
		);
		expect(notice?.textContent).not.toMatch(/pictures|page breaks|bold/i);
		expect(createCopy).not.toHaveBeenCalled();

		await act(async () => button.click());
		expect(createCopy.mock.calls[0]?.[0]).toMatchObject({
			kind: "document",
			title: "Original",
			workspaceId: "workspace",
			importedWordComments: [
				{
					authorName: "Alex Reed",
					body: "Can Mia verify the north dock?",
					start: "Meeting notes\uFFFC\uFFFC\nTopic\nBudget\n".length,
					text: "Meeting notes",
				},
			],
			content: {
				includeTitleInWordExport: false,
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "Meeting notes",
									marks: [{ type: "bold" }],
								},
								{ type: "inlineImage", attrs: picture },
								{
									type: "footnoteReference",
									attrs: { text: "Only at high water." },
								},
							],
						},
						{ type: "pageBreak" },
						{ type: "table" },
						{ type: "paragraph" },
					],
				},
			},
		});
		expect(fetchFile.mock.calls).toEqual([["/original.docx"]]);
	} finally {
		await act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("previews and copies PowerPoint charts and tables alongside pictures, backgrounds and notes", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	createCopy.mockClear();
	createCopy.mockResolvedValueOnce({ output: { id: "slides-copy" } });
	const rows = [
		["Dock", "Lead"],
		["East", "Mia"],
	];
	const chart = {
		type: "column" as const,
		title: "Boats",
		xAxisTitle: "",
		yAxisTitle: "",
		legend: true,
		smooth: false,
		showValues: true,
		categories: ["East", "West"],
		series: [{ name: "Boats", values: [12, 9] }],
	};
	vi.mocked(readOfficeFile).mockResolvedValueOnce({
		kind: "slides",
		format: "pptx",
		truncated: false,
		chartWarnings: [
			"Slide 1: Chart “Distribution” was left out: doughnut charts aren’t supported.",
		],
		slides: [
			{ title: "First", text: ["Body"], background: "#cdebe4" },
			{
				title: "Second",
				text: ["White text"],
				background: "#182230",
				tables: [rows],
				notes: "Notes",
				pictures: [picture],
				charts: [chart],
			},
		],
	});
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
		expect(warning?.textContent).toContain("stay editable");
		expect(warning?.textContent).toContain("original slide layout");
		expect(warning?.textContent).not.toMatch(/pictures/i);
		expect(warning?.textContent).not.toContain("into text");
		const previewSlides = host.querySelectorAll<HTMLElement>("ol > li");
		expect(
			Array.from(previewSlides, ({ style }) => [
				style.backgroundColor,
				style.color,
			]),
		).toEqual([
			["#cdebe4", "#000000"],
			["#182230", "#FFFFFF"],
		]);
		expect(host.querySelector('table[aria-label="Table 1"]')?.textContent).toBe(
			"DockLeadEastMia",
		);
		expect(warning?.textContent).toContain("doughnut charts aren’t supported");
		const preview = host.querySelector('svg[aria-label="Boats"]');
		expect(preview?.textContent).toContain("East");
		expect(preview?.textContent).toContain("West");
		expect(preview?.textContent).toContain("12");
		expect(preview?.textContent).toContain("9");
		await act(async () => button?.click());
		expect(createCopy.mock.calls[0]?.[0]).toMatchObject({
			kind: "presentation",
			content: {
				deck: {
					slides: [
						{
							background: "#cdebe4",
							elements: [
								{ type: "title", style: { color: "#000000" } },
								{ type: "bullet", style: { color: "#000000" } },
							],
						},
						{
							background: "#182230",
							notes: "Notes",
							elements: [
								{ type: "title", style: { color: "#FFFFFF" } },
								{ type: "bullet", style: { color: "#FFFFFF" } },
								{ type: "table", props: { rows } },
								{ type: "chart", props: { chart } },
								{ type: "image", src: picture.src, text: picture.alt },
							],
						},
					],
				},
			},
		});
	} finally {
		await act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
