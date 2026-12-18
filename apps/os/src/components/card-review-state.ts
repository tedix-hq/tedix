import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { SheetBody } from "@tedix/api-contract/utils/card-review-sheet";

export type Cell = string | number | boolean | null;
export type SheetState = { body: SheetBody; revision: number };

export const SNOOZE_STORAGE_KEY = "tedix.cardReview.snoozes";

export function readSnoozes(key: string | null): Record<string, string> {
	if (!key) return {};
	try {
		const raw = localStorage.getItem(key);
		const parsed: unknown = raw ? JSON.parse(raw) : {};
		if (!parsed || typeof parsed !== "object") return {};
		const now = new Date().toISOString();
		return Object.fromEntries(
			Object.entries(parsed as Record<string, unknown>).filter(
				(entry): entry is [string, string] =>
					typeof entry[1] === "string" && entry[1] > now,
			),
		);
	} catch {
		return {};
	}
}

export function writeSnoozes(
	key: string | null,
	value: Record<string, string>,
) {
	if (!key) return;
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Snoozes are a per-viewer convenience; a blocked store only loses them.
	}
}

export function sheetState(
	content: OsOutputContent | undefined,
	revision: number | undefined,
): SheetState | null {
	if (!content || content.kind !== "sheet" || revision === undefined)
		return null;
	return {
		body: { columns: content.columns, rows: content.rows },
		revision,
	};
}

type ReadState = { isError: boolean; error: unknown };
export type CardReadFailure = {
	label: string;
	/** The sheet title; absent when the source's workspace itself failed. */
	sheet?: string;
	denied: boolean;
	error: unknown;
};

/** Settled failures of the reads that carry cards, named by their source. */
export function cardReadFailures(
	sources: readonly CardReviewSource[],
	outputLists: readonly ReadState[],
	cardSheets: readonly {
		sourceIndex: number;
		title: string;
		query?: ReadState;
	}[],
): CardReadFailure[] {
	const denied = (error: unknown) =>
		["FORBIDDEN", "NOT_FOUND"].includes(
			(error as { code?: string } | null)?.code ?? "",
		);
	return [
		...sources.flatMap((source, index) => {
			const query = outputLists[index];
			return query?.isError
				? [
						{
							label: source.label,
							denied: denied(query.error),
							error: query.error,
						},
					]
				: [];
		}),
		...cardSheets.flatMap(({ sourceIndex, title, query }) =>
			query?.isError
				? [
						{
							label: sources[sourceIndex]?.label ?? title,
							sheet: title,
							denied: denied(query.error),
							error: query.error,
						},
					]
				: [],
		),
	];
}

/** A verdict written into a card row, with the cells it replaced. */
export type VerdictWrite = {
	kind: "write";
	label: string;
	outputId: string;
	rowIndex: number;
	previous: Record<string, Cell>;
	counted: keyof Tally | null;
	learningEventId?: string;
};

/** A card decided in this session, kept so it can be reopened. */
export type DecidedEntry = VerdictWrite & { cardKey: string; title: string };

export type UndoEntry =
	| VerdictWrite
	| { kind: "snooze"; label: string; key: string }
	| { kind: "skip"; label: string; key: string };

export type Tally = { useful: number; notUseful: number; doIt: number };
