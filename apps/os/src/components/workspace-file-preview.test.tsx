import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getSchema } from "@tiptap/core";
import { documentExtensions } from "@tedix/document-model/schema";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import { KumoLinkProvider } from "@/components/kumo/link-provider";
import { ChatOutputLinkContext } from "./chat-markdown-links";

const file = vi.hoisted(() => ({
	filename: "Fictional demo",
	mimeType: "text/html",
	size: 123,
	url: "/api/workspace-files/fictional/media?sig=1",
}));
const { createCopy } = vi.hoisted(() => ({ createCopy: vi.fn() }));
const { getPdfPage, pdf } = vi.hoisted(() => ({
	getPdfPage: vi.fn(),
	pdf: { numPages: 23 },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
	GlobalWorkerOptions: {},
	getDocument: () => ({
		promise: Promise.resolve({
			getPage: getPdfPage,
			getPermissions: async () => null,
			numPages: pdf.numPages,
		}),
		destroy: () => Promise.resolve(),
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: {
			resources: {
				getFile: { queryOptions: () => ({}) },
				list: {
					queryOptions: () => ({
						queryKey: ["resources"],
						queryFn: async () => ({ items: [] }),
					}),
				},
			},
			outputs: {
				create: { mutationOptions: () => ({ mutationFn: createCopy }) },
				list: {
					queryOptions: () => ({
						queryKey: ["files"],
						queryFn: async () => ({ items: [] }),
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
		},
	},
	osQueryKeys: { outputs: () => ["outputs"], gadgets: () => ["gadgets"] },
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQuery: () => ({
		isPending: false,
		isError: false,
		isFetching: false,
		data: file,
		refetch: vi.fn(),
	}),
}));
import { WorkspaceFilePreview } from "./workspace-file-preview";

it("offers an uploaded HTML file as a download instead of rendering it", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<KumoLinkProvider>
			<WorkspaceFilePreview
				workspaceId="fictional-workspace"
				resourceId="fictional-resource"
			/>
		</KumoLinkProvider>,
	);
	expect(container.querySelector("iframe")).toBeNull();
	expect(
		container
			.querySelector('a[download="Fictional demo"]')
			?.getAttribute("href"),
	).toBe("/api/workspace-files/fictional/media?sig=1&download=1");
});

it("offers a visible control to zoom a receipt photo and returns to fit on Escape", async () => {
	const original = { ...file };
	Object.assign(file, { filename: "Receipt.jpg", mimeType: "image/jpeg" });
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<KumoLinkProvider>
					<WorkspaceFilePreview workspaceId="test" resourceId="receipt" />
				</KumoLinkProvider>,
			);
		});
		const button = host.querySelector("button")!;
		const photo = host.querySelector('[data-testid="zoomable-image"]')!;
		expect(button.textContent).toBe("Zoom in");
		await act(async () => button.click());
		expect(button.textContent).toBe("Zoom out");
		expect(photo.getAttribute("data-zoomed")).toBe("true");
		await act(async () =>
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
		);
		expect(button.textContent).toBe("Zoom in");
		expect(photo.hasAttribute("data-zoomed")).toBe(false);
	} finally {
		await act(() => root.unmount());
		Object.assign(file, original);
		vi.unstubAllGlobals();
	}
});

it("opens the cited PDF page without the native viewer and lets its text reflow", async () => {
	const original = { ...file };
	Object.assign(file, {
		filename: "Handbook.pdf",
		mimeType: "application/pdf",
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	getPdfPage.mockResolvedValue({
		getViewport: () => ({ width: 600, height: 800 }),
		render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
		getTextContent: async () => ({
			items: [{ str: "The refundable deposit is 120 euros.", hasEOL: false }],
		}),
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<KumoLinkProvider>
					<WorkspaceFilePreview workspaceId="test" resourceId="pdf" page={23} />
				</KumoLinkProvider>,
			);
			await import("./pdf-page-preview");
		});
		expect(getPdfPage).toHaveBeenCalledWith(23);
		expect(host.querySelector("iframe")).toBeNull();
		const canvas = host.querySelector<HTMLCanvasElement>(
			'canvas[aria-label="PDF page 23"]',
		);
		expect(canvas?.hidden).toBe(false);
		await act(async () => {
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Read page text")!
				.click();
		});
		expect(canvas?.hidden).toBe(true);
		expect(host.textContent).toContain("The refundable deposit is 120 euros.");
	} finally {
		act(() => root.unmount());
		Object.assign(file, original);
		vi.unstubAllGlobals();
	}
});

