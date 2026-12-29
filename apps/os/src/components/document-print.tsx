import "./output-views.css";
import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type {
	OsDocumentAppearance,
	OsRichTextDocument,
} from "@tedix/api-contract/schemas/os-output-document";
import { documentPageCss } from "@tedix/api-contract/utils/os-document-page";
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
import { outputImageQueryOptions } from "@/lib/query-options/workspaces";

export function DocumentPrint({
	workspaceId,
	outputId,
	richText,
	appearance,
}: {
	workspaceId: string;
	outputId: string;
	richText: OsRichTextDocument;
	appearance?: OsDocumentAppearance;
}) {
	const urls = useMemo(
		() =>
			listOutputImageSources({ kind: "document", richText }, (source) =>
				/^(https:\/\/|tedix-asset:)/i.test(source),
			),
		[richText],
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
	const contents = useMemo(
		() => documentContents(richText.content),
		[richText],
	);
	const article = useRef<HTMLElement>(null);
	useEffect(() => {
		if (!contents.size) return;
		const number = () => {
			if (article.current)
				numberContentsPages(
					[article.current],
					CONTENTS_PAGE.width,
					CONTENTS_PAGE.height,
				);
		};
		window.addEventListener("beforeprint", number);
		return () => window.removeEventListener("beforeprint", number);
	}, [contents]);
	return (
		<article
			ref={article}
			className="output-print document-print document-prose"
			data-typeface={appearance?.typeface}
		>
			<style>
				{/* Page numbers are only right on the paper they were counted for. */}
				{(contents.size ? CONTENTS_PAGE_CSS : "") +
					documentPageCss(appearance, "system-ui, sans-serif")}
			</style>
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
