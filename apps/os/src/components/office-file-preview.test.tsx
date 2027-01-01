import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { editableCopyContent } from "@tedix/document-model/office-file-copy";
import { OfficeFilePreview } from "./office-file-preview";

vi.mock("@tedix/api-contract/utils/office-file-read", () => ({
	readOfficeFile: vi.fn(),
}));
const { createCopy, setFolder } = vi.hoisted(() => ({
	createCopy: vi.fn(),
	setFolder: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { outputs: { setFolder }, resources: {} } },
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: {
			outputs: {
				create: { mutationOptions: () => ({ mutationFn: createCopy }) },
				list: {
					queryOptions: () => ({
						queryKey: ["files"],
						queryFn: async () => ({
							items: [{ id: "upload-output", folderPath: "Finance/2027" }],
						}),
					}),
				},
			},
			gadgets: {
				installOutputEditor: {
					mutationOptions: () => ({
						mutationFn: async () => ({ gadget: { id: "editor" } }),
					}),
				},
			},
			resources: {
				list: {
					queryOptions: () => ({
						queryKey: ["resources"],
						queryFn: async () => ({
							items: [{ id: "upload", providerResourceId: "upload-output" }],
						}),
					}),
				},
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
			unsupportedFilters: ["Top 10 filters"],
			copyLosses: {
				textFormats: 2,
				filters: 1,
				conditionalFormats: 1,
			},
			sheets: [
				{
					name: "Ledger",
					hiddenRows: [2],
					rows: [[46024, 0.125]],
					formulas: [],
					cellFormats: [
						{ row: 0, column: 0, format: { numberFormat: "date" } },
						{
							row: 0,
							column: 1,
							format: {
								numberFormat: "percent",
								decimals: 1,
								bold: true,
								italic: true,
								underline: true,
								strike: true,
								horizontalAlign: "center",
								wrap: true,
							},
						},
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
		const client = new QueryClient();
		vi.mocked(readOfficeFile).mockResolvedValueOnce(content);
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
							filename={`file.${content.format}`}
							format={content.format}
							allowEditableCopy={
								content.format === "csv" || content.format === "xlsx"
							}
						/>
					</QueryClientProvider>,
				);
			});
			expect(host.querySelector(selector)?.textContent).toBe(text);
			if (content.format === "csv") {
				const copy = host.querySelector("button");
				expect(copy?.textContent).toBe("Make an editable copy");
				const noticeId = copy?.getAttribute("aria-describedby");
				expect(host.querySelector(`[id="${noticeId}"]`)?.textContent).toContain(
					"Dates come in as text, as do amounts with decimal commas",
				);
			}
			if (content.format === "xlsx") {
				const percent = host.querySelectorAll("td")[1]!;
				expect(percent.textContent).toBe("12.5%");
				expect(percent.style.textAlign).toBe("center");
				expect(percent.style.textDecoration).toBe("underline line-through");
				const noticeId = host
					.querySelector("button")
					?.getAttribute("aria-describedby");
				const notice = host.querySelector(`[id="${noticeId}"]`)?.textContent;
				expect(notice).toContain(
					"2 TEXT formulas with unsupported date or time formats",
				);
				expect(notice).toContain(
					"keeps hidden rows, columns and sheets hidden",
				);
				expect(notice).toContain("Excel filters: Top 10 filters");
				expect(notice).toContain("conditional formatting");
			}
		} finally {
			await act(() => root.unmount());
			client.clear();
			vi.unstubAllGlobals();
		}
	},
);

it("shows both versions of tracked changes and copies them as open suggestions", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	createCopy.mockClear();
	createCopy.mockResolvedValue({ output: { id: "copy" } });
	const reviewedLimit = (limit: string) => ({
		type: "paragraph" as const,
		text: `Release limit: ${limit}`,
		parts: [
			{ type: "text" as const, text: "Release limit: " },
			{
				type: "commentBoundary" as const,
				id: "1",
				review: { authorName: "Alex Reed", body: "Check this amount." },
			},
			{ type: "text" as const, text: limit },
			{ type: "commentBoundary" as const, id: "1" },
		],
	});
	const swap = (before: string, after: string) => [
		{
			type: "text" as const,
			text: before,
			change: { delete: { author: "Alex Reed" } },
		},
		{
			type: "text" as const,
			text: after,
			change: { insert: { author: "Alex Reed" } },
		},
	];
	const content: OfficeFileContent = {
		kind: "document",
		format: "docx",
		truncated: false,
		blocks: [reviewedLimit("$3000"), { type: "table", rows: [["10 days"]] }],
		wordRevisions: {
			previousBlocks: [
				reviewedLimit("$9000"),
				{ type: "table", rows: [["30 days"]] },
			],
			trackedBlocks: [
				{
					type: "paragraph",
					text: "",
					parts: [
						{ type: "text", text: "Release limit: " },
						...swap("$9000", "$3000"),
					],
				},
				{
					type: "table",
					rows: [["10 days"]],
					richCells: [{ row: 0, column: 0, parts: swap("30 days", "10 days") }],
				},
			],
		},
		copyLosses: { insertions: 2, deletions: 2, comments: 1 },
	};
	vi.mocked(readOfficeFile).mockResolvedValue(content);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("file")),
	);
	const render = (allowEditableCopy: boolean) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OfficeFilePreview
						workspaceId="workspace"
						resourceId="upload"
						url="/original.docx"
						filename="Harbor.docx"
						format="docx"
						allowEditableCopy={allowEditableCopy}
					/>
				</QueryClientProvider>,
			),
		);
	try {
		// Load the real review module before measuring the render and save.
		await import("@tedix/document-model/office-word-suggestions");
		await render(true);
		await vi.waitFor(() =>
			expect(
				host.querySelector('[aria-label="Previous text"] p')?.textContent,
			).toBe("Release limit: $9000"),
		);
		expect(
			host.querySelector('[aria-label="Proposed text"] p')?.textContent,
		).toBe("Release limit: $3000");
		expect(host.textContent).toContain("2 insertions and 2 deletions");
		expect(createCopy).not.toHaveBeenCalled();
		await act(async () => host.querySelector("button")!.click());
		await vi.waitFor(() => expect(createCopy).toHaveBeenCalled());
		const [copy] = createCopy.mock.calls[0]!;
		expect(copy.content.blocks).toMatchObject([
			{ type: "paragraph", text: "Release limit: $9000" },
			{ type: "table", headers: ["30 days"], rows: [] },
		]);
		expect(JSON.stringify(copy.content.suggested)).toContain("$3000");
		expect(copy.importedWordComments).toEqual([
			{
				authorName: "Alex Reed",
				body: "Check this amount.",
				start: 15,
				text: "$9000",
			},
		]);
		await vi.waitFor(() =>
			expect(setFolder).toHaveBeenCalledWith({
				outputId: "copy",
				folderPath: "Finance/2027",
			}),
		);
		await render(false);
		expect(vi.mocked(readOfficeFile)).toHaveBeenLastCalledWith(
			expect.any(Uint8Array),
			"docx",
			{
				forEditableCopy: false,
				reviewWordChanges: false,
				includeWordFormatting: true,
				includeSheetPictures: true,
			},
		);
		expect(host.textContent).not.toMatch(/\$9000|30 days/);
		expect(host.querySelector("button")).toBeNull();

		vi.mocked(readOfficeFile).mockResolvedValue({
			...content,
			wordRevisions: "requiresWord",
		});
		await render(true);
		expect(host.textContent).toContain("review the changes in Word");
		expect(host.querySelector("button")).toBeNull();
	} finally {
		await act(() => root.unmount());
		vi.mocked(readOfficeFile).mockReset();
		createCopy.mockReset();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("copies a Word picture, bold text, a page break and a table into a separate editable file", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const content: OfficeFileContent = {
		kind: "document",
		format: "docx",
		truncated: false,
		wordAppearance: {
			footer: "North dock",
			pageNumbers: true,
			look: { letterhead: "7 Dock Road" },
		},
		copyLosses: {
			headers: 1,
			headerLayout: 1,
			watermarks: 1,
			firstPageFooter: 1,
			pageTotals: 1,
			comments: 2,
			endnotes: 1,
			pictures: 0,
			mergedRanges: 1,
			mixedPageOrientation: 1,
			tableStyles: 1,
			bookmarkLinks: 1,
			unsupportedLinks: 2,
		},
		blocks: [
			{
				type: "paragraph",
				text: "Meeting notes",
				parts: [
					{
						type: "text",
						text: "Meeting notes",
						marks: ["bold", "italic", "underline", "strike"],
					},
					{ type: "picture", picture },
					{ type: "footnote", text: "Only at high water." },
					{ type: "pageBreak" },
				],
			},
			{
				type: "table",
				rows: [
					["Dock roster", "Notes"],
					["Dock 1", "Dock 2", "Open"],
				],
				columnSpans: [
					[2, 1],
					[1, 1, 1],
				],
			},
			{
				type: "paragraph",
				text: "Meeting notes",
				parts: [
					{
						type: "commentBoundary",
						id: "1",
						review: {
							authorName: "Alex Reed",
							body: "Can Mia verify the north dock?",
						},
					},
					{ type: "text", text: "Meeting notes" },
					{ type: "commentBoundary", id: "1" },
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
						allowEditableCopy
					/>
				</QueryClientProvider>,
			);
		});
		const button = host.querySelector("button")!;
		const notice = host.querySelector("div[id]");
		expect(button.getAttribute("aria-describedby")).toBe(notice?.id);
		const emphasis = host.querySelector<HTMLElement>("article p span");
		expect(emphasis?.style.fontStyle).toBe("italic");
		expect(emphasis?.style.textDecoration).toBe("underline line-through");
		expect(notice?.textContent).toContain("imports 1 open comment");
		expect(notice?.textContent).toContain(
			"The copy leaves out 1 comment, 1 endnote, and 1 header.",
		);
		expect(notice?.textContent).toContain(
			"some content from the first page’s header",
		);
		expect(notice?.textContent).toContain("leaves out Word watermarks");
		expect(notice?.textContent).toContain(
			"Footnotes appear inline in the copy and as footnotes in Word exports.",
		);
		expect(notice?.textContent).toContain("total page count");
		expect(notice?.textContent).toContain("first page changes");
		expect(notice?.textContent).toContain(
			"The copy uses portrait for every page.",
		);
		expect(notice?.textContent).toContain(
			"Borders, colors supplied by a table style and some column widths may change.",
		);
		expect(notice?.textContent).toContain(
			"Choose Word with comments to include open comments in a Word export.",
		);
		expect(notice?.textContent).toContain(
			"The copy keeps the text but leaves out 1 link within this file and 2 links with unsupported or missing addresses.",
		);
		expect(notice?.textContent).toContain(
			"Cells merged down rows may separate.",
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
					start:
						"Meeting notes\uFFFC\uFFFC\nDock roster\nNotes\nDock 1\nDock 2\nOpen\n"
							.length,
					text: "Meeting notes",
				},
			],
			content: {
				appearance: {
					footer: "North dock",
					pageNumbers: true,
					look: { letterhead: "7 Dock Road" },
				},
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
									marks: [
										{ type: "bold" },
										{ type: "italic" },
										{ type: "underline" },
										{ type: "strike" },
									],
								},
								{ type: "inlineImage", attrs: picture },
								{
									type: "footnoteReference",
									attrs: { text: "Only at high water." },
								},
							],
						},
						{ type: "pageBreak" },
						{
							type: "table",
							content: [
								{
									content: [
										{
											type: "tableHeader",
											attrs: { colspan: 2 },
											content: [{ content: [{ text: "Dock roster" }] }],
										},
										{
											type: "tableHeader",
											content: [{ content: [{ text: "Notes" }] }],
										},
									],
								},
								{
									content: ["Dock 1", "Dock 2", "Open"].map((text) => ({
										type: "tableCell",
										content: [{ content: [{ text }] }],
									})),
								},
							],
						},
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

