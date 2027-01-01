import { WorkspaceFileReferenceSchema } from "@tedix/api-contract/schemas/workspace-files";
import type { documentContents } from "@tedix/api-contract/utils/os-document-contents";
import { documentColorCss } from "@tedix/api-contract/utils/os-document-colors";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { createContext, useContext, useEffect, useId, useState } from "react";
import { INDENT_STEP_PX, MAX_INDENT } from "@tedix/document-model/indent";
import { safeImageSource } from "@/lib/output-models";
import { FileOutputView } from "@/components/file-output-view";
import { useShareCopy } from "@/components/guest-app-copy";

export const DocumentReadImages = createContext<ReadonlyMap<
	string,
	string
> | null>(null);

/** The headings that tables of contents in this document list. */
export const DocumentContents = createContext<
	ReturnType<typeof documentContents>
>(new Map());

export function RichNode({
	node,
	nodeKey,
	allowFileEmbeds,
}: {
	node: OsRichTextNode;
	nodeKey: string;
	allowFileEmbeds: boolean;
}) {
	const taskLabelId = useId();
	const { t } = useShareCopy();
	const images = useContext(DocumentReadImages);
	const contents = useContext(DocumentContents);
	if (node.type === "text") {
		let child: React.ReactNode = node.text ?? "";
		// Innermost, so that it is smaller than a size the words have.
		if (node.marks?.some(({ type }) => type === "superscript"))
			child = <sup>{child}</sup>;
		else if (node.marks?.some(({ type }) => type === "subscript"))
			child = <sub>{child}</sub>;
		for (const [index, mark] of (node.marks ?? []).entries()) {
			const key = `${nodeKey}-mark-${index}`;
			switch (mark.type) {
				case "bold":
					child = <strong key={key}>{child}</strong>;
					break;
				case "italic":
					child = <em key={key}>{child}</em>;
					break;
				case "underline":
					child = <u key={key}>{child}</u>;
					break;
				case "strike":
					child = <s key={key}>{child}</s>;
					break;
				case "code":
					child = <code key={key}>{child}</code>;
					break;
				case "link": {
					const href = mark.attrs?.href;
					if (typeof href !== "string") break;
					const record =
						/^\/(?:outputs\/[0-9a-f-]{36}(?:\?sourceVersion=[1-9]\d*)?|work\/(?:items|interactions)\/[0-9a-f-]{36})$/i.test(
							href,
						);
					child = record ? (
						<a key={key} href={href}>
							{child}
						</a>
					) : /^(https?:\/\/|mailto:)/i.test(href) ? (
						<a key={key} href={href} target="_blank" rel="noreferrer">
							{child}
						</a>
					) : (
						child
					);
					break;
				}
				case "textStyle":
					child = (
						<span
							key={key}
							style={{
								color: documentColorCss(mark.attrs?.color, "text"),
								fontSize:
									typeof mark.attrs?.fontSize === "string" &&
									/^\d+(?:\.\d+)?px$/.test(mark.attrs.fontSize)
										? mark.attrs.fontSize
										: undefined,
								fontFamily:
									typeof mark.attrs?.fontFamily === "string"
										? mark.attrs.fontFamily
										: undefined,
							}}
						>
							{child}
						</span>
					);
					break;
				case "highlight":
					child = (
						<mark
							key={key}
							style={{
								backgroundColor: documentColorCss(
									mark.attrs?.color ?? "palette:yellow",
									"highlight",
								),
								color: "inherit",
							}}
						>
							{child}
						</mark>
					);
			}
		}
		return child;
	}

	const children = (node.content ?? []).map((child, index) => (
		<RichNode
			key={`${nodeKey}-${index}`}
			node={child}
			allowFileEmbeds={allowFileEmbeds}
			nodeKey={`${nodeKey}-${index}`}
		/>
	));
	const style = {
		textAlign:
			typeof node.attrs?.textAlign === "string"
				? (node.attrs.textAlign as React.CSSProperties["textAlign"])
				: undefined,
		marginLeft:
			Number(node.attrs?.indent) > 0
				? Math.min(Number(node.attrs?.indent), MAX_INDENT) * INDENT_STEP_PX
				: undefined,
	};
	switch (node.type) {
		case "workspaceFile": {
			const reference = WorkspaceFileReferenceSchema.safeParse(node.attrs);
			return allowFileEmbeds && reference.success ? (
				<FileOutputView {...reference.data} embedded />
			) : (
				<p>{t("share_workspace_file")}</p>
			);
		}
		case "heading": {
			const level = Math.min(4, Math.max(1, Number(node.attrs?.level) || 2));
			const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4";
			return (
				<Tag
					id={contents.get(node)?.id}
					data-heading-id={
						typeof node.attrs?.headingId === "string"
							? node.attrs.headingId
							: undefined
					}
					style={style}
					className={node.attrs?.variant === "title" ? "doc-title" : undefined}
				>
					{children}
				</Tag>
			);
		}
		case "table": {
			const first = node.content?.[0]?.content ?? [];
			const header =
				first.length > 0 && first.every((cell) => cell.type === "tableHeader");
			const rows = node.content ?? [];
			const renderRow = (row: OsRichTextNode, index: number) => (
				<RichNode
					key={index}
					node={row}
					nodeKey={`${nodeKey}-${index}`}
					allowFileEmbeds={allowFileEmbeds}
				/>
			);
			return (
				<div
					className="document-table-scroll"
					role="region"
					aria-label={t("share_document_table")}
					tabIndex={0}
				>
					<table>
						<colgroup>
							{first.map((cell, index) => {
								const width = Array.isArray(cell.attrs?.colwidth)
									? Number(cell.attrs.colwidth[0])
									: 0;
								return (
									<col
										key={index}
										style={
											width >= 40 && width <= 2000
												? ({
														width,
														// Its share of the writing column, for paper.
														"--print-width": `${Math.min(100, width / 7)}%`,
													} as React.CSSProperties)
												: undefined
										}
									/>
								);
							})}
						</colgroup>
						{header && <thead>{renderRow(rows[0]!, 0)}</thead>}
						<tbody>{rows.slice(header ? 1 : 0).map(renderRow)}</tbody>
					</table>
				</div>
			);
		}
		case "tableRow":
			return <tr>{children}</tr>;
		case "tableHeader":
		case "tableCell": {
			const Tag = node.type === "tableHeader" ? "th" : "td";
			return (
				<Tag
					scope={Tag === "th" ? "col" : undefined}
					colSpan={Math.max(1, Math.min(64, Number(node.attrs?.colspan) || 1))}
					rowSpan={Math.max(
						1,
						Math.min(1000, Number(node.attrs?.rowspan) || 1),
					)}
				>
					{children}
				</Tag>
			);
		}
		case "callout":
			return <aside data-type="callout">{children}</aside>;
		case "details":
			return <details open={node.attrs?.open === true}>{children}</details>;
		case "detailsSummary":
			return <summary>{children}</summary>;
		case "detailsContent":
			return <div>{children}</div>;
		case "taskList":
			return <ul data-type="taskList">{children}</ul>;
		case "taskItem":
			return (
				<li data-type="taskItem">
					<label>
						<input
							type="checkbox"
							checked={node.attrs?.checked === true}
							readOnly
							disabled
							aria-labelledby={taskLabelId}
						/>
					</label>
					<div id={taskLabelId}>{children}</div>
				</li>
			);
		case "hardBreak":
			return <br />;
		case "paragraph":
			return (
				<p
					style={style}
					className={node.attrs?.caption ? "doc-caption" : undefined}
				>
					{children}
				</p>
			);
		case "bulletList":
			return <ul>{children}</ul>;
		case "orderedList":
			return (
				<ol
					start={
						typeof node.attrs?.start === "number" ? node.attrs.start : undefined
					}
				>
					{children}
				</ol>
			);
		case "listItem":
			return <li>{children}</li>;
		case "blockquote":
			return <blockquote>{children}</blockquote>;
		case "codeBlock":
			return (
				<pre style={style}>
					<code>{children}</code>
				</pre>
			);
		case "horizontalRule":
			return <hr />;
		case "tableOfContents":
			return (
				<nav className="doc-contents" aria-label={t("share_table_of_contents")}>
					{[...contents.values()].map(({ id, level, text }) => (
						<a
							key={id}
							href={`#${id}`}
							data-level={level}
							onClick={(event) => {
								event.preventDefault();
								event.currentTarget
									.closest("article")
									?.querySelector(`[id="${id}"]`)
									?.scrollIntoView();
							}}
						>
							<span>{text}</span>
							<i />
							<b data-page-of={id} />
						</a>
					))}
				</nav>
			);
		case "pageBreak":
			return (
				<hr
					className="document-page-break"
					aria-label={t("share_page_break")}
				/>
			);
		case "inlineImage":
		case "image": {
			const source = node.attrs?.src;
			const src = safeImageSource(
				typeof source === "string" && images?.has(source)
					? images.get(source)
					: source,
			);
			return src ? (
				<img
					src={src}
					style={
						style.textAlign === "center" || style.textAlign === "right"
							? {
									display: "block",
									marginLeft: "auto",
									marginRight:
										style.textAlign === "center" ? "auto" : undefined,
								}
							: undefined
					}
					width={
						typeof node.attrs?.width === "number" && node.attrs.width > 0
							? node.attrs.width
							: undefined
					}
					height={
						typeof node.attrs?.height === "number" && node.attrs.height > 0
							? node.attrs.height
							: undefined
					}
					alt={
						typeof node.attrs?.alt === "string"
							? node.attrs.alt
							: "Document visual"
					}
				/>
			) : null;
		}
		default:
			return <>{children}</>;
	}
}

