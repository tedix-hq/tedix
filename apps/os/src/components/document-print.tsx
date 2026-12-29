import "./output-views.css";
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import type {
	OsDocumentAppearance,
	OsRichTextDocument,
} from "@tedix/api-contract/schemas/os-output-document";
import { documentPageCss } from "@tedix/api-contract/utils/os-document-page";
import { listOutputImageSources } from "@tedix/api-contract/utils/os-output-assets";
import { DocumentReadImages, RichNode } from "@/components/document-read-node";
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
	return (
		<article
			className="output-print document-print document-prose"
			data-typeface={appearance?.typeface}
		>
			<style>{documentPageCss(appearance, "system-ui, sans-serif")}</style>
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
		</article>
	);
}
