import { useShareCopy } from "@/components/guest-app-copy";
import "./output-views.css";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	DOCUMENT_LETTER_CSS,
	documentLookCss,
} from "@tedix/api-contract/utils/os-document-look";
import { readableDocument } from "@tedix/api-contract/utils/os-document-template";
import { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import { FileText, PencilSimple } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import {
	DocumentLetterFooter,
	DocumentLetterhead,
	useDocumentLookFonts,
} from "@/components/document-letter";
import {
	DocumentOutline,
	type DocumentOutlineItem,
	richTextOutline,
} from "@/components/document-outline";
import {
	DocumentContents,
	READ_HEADINGS,
	READ_OUTLINE_MIN_HEADINGS,
	RichNode,
	useReadingHeading,
} from "@/components/document-read-node";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";

export function RichDocumentView({
	content,
	onEdit,
	allowFileEmbeds,
	changedBlocks,
	passageIndex,
}: {
	allowFileEmbeds: boolean;
	content: Extract<OsOutputContent, { kind: "document" }>;
	onEdit?: () => void;
	changedBlocks?: ReadonlySet<number>;
	passageIndex?: number;
}) {
	const { t } = useShareCopy();
	const { richText: document } = useMemo(
		() => readableDocument(content, { mark: () => ({ type: "highlight" }) }),
		[content],
	);
	const look = content.appearance?.look;
	useDocumentLookFonts(look);
	const [article, setArticle] = useState<HTMLElement | null>(null);
	useEffect(() => {
		if (!article || passageIndex === undefined) return;
		const block = article.querySelector("[data-output-search-match]");
		const frame = requestAnimationFrame(() =>
			block?.scrollIntoView({ block: "center" }),
		);
		return () => cancelAnimationFrame(frame);
	}, [article, passageIndex]);
	const outline = useMemo(
		() => richTextOutline(document.content),
		[document.content],
	);
	const contents = useMemo(
		() => documentContents(document.content),
		[document.content],
	);
	// Every top-level heading renders, empty or not, so the DOM index of a
	// heading is its count among the headings before it.
	const domIndex = useMemo(() => {
		const indexes = new Map<number, number>();
		let count = 0;
		document.content.forEach((node, index) => {
			if (node.type !== "heading") return;
			indexes.set(index, count);
			count += 1;
		});
		return indexes;
	}, [document.content]);
	const withOutline = outline.length >= READ_OUTLINE_MIN_HEADINGS;
	const readingDom = useReadingHeading(
		withOutline ? article : null,
		outline.length,
	);
	// A fresh document saves one empty paragraph; that is still an empty page.
	const empty = document.content.every(
		(node) => node.type === "paragraph" && !node.content?.length,
	);
	if (empty && content.file) return null;
	if (empty && !look) {
		return (
			<Empty
				appearance="quiet"
				className="document-read-empty mx-auto w-full max-w-[52rem]"
				icon={<FileText size={28} aria-hidden />}
				title={t("share_document_empty")}
				description={
					onEdit
						? "Open the editor to start writing. Type / on an empty line to add headings, lists, tables and images."
						: t("share_document_empty_hint")
				}
			>
				{onEdit ? (
					<Button size="sm" variant="secondary" onClick={onEdit}>
						<PencilSimple size={14} /> Start writing
					</Button>
				) : null}
			</Empty>
		);
	}
	const activeOutline = outline.findIndex(
		(item) => domIndex.get(item.position) === readingDom,
	);
	const jump = (item: DocumentOutlineItem) => {
		const heading =
			article?.querySelectorAll<HTMLElement>(READ_HEADINGS)[
				domIndex.get(item.position) ?? -1
			];
		if (!heading) return;
		const reduce = window.matchMedia?.(
			"(prefers-reduced-motion: reduce)",
		).matches;
		heading.scrollIntoView({
			block: "start",
			behavior: reduce ? "auto" : "smooth",
		});
	};
	return (
		<div className="document-read-frame">
			<div
				className="document-read-layout"
				data-with-outline={withOutline || undefined}
			>
				<article
					ref={setArticle}
					className="document-page document-prose document-read-page mx-auto w-full bg-(--tedix-document-paper) text-(--tedix-document-ink)"
					data-kumo-part="document-paper"
					data-look={look ? "" : undefined}
				>
					{look && (
						<style>
							{DOCUMENT_LETTER_CSS +
								documentLookCss(
									look,
									".document-read-page.document-prose[data-look]",
								)}
						</style>
					)}
					<DocumentLetterhead look={look} logo={look?.logo?.src} />
					<DocumentContents.Provider value={contents}>
						{document.content.map((node, index) => {
							const key = `root-${index}`;
							const block = (
								<RichNode
									key={key}
									node={node}
									nodeKey={key}
									allowFileEmbeds={allowFileEmbeds}
								/>
							);
							if (index === passageIndex) {
								return (
									<div
										key={key}
										data-output-search-match=""
										className="rounded outline-2 outline-kumo-brand"
									>
										{block}
									</div>
								);
							}
							return changedBlocks?.has(index) ? (
								<div key={key} data-staged-change="">
									<span className="sr-only">{t("share_changed_block")}</span>
									{block}
								</div>
							) : (
								block
							);
						})}
					</DocumentContents.Provider>
					<DocumentLetterFooter look={look} />
				</article>
				{withOutline ? (
					<aside className="document-read-outline">
						<DocumentOutline
							label={t("share_contents")}
							items={outline}
							activeIndex={activeOutline}
							onSelect={jump}
						/>
					</aside>
				) : null}
			</div>
		</div>
	);
}
