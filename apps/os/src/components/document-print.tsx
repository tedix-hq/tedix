import "./output-views.css";
import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type {
	OsDocumentAppearance,
	OsRichTextDocument,
} from "@tedix/api-contract/schemas/os-output-document";
import {
	DOCUMENT_LETTER_CSS,
	documentLookCss,
	documentPageCss,
	documentTextArea,
} from "@tedix/api-contract/utils/os-document-look";
import { readableDocument } from "@tedix/api-contract/utils/os-document-template";
import { listOutputImageSources } from "@tedix/api-contract/utils/os-output-assets";
import {
	CONTENTS_PAGE,
	CONTENTS_PAGE_CSS,
	numberContentsPages,
} from "@tedix/api-contract/utils/os-document-pages";
import { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import {
	DocumentContents,
	DocumentReadImages,
	RichNode,
} from "@/components/document-read-node";
import {
	DocumentLetterhead,
	useDocumentLookFonts,
} from "@/components/document-letter";
import { outputImageQueryOptions } from "@/lib/query-options/workspaces";

export function DocumentPrint({
	workspaceId,
	outputId,
	...saved
}: {
	workspaceId: string;
	outputId: string;
	richText: OsRichTextDocument;
	appearance?: OsDocumentAppearance;
}) {
	const { richText, appearance } = useMemo(
		() =>
			readableDocument({
				richText: saved.richText,
				appearance: saved.appearance,
			}),
		[saved.richText, saved.appearance],
	);
	const urls = useMemo(
		() =>
			listOutputImageSources(
				{ kind: "document", richText, appearance },
				(source) => /^(https:\/\/|tedix-asset:)/i.test(source),
			),
		[richText, appearance],
	);
	// Use the same scoped image cache as the editor, before the browser starts
	// printing. Linked images are never requested directly by the print view.
	const images = useQueries({
		queries: urls.map((url) =>
			outputImageQueryOptions({ workspaceId, outputId, url }),
		),
	});
	const sources = new Map(
		urls.map((url, index) => [url, images[index]?.data?.dataUrl ?? ""]),
	);
	const look = appearance?.look;
	useDocumentLookFonts(look);
	const page = look ? documentTextArea(look) : CONTENTS_PAGE;
	const { width, height } = page;
	const contents = useMemo(
		() => documentContents(richText.content),
		[richText],
	);
	const article = useRef<HTMLElement>(null);
	useEffect(() => {
		if (!contents.size) return;
		const number = () => {
			if (article.current)
				numberContentsPages([article.current], width, height);
		};
		window.addEventListener("beforeprint", number);
		return () => window.removeEventListener("beforeprint", number);
	}, [contents, width, height]);
	return (
		<article
			ref={article}
			className="output-print document-print document-prose"
			data-typeface={appearance?.typeface}
			data-look={look ? "" : undefined}
		>
			<style>
				{/* Page numbers are only right on the paper they were counted for. */}
				{(contents.size ? CONTENTS_PAGE_CSS : "") +
					documentPageCss(appearance, "system-ui, sans-serif") +
					(look
						? DOCUMENT_LETTER_CSS +
							documentLookCss(look, ".document-print.document-prose[data-look]")
						: "")}
			</style>
			<DocumentLetterhead
				look={look}
				logo={look?.logo && (sources.get(look.logo.src) ?? look.logo.src)}
			/>
			<DocumentContents.Provider value={contents}>
				<DocumentReadImages.Provider value={sources}>
					{richText.content.map((node, index) => (
						<RichNode
							key={index}
							nodeKey={`print-${index}`}
							node={node}
							allowFileEmbeds={false}
						/>
					))}
				</DocumentReadImages.Provider>
			</DocumentContents.Provider>
		</article>
	);
}
