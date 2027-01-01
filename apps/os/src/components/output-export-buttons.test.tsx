import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OutputExportButtons } from "./output-export-buttons";

const { exportOutput, saveToDrive } = vi.hoisted(() => ({
	exportOutput: vi.fn(),
	saveToDrive: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	OS_API_URL: "https://api.example.com",
	osApi: { osWorkspaces: { outputs: { export: exportOutput } } },
}));
vi.mock("@/components/save-to-drive", () => ({
	useDriveSaveTargets: () => [
		{
			provider: "google-drive",
			connectionInstanceId: "drive",
			label: "Save to Google Drive",
		},
	],
	saveExportToDrive: saveToDrive,
	blobToBase64: async (blob: Blob) => btoa(await blob.text()),
}));

it("asks before a read-only Word download or drive save and requires confirmation of a clean file", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const download = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => {});
	const fetchFile = vi.fn(async () => new Response(new Blob(["word file"])));
	vi.stubGlobal("fetch", fetchFile);
	const url = "https://api.example.com/os-exports/letter/rev-3.docx";
	exportOutput.mockResolvedValue({ url });
	const click = async (selector: string, label: string) => {
		const node = await vi.waitFor(() => {
			const match = [...document.querySelectorAll<HTMLElement>(selector)].find(
				(element) => element.textContent?.trim() === label,
			);
			expect(match).toBeDefined();
			return match!;
		});
		await act(async () => {
			node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			node.click();
		});
	};
	try {
		const richText = { type: "doc" as const, content: [] };
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OutputExportButtons
						outputId="letter"
						workspaceId={null}
						revision={3}
						title="Letter"
						kind="document"
						content={{
							kind: "document",
							blocks: [],
							richText,
							suggested: richText,
						}}
					/>
				</QueryClientProvider>,
			),
		);
		await click("button", "Export");
		await click('[role="menuitem"]', "Word (.docx)");
		expect(exportOutput).not.toHaveBeenCalled();
		await click('[role="dialog"] button', "With tracked changes");
		await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
		expect(exportOutput).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedRevision: 3,
				format: "docx",
				includeSuggestions: true,
			}),
		);

		await click("button", "Export");
		await click('[role="menuitem"]', "Save to Google Drive (Word (.docx))");
		expect(exportOutput).toHaveBeenCalledOnce();
		await click('[role="dialog"] button', "Without suggestions");
		await vi.waitFor(() =>
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"Word export without suggestions is unavailable",
			),
		);
		expect(fetchFile).not.toHaveBeenCalled();
		expect(saveToDrive).not.toHaveBeenCalled();

		const cleanUrl = url.replace(".docx", "-clean.docx");
		exportOutput.mockResolvedValue({
			url: cleanUrl,
			suggestionsExcluded: true,
		});
		await click("button", "Export");
		await click('[role="menuitem"]', "Save to Google Drive (Word (.docx))");
		await click('[role="dialog"] button', "Without suggestions");
		await vi.waitFor(() => expect(saveToDrive).toHaveBeenCalledOnce());
		expect(exportOutput).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedRevision: 3,
				format: "docx",
				includeSuggestions: false,
			}),
		);
		expect(fetchFile).toHaveBeenCalledWith(cleanUrl, {
			credentials: "include",
		});
		expect(saveToDrive).toHaveBeenCalledWith(
			expect.objectContaining({ connectionInstanceId: "drive" }),
			expect.objectContaining({
				fileName: "Letter.docx",
				content: { encoding: "base64", data: btoa("word file") },
			}),
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
		vi.unstubAllGlobals();
		download.mockRestore();
	}
});
