import { WORKSPACE_FILE_TEXT_MAX_CHARS } from "@tedix/api-contract/utils/workspace-file-text";

async function recognizeScan(
	blob: Blob,
	port: string | undefined,
	signal: AbortSignal | undefined,
): Promise<unknown[]> {
	if (!port || !/^\d{1,5}$/.test(port) || Number(port) > 65535 || !Number(port))
		return [];
	const deadline = AbortSignal.timeout(12_000);
	try {
		const result = await fetch(`http://127.0.0.1:${port}/`, {
			method: "POST",
			body: blob,
			redirect: "manual",
			signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
		});
		if (!result.ok) {
			await result.body?.cancel();
			return [];
		}
		const pages: unknown = await result.json();
		return Array.isArray(pages) ? pages : [];
	} catch {
		signal?.throwIfAborted();
		// Keep the embedded text when the optional local reader is unavailable.
		return [];
	}
}

/** The optional local stand-in fills gaps in embedded text, in page order. */
export async function localPdfReader(
	blob: Blob,
	signal?: AbortSignal,
	scanReaderPort?: string,
): Promise<string> {
	const { extractText, getDocumentProxy, getResolvedPDFJS } =
		await import("unpdf");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	const pdf = await getDocumentProxy(bytes, { useWasm: false });
	try {
		const permissions = await pdf.getPermissions();
		if (
			permissions &&
			!permissions.has((await getResolvedPDFJS()).PermissionFlag.COPY)
		)
			throw new Error("PDF restricts copying");
		const pages: string[] = [];
		let recognized: unknown[] | undefined;
		let length = 0;
		for (let page = 1; page <= pdf.numPages; page++) {
			signal?.throwIfAborted();
			const { text } = await extractText(pdf, {
				pages: [page],
				mergePages: true,
			});
			const embedded = text.replaceAll("\uFFFD", "").trim();
			if (!embedded)
				recognized ??= await recognizeScan(blob, scanReaderPort, signal);
			const scanned = recognized?.[page - 1];
			const pageText =
				!embedded && typeof scanned === "string" ? scanned : text;
			const section = `### Page ${page}\n${pageText.slice(0, WORKSPACE_FILE_TEXT_MAX_CHARS)}`;
			pages.push(section);
			length += section.length + 1;
			if (length > WORKSPACE_FILE_TEXT_MAX_CHARS) break;
		}
		return pages.join("\n");
	} finally {
		await pdf.loadingTask.destroy();
	}
}
