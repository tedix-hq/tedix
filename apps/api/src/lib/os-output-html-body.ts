import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsDocumentLook,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import type {
	OsPresentationElement,
	OsPresentationSlide,
	OsPresentationTheme,
} from "@tedix/api-contract/schemas/os-output-presentation";
import type { OsSheetCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { lookFooter } from "@tedix/api-contract/utils/os-document-look";
import { richTextFromBlocks } from "@tedix/api-contract/utils/os-document";
import {
	type ExportedWorkspaceFile,
	isExportImage,
	renderRichText,
	safeCssColor,
} from "@tedix/api-contract/utils/os-document-html";
import {
	type PresentationAppearance,
	slideBackgroundMarkup,
	slideConnectorElements,
	slideCss,
	slideDeckLogo,
	slideElementMarkup,
	slideElementStyle,
} from "@tedix/api-contract/utils/presentation-style";
import {
	externalWorkbookLink,
	workbookCellLink,
	workbookLinkLocation,
} from "@tedix/api-contract/utils/workbook-links";
import { refreshWorkbookDisplayCaches } from "@tedix/api-contract/utils/workbook-formulas";
import { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";
import { workbookPicturesByCell } from "@tedix/api-contract/utils/workbook-pictures";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { escapeHtml } from "@tedix/chat-transport/escape-html";

function renderSheetCell(cell: OsSheetCell): string {
	if (cell === null) return "<td></td>";
	if (typeof cell === "number") {
		return `<td class="num">${escapeHtml(String(cell))}</td>`;
	}
	return `<td>${sheetLinkText(String(cell), externalWorkbookLink(cell))}</td>`;
}

function sheetLinkText(text: string, href?: string) {
	const label = escapeHtml(text || href || "");
	return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
}

function renderWorkbook(
	content: Extract<OsOutputContent, { kind: "sheet" }>,
): string {
	if (!content.workbook) {
		const head = content.columns
			.map((column) => `<th>${escapeHtml(column)}</th>`)
			.join("");
		const body = content.rows
			.map(
				(row) =>
					`<tr>${content.columns.map((_, index) => renderSheetCell(row[index] ?? null)).join("")}</tr>`,
			)
			.join("");
		return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
	}
	const workbook = refreshWorkbookDisplayCaches(content.workbook);
	const sheetIndices = new Map(
		workbook.sheets.map((sheet, index) => [sheet.name.toLowerCase(), index]),
	);
	const hiddenBySheet = workbook.sheets.map(invisibleRows);
	const linkHref = (link: string | undefined, sheetIndex: number) => {
		const location = link ? workbookLinkLocation(link) : undefined;
		if (!location) return link;
		const index = location.name
			? sheetIndices.get(location.name.toLowerCase())
			: sheetIndex;
		if (index === undefined) return;
		const sheet = workbook.sheets[index]!;
		if (
			!sheet.hidden &&
			!hiddenBySheet[index]!.has(location.row) &&
			!sheet.hiddenColumns?.includes(location.column) &&
			location.row < sheet.rows.length &&
			location.column < sheet.columns.length
		)
			return `#cell-${index}-${location.row}-${location.column}`;
	};
	const anchors = new Set<string>();
	for (const [index, sheet] of workbook.sheets.entries())
		for (const row of sheet.rows)
			for (const cell of row) {
				const link = workbookCellLink(cell);
				const href = link?.startsWith("#") ? linkHref(link, index) : undefined;
				if (href) anchors.add(href);
			}
	return workbook.sheets
		.map((sheet, sheetIndex) => {
			if (sheet.hidden) return "";
			const hiddenRows = hiddenBySheet[sheetIndex]!;
			const columns = sheet.columns
				.map((_, index) => index)
				.filter((index) => !sheet.hiddenColumns?.includes(index));
			const headers = workbookColumnHeaders(sheet.columns);
			const head = columns.some((index) => headers[index] != null)
				? columns
						.map((index) => `<th>${escapeHtml(headers[index] ?? "")}</th>`)
						.join("")
				: "";
			const formatOf = cellFormats(sheet);
			const picturesByCell = workbookPicturesByCell(sheet.pictures);
			const rows = sheet.rows
				.map((row, rowIndex) =>
					hiddenRows.has(rowIndex)
						? ""
						: `<tr>${columns
								.map((index) => {
									const cell = row[index];
									const value = cell?.value ?? null;
									const format = formatOf(cell, rowIndex, index);
									const declarations = [
										format?.fontSize ? `font-size:${format.fontSize}px` : "",
										format?.bold ? "font-weight:700" : "",
										format?.italic ? "font-style:italic" : "",
										format?.underline ? "text-decoration:underline" : "",
										format?.horizontalAlign
											? `text-align:${format.horizontalAlign}`
											: "",
										safeCssColor(format?.fillColor)
											? `background:${safeCssColor(format?.fillColor)}`
											: "",
										safeCssColor(format?.textColor)
											? `color:${safeCssColor(format?.textColor)}`
											: "",
									]
										.filter(Boolean)
										.join(";");
									const className =
										typeof value === "number" ? ' class="num"' : "";
									const href = linkHref(workbookCellLink(cell), sheetIndex);
									const label = formatWorkbookNumber(cell ?? null, workbook);
									const cellId = `cell-${sheetIndex}-${rowIndex}-${index}`;
									const id = anchors.has(`#${cellId}`) ? ` id="${cellId}"` : "";
									const pictures =
										picturesByCell
											.get(`${rowIndex}:${index}`)
											?.map(({ src, alt, width, height }) =>
												isExportImage(src)
													? `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt || "Spreadsheet picture")}" style="display:block;width:${width}px;max-width:100%;aspect-ratio:${width}/${height};max-height:180mm;object-fit:contain">`
													: "",
											)
											.join("") ?? "";
									return `<td${id}${className}${declarations ? ` style="${declarations}"` : ""}>${sheetLinkText(label, href)}${pictures}</td>`;
								})
								.join("")}</tr>`,
				)
				.join("");
			return `<section class="sheet"><h2>${escapeHtml(sheet.name)}</h2><table>${head ? `<thead><tr>${head}</tr></thead>` : ""}<tbody>${rows}</tbody></table></section>`;
		})
		.join("");
}

function renderSlide(slide: OsPresentationSlide): string {
	const bullets =
		slide.bullets.length > 0
			? `<ul>${slide.bullets.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join("")}</ul>`
			: "";
	return `<section class="slide"><h2>${escapeHtml(slide.title)}</h2>${bullets}</section>`;
}

function renderDeckElement(
	element: OsPresentationElement,
	organization: PresentationAppearance,
	theme?: OsPresentationTheme,
): string {
	const source = element.src;
	const safe =
		source && !isExportImage(source) ? { ...element, src: undefined } : element;
	const link = externalWorkbookLink(element.link);
	const declarations = slideCss({
		position: "absolute",
		...slideElementStyle(element, "pixels", organization, theme),
		whiteSpace: "pre-wrap",
		overflowWrap: "break-word",
		overflow: "hidden",
	});
	const overlay = link
		? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(element.text || link)}" style="position:absolute;inset:0"></a>`
		: "";
	return `<div style="${declarations}">${overlay}${slideElementMarkup(safe, "pixels", organization, true)}</div>`;
}

function renderDeck(
	content: Extract<OsOutputContent, { kind: "presentation" }>,
	organization: PresentationAppearance,
	omitSkippedSlides: boolean,
): string {
	if (!content.deck)
		return content.slides
			.filter((slide) => !omitSkippedSlides || !slide.skipped)
			.map(renderSlide)
			.join("");
	const safeOrganization = {
		...organization,
		slideColors: content.deck.theme,
		logoUrl:
			organization.logoUrl && isExportImage(organization.logoUrl)
				? organization.logoUrl
				: undefined,
	};
	const deck = content.deck;
	return deck.slides
		.map((slide, index) => {
			if (omitSkippedSlides && slide.skipped) return "";
			const logo = slideDeckLogo(deck, index);
			return `<section class="canvas-slide" style="${slideCss({ background: slide.background })}">${slideBackgroundMarkup({ ...slide, backgroundImage: slide.backgroundImage && isExportImage(slide.backgroundImage) ? slide.backgroundImage : undefined }, "pixels", safeOrganization, logo && isExportImage(logo.src) ? logo : undefined, { theme: deck.theme, index })}${slideConnectorElements(
				slide.elements,
			)
				.map((element) =>
					renderDeckElement(element, safeOrganization, deck.theme),
				)
				.join("")}</section>`;
		})
		.join("");
}

function renderLetterhead(look: OsDocumentLook | undefined): string {
	const logo =
		look?.logo && isExportImage(look.logo.src) ? look.logo : undefined;
	const address = look?.letterhead?.trim();
	if (!logo && !address) return "";
	return `<header class="doc-letterhead" data-logo="${logo?.position ?? "none"}">${logo ? `<img src="${escapeHtml(logo.src)}" alt="" style="width:${logo.width}px">` : ""}${address ? `<div>${escapeHtml(address)}</div>` : ""}</header>`;
}

/** For the page on a screen; on paper the footer is in the page margin. */
function renderLetterFooter(look: OsDocumentLook | undefined): string {
	const columns = lookFooter(look);
	return columns.length
		? `<footer class="doc-letterfoot">${columns.map((text) => `<div>${escapeHtml(text)}</div>`).join("")}</footer>`
		: "";
}

export function renderOutputBody(
	content: OsOutputContent,
	organization: PresentationAppearance,
	omitSkippedSlides = false,
	workspaceFiles?: ReadonlyMap<OsRichTextNode, ExportedWorkspaceFile>,
): string {
	switch (content.kind) {
		case "document":
			return `${renderLetterhead(content.appearance?.look)}<article>${renderRichText((content.richText ?? richTextFromBlocks(content.blocks)).content, workspaceFiles)}</article>${renderLetterFooter(content.appearance?.look)}`;
		case "sheet":
			return renderWorkbook(content);
		case "presentation":
			return renderDeck(content, organization, omitSkippedSlides);
		case "video":
			return `<article><p>${escapeHtml(content.caption ?? "MP4 video output")}</p><p>Render ${escapeHtml(content.renderId)}</p></article>`;
	}
}
