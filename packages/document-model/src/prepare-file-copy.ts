import type { ImportedWordComment } from "@tedix/api-contract/schemas/os-output-comments";
import type { OfficeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import {
	editableCopyContent,
	editableCopyKind,
	editableCopyTitle,
} from "./office-file-copy";

export type TrackedCopy = ReturnType<
	typeof import("./office-word-suggestions").trackedWordCopy
>;

export async function readOfficeCopySource(
	bytes: Uint8Array<ArrayBuffer>,
	format: OfficeFileFormat,
	forEditableCopy: boolean,
) {
	const read = await readOfficeFile(bytes, format, {
		forEditableCopy,
		reviewWordChanges: forEditableCopy,
		includeWordFormatting: true,
		includeSheetPictures: true,
	});
	const content =
		forEditableCopy &&
		read.kind === "sheet" &&
		read.sheets.some((sheet) => sheet.formulas.length > 0)
			? (
					await import("@tedix/api-contract/utils/workbook-uncalculated")
				).keepUncalculatedValues(read)
			: read;
	const tracked =
		forEditableCopy && content.kind === "document" && content.wordRevisions
			? (await import("./office-word-suggestions")).trackedWordCopy(content)
			: undefined;
	return { content, tracked };
}

export function prepareOfficeCopy(
	filename: string,
	content: OfficeFileContent,
	tracked: TrackedCopy | undefined,
	locale = "en",
) {
	const comments: ImportedWordComment[] = tracked?.comments ?? [];
	const wordBody =
		tracked?.body ??
		(content.format === "docx"
			? editableCopyContent(content, comments)
			: undefined);
	return {
		title: editableCopyTitle(filename).slice(0, 120).toWellFormed().trimEnd(),
		kind: editableCopyKind(content),
		...copyNotice(content, comments.length, !!tracked?.body.suggested, locale),
		contentForCopy: () => ({
			content: wordBody ?? editableCopyContent(content),
			comments,
			excelComments:
				content.kind === "sheet"
					? content.sheets.flatMap((sheet) => sheet.comments ?? [])
					: [],
		}),
	};
}

function copyNotice(
	content: OfficeFileContent,
	importedComments: number,
	suggestions: boolean,
	locale: string,
) {
	const formatCount = new Intl.NumberFormat(locale).format;
	const names = new Intl.ListFormat(locale);
	const formatNameList = (items: string[]) => names.format(items);
	const loss = content.copyLosses ?? {};
	const changes: string[] = [];
	const notes: string[] = [];
	if (content.format === "csv") {
		notes.push(
			"Check dates and amounts before sorting or adding them up. Dates come in as text, as do amounts with decimal commas, currency symbols, or quotation marks around them in the CSV.",
		);
		if (
			content.sheets.some((sheet) =>
				sheet.rows.some((row) =>
					row.some(
						(value) =>
							typeof value === "string" &&
							/^\d{1,2}([./-])\d{1,2}\1\d{4}$/.test(value.trim()),
					),
				),
			)
		)
			notes.push(
				"03/04/2027 could mean March 4 or April 3. Use year-month-day (2027-04-03 for April 3) throughout the column.",
			);
	}
	const count = (n: number | undefined, label: string) =>
		n ? `${formatCount(n)} ${label}${n === 1 ? "" : "s"}` : "";
	const list = (...items: string[]) => formatNameList(items.filter(Boolean));
	const edits = list(
		count(loss.insertions, "insertion"),
		count(loss.deletions, "deletion"),
	);
	if (suggestions)
		notes.push(
			`Tracked changes${edits ? ` (${edits})` : ""} stay open in the copy as suggested changes, under the names in the file. Accept or refuse them there.`,
		);
	if (loss.formatting)
		changes.push(
			`${suggestions ? "That includes formatting such as bold or a heading. " : ""}Tracked changes of fonts, spacing and layout are copied as they look now.`,
		);
	const omitted = list(
		content.format === "docx"
			? count(Math.max(0, (loss.comments ?? 0) - importedComments), "comment")
			: "",
		count(loss.endnotes, "endnote"),
		count(loss.headers, "header"),
		count(loss.footers, "footer"),
		count(loss.charts, "chart"),
		count(loss.pictures, "picture"),
		count(loss.backgrounds, "slide background"),
		count(loss.links, "slide link"),
		count(loss.smartArtDrawings, "SmartArt drawing"),
		count(loss.videos, "video"),
		count(loss.sounds, "sound"),
	);
	if (omitted) changes.push(`The copy leaves out ${omitted}.`);
	if (content.format === "pptx" && loss.comments)
		changes.push(
			`The copy and PowerPoint download leave out ${count(loss.comments, "comment")}.`,
		);
	if (content.kind === "sheet" && content.format === "xlsx") {
		if (content.cellPicturesOmitted)
			changes.push(
				"The copy leaves out pictures placed inside cells or loaded by an IMAGE formula.",
			);
		if (content.sheets.some((sheet) => sheet.pictures?.length))
			changes.push(
				"Copied pictures keep their size when you resize rows or columns. PDF and print fit pictures to the page layout.",
			);
	}
	if (content.format === "xlsx") {
		const imported = content.sheets.reduce(
			(total, sheet) => total + (sheet.comments?.length ?? 0),
			0,
		);
		if (imported)
			notes.push(
				`The copy keeps ${formatCount(imported)} ${imported === 1 ? "cell comment or note" : "cell comments or notes"} with the authors’ names. Notes become comments. Choose Excel with comments to include open comments in a download.`,
			);
		if (content.sheets.some((sheet) => sheet.commentDetailsLost))
			changes.push(
				"The copy leaves out note formatting and live mentions. It keeps mention text and available author names. Long messages may be shortened, and unreadable replies are left out.",
			);
		if (loss.comments)
			changes.push(
				`The copy leaves out ${formatCount(loss.comments)} ${loss.comments === 1 ? "Excel comment or note that is" : "Excel comments or notes that are"} resolved, unreadable, or beyond the copy limits.`,
			);
	}
	if (loss.equations)
		changes.push(
			`${count(loss.equations, "equation")} ${loss.equations === 1 ? "becomes" : "become"} plain text on one line, such as 3/4 for a fraction.`,
		);
	if (loss.fields)
		changes.push(
			`${count(loss.fields, "field")} that Word updates by itself, such as a table total or a date, ${loss.fields === 1 ? "keeps its" : "keep their"} last value.`,
		);
	if (loss.cellBorders)
		changes.push(
			"The copy leaves out diagonal and other unsupported cell borders.",
		);
	if (loss.cellFonts)
		changes.push("The copy uses its default font for fonts it can’t read.");
	if (loss.cellTextStyles)
		changes.push(
			"Different fonts or styles within one cell become a single cell format.",
		);
	if (loss.rowColumnStyles)
		changes.push(
			"Formatting for entire rows or columns applies only to cells listed in the Excel file.",
		);
	if (loss.numberFormats)
		changes.push(
			`${count(loss.numberFormats, "cell")} with a special number format ${loss.numberFormats === 1 ? "shows" : "show"} the plain number.`,
		);
	if (loss.hidden)
		changes.push(
			content.kind === "slides"
				? `The copy leaves out ${count(loss.hidden, "hidden shape")}. The uploaded file still has ${loss.hidden === 1 ? "it" : "them"}.`
				: `The copy leaves out hidden text in ${count(loss.hidden, "place")}. The uploaded file still has it.`,
		);
	if (loss.textBoxes)
		changes.push(
			`Text from ${loss.textBoxes === 1 ? "1 text box" : `${formatCount(loss.textBoxes)} text boxes`} follows the paragraph next to it.`,
		);
	if (loss.smartArtDrawings)
		changes.push("Text from SmartArt is copied as slide text.");
	if (loss.headerLayout)
		changes.push(
			"The copy leaves out some content from the first page’s header.",
		);
	if (loss.watermarks) changes.push("The copy leaves out Word watermarks.");
	if (loss.pageTotals)
		changes.push("The copy leaves out the total page count.");
	if (loss.firstPageFooter)
		changes.push(
			"The first page changes. Footer text starts on page two. Page numbers, when enabled, start on page one.",
		);
	if (loss.footerLayout)
		changes.push(
			"The copy uses one plain footer line for all sections. Extra content, layout and custom numbering may change.",
		);
	if (loss.mixedPageOrientation)
		changes.push(
			"The Word file mixes portrait and landscape pages. The copy uses portrait for every page.",
		);
	if (
		content.kind === "sheet" &&
		content.sheets.some(
			(sheet) =>
				sheet.hidden || sheet.hiddenRows?.length || sheet.hiddenColumns?.length,
		)
	)
		notes.push(
			"The copy keeps hidden rows, columns and sheets hidden. Editors can show them again, and Excel downloads still contain them.",
		);
	if (loss.filters)
		changes.push(
			content.kind === "sheet" && content.unsupportedFilters?.length
				? `The copy leaves out these Excel filters: ${list(...content.unsupportedFilters)}.`
				: "The copy leaves out unsupported Excel filters.",
		);
	if (loss.conditionalFormats)
		changes.push(
			"The copy leaves out some conditional formatting, such as color scales, data bars, conditional borders or font names, and rules with their own formulas.",
		);
	if (loss.validationRules)
		changes.push(
			"The copy leaves out unsupported cell rules, including lists that take their choices from other cells.",
		);
	if (loss.textFormats)
		changes.push(
			`Tedix can’t recalculate ${count(loss.textFormats, "TEXT formula")} with unsupported date or time formats.`,
		);
	if (loss.uncalculated) {
		const parts = (content.kind === "sheet" && content.uncalculatedParts) || [];
		const shown =
			parts.length > 5 ? [...parts.slice(0, 5), "other functions"] : parts;
		changes.push(
			`Tedix can’t calculate ${parts.length ? `formulas with ${formatNameList(shown)}` : "some formulas"}. ${loss.uncalculated === 1 ? "1 cell keeps its last saved value and no longer updates" : `${formatCount(loss.uncalculated)} cells keep their last saved values and no longer update`}.`,
		);
	}
	if (loss.namedFormulas)
		changes.push(
			`The copy keeps any saved values for ${count(loss.namedFormulas, "formula")} using Excel names that can’t be copied, such as links to another file.`,
		);
	if (
		content.format === "xlsx" &&
		content.sheets.some((sheet) =>
			sheet.cellFormats?.some(
				({ format }) =>
					format.numberFormat === "date" || format.numberFormat === "datetime",
			),
		)
	)
		changes.push(
			"Dates stay usable in formulas, but their display format may change.",
		);
	if (
		content.kind === "document" &&
		content.blocks.some((block) =>
			block.type === "table"
				? block.richCells?.some((cell) =>
						cell.parts.some((part) => part.type === "footnote"),
					)
				: block.parts?.some((part) => part.type === "footnote"),
		)
	)
		notes.push(
			"Footnotes appear inline in the copy and as footnotes in Word exports.",
		);
	if (loss.mergedRanges && content.format === "xlsx")
		changes.push(
			`${count(loss.mergedRanges, "merged cell")} ${loss.mergedRanges === 1 ? "appears" : "appear"} as separate cells in Tedix. An Excel download merges them again, unless you fill the covered cells or insert or delete rows or columns inside.`,
		);
	if (loss.mergedRanges && content.format === "docx")
		changes.push(
			`This file has ${count(loss.mergedRanges, "merged table cell")}. Cells merged across columns can stay merged. Cells merged down rows may separate.`,
		);
	if (loss.listItems)
		changes.push(
			`The copy keeps ${count(loss.listItems, "list item")} as text, including the original labels.`,
		);
	if (
		content.kind === "slides" &&
		content.slides.some((slide) => slide.tables?.length)
	)
		changes.push(
			"Tables keep supported cell fonts, solid colors and border colors. Theme-based styles, mixed formatting inside a cell, and border weights and patterns may change.",
		);
	if (loss.tables)
		changes.push(`The copy turns ${count(loss.tables, "table")} into text.`);
	if (loss.animations)
		changes.push(
			`Animations and transitions are lost on ${count(loss.animations, "slide")}.`,
		);
	if (content.format === "docx") {
		const links = list(
			loss.bookmarkLinks
				? `${count(loss.bookmarkLinks, "link")} within this file`
				: "",
			loss.unsupportedLinks
				? `${count(loss.unsupportedLinks, "link")} with unsupported or missing addresses`
				: "",
		);
		if (links) changes.push(`The copy keeps the text but leaves out ${links}.`);
		if (loss.tableStyles)
			changes.push(
				"Tables keep supported column widths and solid cell fills. Borders, colors supplied by a table style and some column widths may change.",
			);
		if (
			content.kind === "document" &&
			content.blocks.some((block) => block.type === "heading")
		)
			changes.push(
				"Headings keep supported colors, text sizes and spacing above and below. Line spacing, automatic spacing and some style settings may change.",
			);
		if (importedComments)
			notes.push(
				`The copy imports ${count(importedComments, "open comment")}. Choose Word with comments to include open comments in a Word export.`,
			);
		if (content.kind === "document" && content.wordAppearance?.look?.font)
			notes.push(
				`The copy keeps the font ${content.wordAppearance.look.font}. A device without it shows a similar one.`,
			);
	}
	if (loss.slideLayouts)
		changes.push(
			`The copy uses a title and list for ${count(loss.slideLayouts, "slide")} whose layout couldn't be read.`,
		);
	if (loss.slideContent)
		changes.push(
			`Some content on ${count(loss.slideContent, "slide")} couldn't be placed or exceeded the copy limits. Text that fits is kept in the slide notes.`,
		);
	if (content.format === "pptx")
		changes.push("Effects such as shadows and gradients may change.");
	if (content.truncated)
		changes.push("Only the start of this file can be copied.");
	changes.push(...(content.chartWarnings ?? []));
	return { changes, notes };
}