/** Headings a saved document needs before its read view lists its contents. */
export const READ_OUTLINE_MIN_HEADINGS = 3;

/**
 * The heading the reader is in: the last one whose top has passed the upper
 * fifth of the viewport, measured as the page scrolls in any scroll container.
 */
export const READ_HEADINGS =
	":scope > :is(h1, h2, h3, h4), :scope > [data-staged-change] > :is(h1, h2, h3, h4)";

export function useReadingHeading(
	article: HTMLElement | null,
	headingCount: number,
): number {
	const [active, setActive] = useState(0);
	useEffect(() => {
		if (!article || headingCount === 0) return;
		let frame = 0;
		const measure = () => {
			frame = 0;
			const headings = article.querySelectorAll<HTMLElement>(READ_HEADINGS);
			const line = window.innerHeight * 0.2;
			let next = 0;
			headings.forEach((heading, index) => {
				if (heading.getBoundingClientRect().top <= line) next = index;
			});
			setActive(next);
		};
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(measure);
		};
		measure();
		window.addEventListener("scroll", schedule, {
			capture: true,
			passive: true,
		});
		window.addEventListener("resize", schedule);
		return () => {
			if (frame) cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedule, { capture: true });
			window.removeEventListener("resize", schedule);
		};
	}, [article, headingCount]);
	return active;
}
