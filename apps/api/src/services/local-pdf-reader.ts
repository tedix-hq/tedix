import { WORKSPACE_FILE_TEXT_MAX_CHARS } from "@tedix/api-contract/utils/workspace-file-text";
import type { PdfToMarkdown } from "../lib/workspace-files";

/** Local uploads use embedded text only. The shared formatter handles blank pages. */
export const localPdfReader: PdfToMarkdown = async (blob, _name, signal) => {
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
		let length = 0;
		for (let page = 1; page <= pdf.numPages; page++) {
			signal?.throwIfAborted();
			const { text } = await extractText(pdf, {
				pages: [page],
				mergePages: true,
			});
			const section = `### Page ${page}\n${text}`;
			pages.push(section);
			length += section.length + 1;
			if (length > WORKSPACE_FILE_TEXT_MAX_CHARS) break;
		}
		return pages.join("\n");
	} finally {
		await pdf.loadingTask.destroy();
	}
};