it("names blank and partially readable pages before the reader visits them", async () => {
	const original = { ...file };
	Object.assign(file, {
		filename: "Supplier offer.pdf",
		mimeType: "application/pdf",
	});
	pdf.numPages = 3;
	const host = document.createElement("div");
	const root = createRoot(host);
	const pageText = ["Price: EUR 120", " ", "Discount: 1\uFFFD%"];
	getPdfPage.mockImplementation(async (number: number) => ({
		getViewport: () => ({ width: 600, height: 800 }),
		render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
		getTextContent: async () => ({
			items: [{ str: pageText[number - 1], hasEOL: false }],
		}),
	}));
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<KumoLinkProvider>
					<WorkspaceFilePreview workspaceId="test" resourceId="offer" />
				</KumoLinkProvider>,
			);
		});
		expect(host.textContent).toContain("No readable text: page 2.");
		expect(host.textContent).toContain(
			"Some characters could not be read: page 3.",
		);
		await act(async () => {
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Next")!
				.click();
		});
		expect(
			host.querySelector<HTMLCanvasElement>('[aria-label="PDF page 2"]')
				?.hidden,
		).toBe(false);
		expect(host.textContent).toContain("Page 2: No readable text.");
		expect(host.textContent).not.toContain("Read page text");
	} finally {
		act(() => root.unmount());
		Object.assign(file, original);
		pdf.numPages = 23;
		getPdfPage.mockReset();
		vi.unstubAllGlobals();
	}
});

it("reads only the start of a large text file even when the range splits a character", async () => {
	const original = { ...file };
	Object.assign(file, {
		filename: "large.txt",
		mimeType: "text/plain",
		size: 900000,
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const queryClient = new QueryClient();
	const read = vi.fn(
		async () => new Response(new Uint8Array([65, 0xe2, 0x82]), { status: 206 }),
	);
	vi.stubGlobal("fetch", read);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={queryClient}>
					<KumoLinkProvider>
						<WorkspaceFilePreview workspaceId="test" resourceId="large" />
					</KumoLinkProvider>
				</QueryClientProvider>,
			),
		);
		expect(read).toHaveBeenCalledWith(
			file.url,
			expect.objectContaining({ headers: { Range: "bytes=0-524287" } }),
		);
		expect(host.querySelector("[data-text-preview]")?.textContent).toBe("A");
		expect(host.textContent).toContain("512 KiB");
		expect(host.querySelector('a[download="large.txt"]')).not.toBeNull();
	} finally {
		act(() => root.unmount());
		queryClient.clear();
		Object.assign(file, original);
		vi.unstubAllGlobals();
	}
});

