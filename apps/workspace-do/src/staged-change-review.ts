import {
	repeatText,
	TaskRepeatSchema,
} from "@tedix/api-contract/utils/task-repeat";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	deletedRows,
	type RowRanges,
	type SheetChange,
	type SheetFilterRule,
	sheetChanges,
} from "@tedix/api-contract/utils/sheet-changes";
import type { OutputDetail } from "./data-port";
import type { StagedWorkState } from "./staged-change-store";

const KIND_LABEL: Record<string, string> = {
	document: "document",
	sheet: "sheet",
	presentation: "presentation",
	video: "video",
};

const isDocumentTable = (
	value: unknown,
): value is { headers: string[]; rows: string[][] } =>
	!!value &&
	typeof value === "object" &&
	"type" in value &&
	value.type === "table" &&
	"headers" in value &&
	"rows" in value;

/** The words on the slides and in the notes, without colors or positions. */
function slideLines(
	content: Extract<OsOutputContent, { kind: "presentation" }>,
) {
	const texts = content.slides.flatMap((slide, index) => [
		slide.title,
		...slide.bullets,
		...(content.deck?.slides[index]?.elements ?? []).flatMap(
			({ text, props }) => [
				text,
				props?.eyebrow,
				props?.title,
				props?.body,
				props?.label,
				props?.chart?.title,
				...(props?.rows ?? []).map((row) => row.join(" · ")),
			],
		),
		slide.notes,
	]);
	return texts
		.flatMap((text) => (typeof text === "string" ? text.split("\n") : []))
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Text lines of a file's content, for a short before/after comparison. */
function contentLines(content: OsOutputContent | null | undefined) {
	if (content?.kind === "presentation") return slideLines(content);
	const lines: string[] = [];
	const visit = (value: unknown, key?: string) => {
		if (typeof value === "string") {
			const text = value.trim();
			if (
				text &&
				!text.startsWith("data:") &&
				key !== "type" &&
				key !== "kind" &&
				key !== "id" &&
				key !== "style"
			)
				lines.push(text);
		} else if (typeof value === "number" && key !== "level") {
			lines.push(String(value));
		} else if (Array.isArray(value)) value.forEach((item) => visit(item));
		else if (isDocumentTable(value))
			// A row reads as one line: the task beside its owner and date.
			for (const row of [value.headers, ...value.rows])
				visit(row.map((cell) => cell.trim() || "–").join(" · "));
		else if (value && typeof value === "object")
			for (const [inner, item] of Object.entries(value))
				// A document's rich text repeats its blocks.
				if (
					inner !== "richText" &&
					inner !== "suggested" &&
					inner !== "attrs" &&
					inner !== "marks" &&
					inner !== "look" &&
					inner !== "typeface"
				)
					visit(item, inner);
	};
	visit(content);
	if (content?.kind === "document" && content.appearance?.look)
		lines.push("Uses a saved look");
	return lines;
}

/** At most this many changes, or added and removed lines, are on the card. */
const DIFF_LINES = 6;
/** At most this much of one text is on the card; the preview has all of it. */
const DIFF_TEXT = 200;

const shorten = (text: string, max = DIFF_TEXT) =>
	text.length > max ? `${text.slice(0, max)}…` : text;

interface StagedDiff {
	added: string[];
	removed: string[];
	moreAdded?: number;
	moreRemoved?: number;
}

export function contentDiff(
	before: OsOutputContent | null | undefined,
	after: OsOutputContent | null | undefined,
): StagedDiff {
	const count = (lines: string[]) => {
		const map = new Map<string, number>();
		for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
		return map;
	};
	const was = contentLines(before);
	const now = contentLines(after);
	const wasCount = count(was);
	const nowCount = count(now);
	const only = (lines: string[], other: Map<string, number>) => {
		const left = new Map(other);
		return lines.filter((line) => {
			const n = left.get(line) ?? 0;
			if (n > 0) {
				left.set(line, n - 1);
				return false;
			}
			return true;
		});
	};
	// Slides repeat text in derived fields: show each line once.
	const shown = (lines: string[]) =>
		after?.kind === "document" ? lines : [...new Set(lines)];
	const added = shown(only(now, wasCount));
	const removed = shown(only(was, nowCount));
	if (
		!added.length &&
		!removed.length &&
		((before?.kind === "presentation" &&
			after?.kind === "presentation" &&
			JSON.stringify(before) !== JSON.stringify(after)) ||
			(before?.kind === "document" &&
				after?.kind === "document" &&
				JSON.stringify(before.blocks) !== JSON.stringify(after.blocks)))
	)
		added.push("Same words; the order, look or layout changes");
	return {
		added: added.slice(0, DIFF_LINES).map((line) => shorten(line)),
		removed: removed.slice(0, DIFF_LINES).map((line) => shorten(line)),
		...(added.length > DIFF_LINES
			? { moreAdded: added.length - DIFF_LINES }
			: {}),
		...(removed.length > DIFF_LINES
			? { moreRemoved: removed.length - DIFF_LINES }
			: {}),
	};
}

/** The first changes to a sheet, and exactly how many more saving it makes. */
export interface StagedSheetDiff {
	changes: SheetChange[];
	more?: number;
	/** A text or list above is cut; the preview has all of it. */
	shortened?: true;
}

export function sheetDiff(
	before: Extract<OsOutputContent, { kind: "sheet" }>,
	after: Extract<OsOutputContent, { kind: "sheet" }>,
): StagedSheetDiff {
	const all = sheetChanges(before, after);
	let shortened = false;
	const text = (value: string) => {
		if (value.length > DIFF_TEXT) shortened = true;
		return shorten(value);
	};
	const first = <T>(list: T[]) => {
		if (list.length > DIFF_LINES) shortened = true;
		return list.slice(0, DIFF_LINES);
	};
	const rules = (list: SheetFilterRule[]) =>
		list.map((rule): SheetFilterRule =>
			rule.kind === "values"
				? {
						...rule,
						column: text(rule.column),
						values: first(rule.values).map((value) => value && text(value)),
						...(rule.values.length > DIFF_LINES
							? { more: rule.values.length - DIFF_LINES }
							: {}),
					}
				: { ...rule, column: text(rule.column) },
		);
	const rows = ({ count, ranges }: RowRanges): RowRanges => ({
		count,
		ranges: first(ranges),
	});
	const changes = all.slice(0, DIFF_LINES).map((change): SheetChange => {
		switch (change.kind) {
			case "filter":
				return {
					...change,
					rules: change.rules && rules(change.rules),
					...(change.was ? { was: rules(change.was) } : {}),
					...(change.staysVisible
						? { staysVisible: rows(change.staysVisible) }
						: {}),
					...(change.hiddenUnread
						? { hiddenUnread: rows(change.hiddenUnread) }
						: {}),
				};
			case "cell":
				return {
					...change,
					...(change.row ? { row: text(change.row) } : {}),
					before: text(change.before),
					after: text(change.after),
				};
			case "formats":
				if (!change.detail) return change;
				return {
					...change,
					detail: {
						...change.detail,
						edits: change.detail.edits.map(({ before, after, field }) => ({
							field,
							before: typeof before === "string" ? text(before) : before,
							after: typeof after === "string" ? text(after) : after,
						})),
					},
				};
			case "column":
				return {
					...change,
					before: text(change.before),
					after: text(change.after),
				};
			case "rowAdded":
			case "rowRemoved":
				return { ...change, text: text(change.text) };
			default:
				return change;
		}
	});
	return {
		changes,
		...(all.length > DIFF_LINES ? { more: all.length - DIFF_LINES } : {}),
		...(shortened ? { shortened: true } : {}),
	};
}

/** At most this much of a new sheet is shown on the card. */
const TABLE_ROWS = 6;
const TABLE_COLUMNS = 8;

/** The first rows of a new sheet, as they will read once it is saved. */
export function sheetTable(
	content: Extract<OsOutputContent, { kind: "sheet" }>,
) {
	const cell = (value: unknown) => shorten(String(value ?? ""), 60);
	return {
		columns: content.columns.slice(0, TABLE_COLUMNS).map(cell),
		rows: content.rows
			.slice(0, TABLE_ROWS)
			.map((row) => row.slice(0, TABLE_COLUMNS).map(cell)),
		...(content.rows.length > TABLE_ROWS
			? { moreRows: content.rows.length - TABLE_ROWS }
			: {}),
		...(content.columns.length > TABLE_COLUMNS
			? { moreColumns: content.columns.length - TABLE_COLUMNS }
			: {}),
		...(content.workbook.sheets.length > 1
			? { moreTabs: content.workbook.sheets.length - 1 }
			: {}),
	};
}

const dayWords = (day: string) =>
	Number.isNaN(Date.parse(day))
		? day
		: new Intl.DateTimeFormat("en-GB", {
				timeZone: "UTC",
				dateStyle: "long",
			}).format(Date.parse(day));

/** One line for the card and the agent: what the staged change does. */
export function stagedTitle(
	change:
		| {
				kind: "output";
				creates: boolean;
				output: OutputDetail;
				edits: number;
				before?: OsOutputContent | null;
		  }
		| {
				kind: "work";
				method: StagedWorkState["method"];
				title: string;
				input: Record<string, unknown>;
		  },
): string {
	if (change.kind === "output") {
		const label = KIND_LABEL[change.output.kind] ?? "file";
		const before = change.before;
		const after = change.output.content;
		if (before?.kind === "sheet" && after?.kind === "sheet") {
			const deleted = deletedRows(sheetChanges(before, after));
			if (deleted)
				return `Accepting will delete ${deleted} ${deleted === 1 ? "row" : "rows"} from “${change.output.title}”`;
		}
		return change.creates
			? `New ${label} “${change.output.title}”`
			: `Edit ${label} “${change.output.title}”${change.edits > 1 ? ` (${change.edits} edits)` : ""}`;
	}
	if (change.method === "create") {
		const { dueDate } = change.input;
		const repeats = TaskRepeatSchema.safeParse(change.input.repeats).data;
		return [
			`New ${change.input.forMe ? "task for you" : "Work Item"} “${change.title}”`,
			typeof dueDate === "string" && `due ${dayWords(dueDate)}`,
			repeats && repeatText(repeats).replace(/^E/, "e"),
		]
			.filter(Boolean)
			.join(", ");
	}
	if (change.method === "comment")
		return `Comment on “${change.title}”: ${String(change.input.body ?? "").slice(0, 120)}`;
	return `Accept “${change.title}”: done when ${String(change.input.doneWhen ?? "").slice(0, 120)}`;
}
