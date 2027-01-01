import { errorMessage } from "../lib/orpc-error";
import { formatCount, formatNameList } from "../lib/format";
import type { ImportedWordComment } from "@tedix/api-contract/schemas/os-output-comments";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import type { OfficeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import type { SheetSourceLocator } from "@tedix/api-contract/schemas/os-sheet-source";
import { Text } from "@/components/kumo/text";
import {
	editableCopyContent,
	editableCopyKind,
	editableCopyTitle,
} from "@/lib/office-file-copy";
import { EditableFileCopy } from "./editable-file-copy";
import {
	DocumentPreview,
	SheetPreview,
	SlidesPreview,
} from "./office-file-preview-formats";

type Loaded =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; content: OfficeFileContent; tracked?: TrackedCopy };
type TrackedCopy = ReturnType<
	typeof import("@/lib/office-word-suggestions").trackedWordCopy
>;

function copyNotice(
	content: OfficeFileContent,
	importedComments: number,
	suggestions: boolean,
) {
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

/**
 * A read-only look at an uploaded spreadsheet, Word document or slide deck,
 * read in the browser from the file itself, with a button that turns it into
 * an editable Tedix sheet, doc or slides file.
 */
export function OfficeFilePreview({
	workspaceId,
	resourceId,
	url,
	filename,
	format,
	allowEditableCopy,
	sourceLocator,
}: {
	workspaceId: string;
	resourceId: string;
	url: string;
	filename: string;
	format: OfficeFileFormat;
	allowEditableCopy: boolean;
	sourceLocator?: Extract<SheetSourceLocator, { kind: "workbook" }>;
}) {
	const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
	// The signed link rotates while the file stays the same; read it once.
	const latestUrl = useRef(url);
	latestUrl.current = url;
	useEffect(() => {
		let cancelled = false;
		setLoaded({ status: "loading" });
		void (async () => {
			try {
				const response = await fetch(latestUrl.current);
				if (!response.ok) throw new Error("The file could not be downloaded.");
				const read = await readOfficeFile(
					new Uint8Array(await response.arrayBuffer()),
					format,
					{
						forEditableCopy: allowEditableCopy,
						reviewWordChanges: allowEditableCopy,
						includeWordFormatting: true,
						includeSheetPictures: true,
					},
				);
				const content =
					allowEditableCopy &&
					read.kind === "sheet" &&
					read.sheets.some((sheet) => sheet.formulas.length > 0)
						? (
								await import("@tedix/api-contract/utils/workbook-uncalculated")
							).keepUncalculatedValues(read)
						: read;
				const tracked =
					allowEditableCopy &&
					content.kind === "document" &&
					content.wordRevisions
						? (await import("@/lib/office-word-suggestions")).trackedWordCopy(
								content,
							)
						: undefined;
				if (!cancelled) setLoaded({ status: "ready", content, tracked });
			} catch (error) {
				if (!cancelled)
					setLoaded({
						status: "error",
						message:
							error instanceof Error
								? errorMessage(error, "The file could not be read.")
								: "The file could not be read.",
					});
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [workspaceId, resourceId, format, allowEditableCopy]);

	if (loaded.status === "loading")
		return (
			<Text as="p" role="body" tone="secondary">
				Reading file…
			</Text>
		);
	if (loaded.status === "error")
		return (
			<Text as="p" role="body">
				{loaded.message} Download it to open it.
			</Text>
		);
	const { content, tracked } = loaded;
	const revisions =
		allowEditableCopy && content.kind === "document"
			? content.wordRevisions
			: undefined;
	if (revisions === "requiresWord" || (revisions && !tracked)) {
		return (
			<Text as="p" role="body" tone="warning">
				Tedix can’t keep all the tracked changes in this file. Download the
				original to review the changes in Word. To make an editable Tedix copy,
				resolve the changes in Word and upload a new file.
			</Text>
		);
	}
	return (
		<div className="grid min-w-0 gap-3" data-office-preview={content.kind}>
			{content.kind === "document" && revisions && (
				<>
					<Text as="h2" role="section" weight="semibold">
						Review tracked changes
					</Text>
					<div className="grid min-w-0 gap-4 md:grid-cols-2">
						<section
							aria-label="Previous text"
							className="grid min-w-0 content-start gap-2"
						>
							<Text as="h3" role="label" weight="semibold">
								Previous text
							</Text>
							<DocumentPreview blocks={revisions.previousBlocks} />
						</section>
						<section
							aria-label="Proposed text"
							className="grid min-w-0 content-start gap-2"
						>
							<Text as="h3" role="label" weight="semibold">
								Proposed text
							</Text>
							<DocumentPreview blocks={content.blocks} />
						</section>
					</div>
				</>
			)}
			{allowEditableCopy && (
				<EditableCopy
					workspaceId={workspaceId}
					resourceId={resourceId}
					filename={filename}
					content={content}
					tracked={tracked}
				/>
			)}
			{!allowEditableCopy &&
				content.chartWarnings?.map((warning) => (
					<Text key={warning} as="p" role="body" tone="warning">
						{warning}
					</Text>
				))}
			{content.kind === "sheet" ? (
				<SheetPreview content={content} sourceLocator={sourceLocator} />
			) : content.kind === "document" ? (
				!revisions && <DocumentPreview blocks={content.blocks} />
			) : (
				<SlidesPreview content={content} />
			)}
			{content.truncated && (
				<Text as="p" role="caption" tone="secondary">
					This file is larger than Tedix reads at once, so only its start is
					shown.
				</Text>
			)}
		</div>
	);
}

function EditableCopy({
	workspaceId,
	resourceId,
	filename,
	content,
	tracked,
}: {
	workspaceId: string;
	resourceId: string;
	filename: string;
	content: OfficeFileContent;
	tracked: TrackedCopy | undefined;
}) {
	const wordCopy = useMemo(() => {
		if (content.format !== "docx") return undefined;
		if (tracked) return tracked;
		const comments: ImportedWordComment[] = [];
		return { body: editableCopyContent(content, comments), comments };
	}, [content, tracked]);
	const notice = copyNotice(
		content,
		wordCopy?.comments.length ?? 0,
		!!tracked?.body.suggested,
	);
	return (
		<EditableFileCopy
			workspaceId={workspaceId}
			resourceId={resourceId}
			title={editableCopyTitle(filename)}
			kind={editableCopyKind(content)}
			{...notice}
			prepare={() => ({
				content: wordCopy?.body ?? editableCopyContent(content),
				comments: wordCopy?.comments,
				excelComments:
					content.kind === "sheet"
						? content.sheets.flatMap((sheet) => sheet.comments ?? [])
						: undefined,
			})}
		/>
	);
}