it("copies the whole Markdown upload into the editor and preserves literal text from a .txt upload", async () => {
	const original = { ...file };
	const host = document.createElement("div");
	const root = createRoot(host);
	const queryClient = new QueryClient();
	const openEditor = vi.fn();
	const markdown = [
		"# Notes",
		"## Details",
		"- Parent\n  - Child\n- [x] Done",
		"| Name |\n| --- |\n| Ada |",
		"> A quote",
		"```js\nconst n = 1;\n```",
		"**Bold** and [Visit][link] ![Local](./photo.png) ![Remote](https://example.com/photo.png)",
		"[link]: https://example.com",
	].join("\n\n");
	const uploads = [
		{
			filename: "Notes.markdown",
			mimeType: "text/markdown",
			text: `${`${"a".repeat(900)}\n\n`.repeat(600)}${markdown}`,
		},
		{
			filename: "Notes.txt",
			mimeType: "text/plain",
			text: "# Literal heading\r\n\r\n**Still literal**\r\n",
		},
	];
	createCopy.mockResolvedValue({ output: { id: "copy" } });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		for (const { filename, mimeType, text } of uploads) {
			const source = new TextEncoder().encode(text);
			Object.assign(file, { filename, mimeType, size: source.byteLength });
			const read = vi.fn(async (_url: string, options?: RequestInit) =>
				options?.headers
					? new Response(source.slice(0, 512 * 1024), { status: 206 })
					: new Response(source),
			);
			vi.stubGlobal("fetch", read);
			await act(async () =>
				root.render(
					<QueryClientProvider client={queryClient}>
						<KumoLinkProvider>
							<ChatOutputLinkContext.Provider value={{ openEditor }}>
								<WorkspaceFilePreview
									workspaceId="test"
									resourceId={filename}
								/>
							</ChatOutputLinkContext.Provider>
						</KumoLinkProvider>
					</QueryClientProvider>,
				),
			);
			const preview = host.querySelector("[data-text-preview]")?.textContent;
			expect(preview).toBe(
				new TextDecoder().decode(source.slice(0, 512 * 1024)),
			);
			if (filename.endsWith(".markdown"))
				expect(host.textContent).toContain("Picture references stay as text");
			await act(async () => {
				[...host.querySelectorAll("button")]
					.find((button) => button.textContent === "Make an editable copy")!
					.click();
			});
			await act(async () =>
				vi.waitFor(() => expect(openEditor).toHaveBeenCalledTimes(1)),
			);
			expect(read.mock.calls).toHaveLength(2);
			expect(read.mock.calls[1]).toEqual([file.url]);
			expect(host.querySelector("[data-text-preview]")?.textContent).toBe(
				preview,
			);
			expect(createCopy).toHaveBeenLastCalledWith(
				expect.objectContaining({ kind: "document", title: "Notes" }),
				expect.anything(),
			);
			openEditor.mockClear();
		}
		const schema = getSchema(documentExtensions());
		const [notes, literal] = createCopy.mock.calls.map(([input]) => {
			const saved = normalizeOsOutputInput(input.content);
			expect(saved).not.toHaveProperty("parseMarkdown");
			if (saved.kind !== "document") throw new Error("Expected a document");
			const doc = schema.nodeFromJSON(saved.richText);
			doc.check();
			return doc;
		});
		expect(
			notes!.content.content.slice(-8).map((node) => node.type.name),
		).toEqual([
			"heading",
			"heading",
			"bulletList",
			"taskList",
			"table",
			"blockquote",
			"codeBlock",
			"paragraph",
		]);
		expect(
			notes!.child(602).firstChild?.lastChild?.firstChild?.textContent,
		).toBe("Child");
		expect(notes!.child(603).firstChild?.attrs.checked).toBe(true);
		const last = notes!.lastChild!;
		expect(last.firstChild?.marks[0]?.type.name).toBe("bold");
		expect(last.child(2).marks[0]?.attrs.href).toBe("https://example.com");
		expect(last.textContent).toBe(
			"Bold and Visit Local (./photo.png) Remote (https://example.com/photo.png)",
		);
		expect(
			literal!.content.content.map((node) => [
				node.type.name,
				node.textContent,
			]),
		).toEqual([
			["paragraph", "# Literal heading"],
			["paragraph", ""],
			["paragraph", "**Still literal**"],
			["paragraph", ""],
		]);
	} finally {
		act(() => root.unmount());
		queryClient.clear();
		createCopy.mockReset();
		Object.assign(file, original);
		vi.unstubAllGlobals();
	}
});
