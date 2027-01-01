import type {
	OsOutput,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import { documentTextArea } from "@tedix/api-contract/utils/os-document-look";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { ExportedWorkspaceFile } from "@tedix/api-contract/utils/os-document-html";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import { escapeHtml } from "@tedix/chat-transport/escape-html";
import { renderOutputBody } from "./os-output-html-body";
import { outputPrintCss, renderOutputFontLinks } from "./os-output-html-styles";

/** Render a saved output as a print-friendly HTML document. */
export function renderOsOutputHtml(
	output: Pick<OsOutput, "kind" | "title">,
	revision: Pick<OsOutputRevision, "revision" | "content" | "createdAt">,
	organization: PresentationAppearance = {},
	options: {
		/** The print browser loads the body font; a saved HTML file only names it. */
		loadBodyFont?: boolean;
		/** Include the title and revision details above a document or sheet. */
		revisionHeader?: boolean;
		omitSkippedSlides?: boolean;
		workspaceFiles?: ReadonlyMap<OsRichTextNode, ExportedWorkspaceFile>;
	} = {},
): string {
	const { content } = revision;
	const title = escapeHtml(output.title);
	const body = renderOutputBody(
		content,
		organization,
		options.omitSkippedSlides,
		options.workspaceFiles,
	);
	const fontLinks = renderOutputFontLinks(
		content,
		options.loadBodyFont === true,
	);
	const meta = escapeHtml(
		`${output.kind} — revision ${revision.revision} — ${revision.createdAt}`,
	);
	const header =
		options.revisionHeader === true &&
		(content.kind === "document" || content.kind === "sheet")
			? `<header class="export-header"><h1>${title}</h1><p class="meta">${meta}</p></header>`
			: "";
	const look =
		content.kind === "document" ? content.appearance?.look : undefined;
	// Where the page numbers of a table of contents are counted.
	const area = look ? documentTextArea(look) : undefined;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
${fontLinks}
	<style>${outputPrintCss(content)}</style>
</head>
<body${area ? ` data-text-width="${area.width}" data-text-height="${area.height}"` : ""}>
${header}
${body}
</body>
</html>`;
}
