import "./output-views.css";
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import type {
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import { DocumentReadImages, RichNode } from "@/components/document-read-node";
import { outputImageQueryOptions } from "@/lib/query-options/workspaces";

export function DocumentPrint({
	workspaceId,
	outputId,
	richText,
	typeface,
}: {
	workspaceId: string;
	outputId: string;
	richText: OsRichTextDocument;
	typeface?: "sans" | "serif" | "mono";
}) {
	const urls = useMemo(() => {
		const urls = new Set<string>();
		const collect = (nodes: OsRichTextNode[]) => {
			for (const node of nodes) {
				const source = node.attrs?.src;
				if (
					node.type === "image" &&
					typeof source === "string" &&
					/^(https:\/\/|tedix-asset:)/i.test(source)
				)
					urls.add(source);
				if (node.content) collect(node.content);
			}
		};
		collect(richText.content);
		return [...urls];
	}, [richText]);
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
		<article className="document-print document-prose" data-typeface={typeface}>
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
