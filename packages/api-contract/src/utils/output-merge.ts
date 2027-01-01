import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsDocumentBlock,
	OsRichTextDocument,
} from "@tedix/api-contract/schemas/os-output-document";
import type {
	OsPresentationDeck,
	OsPresentationSlide,
} from "@tedix/api-contract/schemas/os-output-presentation";
import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { refreshOsWorkbookPivots } from "@tedix/api-contract/utils/os-workbook-pivot";
import type { Json } from "@tedix/api-contract/utils/output-merge-diff";
import {
	alignGrids,
	concurrentCellInputs,
	concurrentRowEntries,
} from "@tedix/api-contract/utils/output-merge-grid";
import { mergeJson } from "@tedix/api-contract/utils/output-merge-json";
import type {
	Conflicts,
	MergePreference,
} from "@tedix/api-contract/utils/output-merge-preference";

export type OutputMergeResult =
	| { ok: true; content: OsOutputContent; conflicts: string[] }
	| { ok: false; conflicts: string[]; rowLayoutConflict?: true };

/**
 * Who wins where both changed the same part. Without it a conflict fails the
 * merge; with it the merge succeeds, still listing what was overridden.
 */
export type OutputMergePreference = MergePreference;

/**
 * How to rebuild the simpler copies kept next to a rich body. Each caller
 * passes the functions it already loads, so a small editor bundle does not pull
 * in parsers it never uses. Without a function, that copy merges as is.
 */
export interface OutputMergeOptions {
	prefer?: OutputMergePreference;
	documentBlocks?: (richText: OsRichTextDocument) => OsDocumentBlock[];
	presentationSlides?: (deck: OsPresentationDeck) => OsPresentationSlide[];
}

/**
 * Three-way merge of two saves made from the same output revision.
 *
 * `base` is the revision both people started from, `mine` the save that
 * arrived second and `theirs` the revision already stored. Edits to different
 * parts both land: different cells, slides, slide elements or paragraphs.
 * Two different changes to the same part are a conflict, reported by path,
 * and the caller keeps today's "a newer revision exists" answer.
 *
 * Objects merge key by key. Lists whose items all carry an `id` (sheets,
 * columns, slides, slide elements) merge by id, so a reorder on one side and
 * an edit on the other both survive. Other lists (sheet rows, document
 * paragraphs) merge as sequences: inserts and deletes in different places both
 * apply, and an item both sides changed in place merges recursively.
 *
 * The text of one paragraph merges word by word: two people who changed
 * different words of it both keep their change, formatting included. It is a
 * conflict only where both changed the same words or typed at the same spot.
 */
export function mergeOutputContent(
	base: OsOutputContent,
	mine: OsOutputContent,
	theirs: OsOutputContent,
	options: OutputMergeOptions = {},
): OutputMergeResult {
	const { prefer } = options;
	if (
		base.kind !== mine.kind ||
		base.kind !== theirs.kind ||
		base.kind === "video"
	)
		return { ok: false, conflicts: ["kind"] };
	// A sort can move only part of a row. Neither a positional merge nor a
	// preference for one cell can tell which record an older coordinate meant.
	if (mine.kind === "sheet" && theirs.kind === "sheet") {
		const incoming = new Map(
			theirs.workbook?.sheets.map((sheet) => [sheet.id, sheet]),
		);
		for (const sheet of mine.workbook?.sheets ?? []) {
			const other = incoming.get(sheet.id);
			if (other && sheet.rowLayoutId !== other.rowLayoutId)
				return {
					ok: false,
					conflicts: [`/workbook/sheets/${sheet.id}/rowLayoutId`],
					rowLayoutConflict: true,
				};
		}
	}
	// Even disjoint edits can conflate two bookings in a previously empty row.
	// The editor can ask whether these are separate entries before saving again.
	if (!prefer) {
		const entries = concurrentRowEntries(base, mine, theirs);
		if (entries.length)
			return {
				ok: false,
				conflicts: entries.map(
					({ sheetId, row }) => `/workbook/sheets/${sheetId}/rows/${row}`,
				),
			};
		const cells = concurrentCellInputs(base, mine, theirs);
		if (cells.length)
			return {
				ok: false,
				conflicts: cells.map(
					({ sheetId, row, column }) =>
						`/workbook/sheets/${sheetId}/rows/${row}/${column}/input`,
				),
			};
	}
	const derived = derivedKeys(options, base, mine, theirs);
	const strip = (content: OsOutputContent) =>
		Object.fromEntries(
			Object.entries(content).filter(([key]) => !derived.includes(key)),
		) as unknown as Json;
	const conflicts: Conflicts = Object.assign([], { prefer });
	const [from, left, right] = alignGrids(base, mine, theirs);
	const merged = mergeJson(
		strip(from),
		strip(left),
		strip(right),
		"",
		conflicts,
	);
	if (conflicts.length > 0 && !prefer) return { ok: false, conflicts };
	const mergedContent = merged as OsOutputContent;
	const refreshedContent =
		mergedContent.kind === "sheet" && mergedContent.workbook
			? {
					...mergedContent,
					workbook: refreshOsWorkbookPivots(mergedContent.workbook),
				}
			: mergedContent;
	return {
		ok: true,
		content: project(refreshedContent, options),
		conflicts: [...conflicts],
	};
}

/**
 * Fields recomputed from the canonical body. Merging them as well would turn
 * every pair of edits into a conflict on the projection.
 */
function derivedKeys(
	options: OutputMergeOptions,
	...contents: OsOutputContent[]
): string[] {
	if (
		options.documentBlocks &&
		contents.every((c) => c.kind === "document" && c.richText)
	)
		return ["blocks"];
	if (contents.every((c) => c.kind === "sheet" && c.workbook))
		return ["columns", "rows"];
	if (
		options.presentationSlides &&
		contents.every((c) => c.kind === "presentation" && c.deck)
	)
		return ["slides"];
	return [];
}

function project(
	content: OsOutputContent,
	options: OutputMergeOptions,
): OsOutputContent {
	if (content.kind === "document" && content.richText && options.documentBlocks)
		return { ...content, blocks: options.documentBlocks(content.richText) };
	if (content.kind === "sheet" && content.workbook)
		return { ...content, ...projectSheet(content.workbook) };
	if (
		content.kind === "presentation" &&
		content.deck &&
		options.presentationSlides
	)
		return { ...content, slides: options.presentationSlides(content.deck) };
	return content;
}

/** The active sheet's labels and cached values, as the flat sheet fields hold them. */
export function projectSheet(workbook: OsWorkbook) {
	const active =
		workbook.sheets.find((sheet) => sheet.id === workbook.activeSheetId) ??
		workbook.sheets[0]!;
	return {
		columns: active.columns.map((column) => column.label),
		rows: active.rows.map((row) =>
			active.columns.map((_, index) => row[index]?.value ?? null),
		),
	};
}