it("keeps a trailing Excel header span in the editable copy's workbook", () => {
	const copied = editableCopyContent({
		kind: "sheet",
		format: "xlsx",
		truncated: false,
		sheets: [
			{
				name: "Summary",
				rows: [["Quarterly review"]],
				formulas: [],
				columnSpans: [{ row: 0, column: 0, span: 3 }],
			},
		],
	});
	expect(copied).toMatchObject({
		workbook: {
			sheets: [
				{
					columns: [{ label: "A" }, { label: "B" }, { label: "C" }],
					rows: [
						[
							{ value: "Quarterly review", exportColumnSpan: 3 },
							{ value: null },
							{ value: null },
						],
					],
				},
			],
		},
	});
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
		copyLosses: {
			slideLayouts: 1,
			slideContent: 1,
			comments: 2,
			smartArtDrawings: 1,
			videos: 1,
			sounds: 1,
			links: 1,
		},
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
						allowEditableCopy
					/>
				</QueryClientProvider>,
			);
		});
		const button = host.querySelector("button");
		expect(button?.textContent).toBe("Make an editable copy");
		const warning = button?.previousElementSibling;
		expect(warning?.id).toBe(button?.getAttribute("aria-describedby"));
		expect(warning?.textContent).toContain("solid colors and border colors");
		expect(warning?.textContent).toContain("uses a title and list for 1 slide");
		expect(warning?.textContent).toContain("kept in the slide notes");
		expect(warning?.textContent).not.toMatch(/pictures/i);
		expect(warning?.textContent).not.toContain("into text");
		expect(warning?.textContent).toMatch(
			/1 slide link, 1 SmartArt drawing, 1 video, and 1 sound/,
		);
		expect(warning?.textContent).toContain(
			"The copy and PowerPoint download leave out 2 comments.",
		);
		expect(warning?.textContent).toContain(
			"Text from SmartArt is copied as slide text.",
		);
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
