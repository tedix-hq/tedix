import type { OsOutputExportFormat } from "@tedix/api-contract/schemas/os-output-content";
import type { OsSlideSheetView } from "@tedix/api-contract/schemas/os-output-presentation";
import { errorMessage } from "@tedix/worker-kit/error-message";

export async function requestOutputExport(
	request: Parameters<
		typeof import("./api").osApi.osWorkspaces.outputs.export
	>[0],
) {
	const { osApi } = await import("./api");
	const result = await osApi.osWorkspaces.outputs.export(request);
	if (
		request.includeSuggestions === false &&
		result.suggestionsExcluded !== true
	)
		throw new Error(
			"Word export without suggestions is unavailable. Try again later.",
		);
	return result;
}

export function inlineOutputExportFile(
	{
		filename,
		mimeType,
		base64,
	}: NonNullable<Awaited<ReturnType<typeof requestOutputExport>>["inline"]>,
	name = filename,
): File {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.charCodeAt(index);
	return new File([bytes], name, { type: mimeType });
}

export function downloadInlineOutputExport(file: File) {
	const href = URL.createObjectURL(file);
	const download = document.createElement("a");
	download.href = href;
	download.download = file.name;
	download.click();
	setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

export async function exportAppRuntimeOutput(
	input: {
		workspaceId: string;
		outputId: string;
		format: OsOutputExportFormat;
		expectedRevision: number;
		sheetId?: string;
		revisionHeader?: boolean;
		includeComments?: boolean;
		includeSuggestions?: boolean;
		downloadName?: string;
		linkedSheetView?: OsSlideSheetView;
	},
	pdfPreview?: { signal: AbortSignal; show: (file: File) => void },
) {
	const { OS_API_URL } = await import("./api");
	const { workspaceId, downloadName: requestedName, ...request } = input;
	const title = requestedName
		?.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	const downloadName = title ? `${title}.${input.format}` : undefined;
	const result = await requestOutputExport({
		...request,
		expectedWorkspaceId: workspaceId,
	}).catch((error: unknown) => {
		// The person waited for a file, not for a request.
		if (/request timed out/i.test(errorMessage(error)))
			throw new Error("The download took too long. Try again.");
		throw error;
	});
	if (result.revision !== input.expectedRevision)
		throw new Error("The saved revision changed. Reload before exporting.");
	if (result.inline) {
		pdfPreview?.signal.throwIfAborted();
		const file = inlineOutputExportFile(result.inline, downloadName);
		if (pdfPreview) pdfPreview.show(file);
		else downloadInlineOutputExport(file);
		return {
			filename: file.name,
			revision: result.revision,
			format: result.format,
			...(pdfPreview ? { previewed: true } : {}),
		};
	}
	const url = new URL(result.url);
	if (!url.pathname.startsWith("/os-exports/"))
		throw new Error("The export download is unavailable.");
	const filename =
		downloadName ?? url.pathname.split("/").pop() ?? `export.${input.format}`;
	const href = `${OS_API_URL}${url.pathname}${url.search}`;
	if (pdfPreview) {
		const response = await fetch(href, {
			credentials: "include",
			signal: pdfPreview.signal,
		});
		if (!response.ok) throw new Error("The saved PDF could not be read.");
		const blob = await response.blob();
		pdfPreview.signal.throwIfAborted();
		pdfPreview.show(new File([blob], filename, { type: "application/pdf" }));
		return {
			filename,
			revision: result.revision,
			format: result.format,
			previewed: true,
		};
	}
	const download = document.createElement("a");
	download.href = href;
	download.download = filename;
	download.click();
	return {
		filename,
		revision: result.revision,
		format: result.format,
		commentCounts: result.commentCounts,
	};
}
