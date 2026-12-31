import {
	repeatText,
	TaskRepeatSchema,
} from "@tedix/api-contract/utils/task-repeat";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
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
		.map((line) => line.trim().slice(0, 200))
		.filter(Boolean)
		.slice(0, 400);
}

/** Text lines of a file's content, for a short before/after comparison. */
function contentLines(content: OsOutputContent | null | undefined) {
	if (content?.kind === "presentation") return slideLines(content);
	const lines: string[] = [];
	const visit = (value: unknown, key?: string) => {
		if (lines.length >= 400) return;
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
				lines.push(text.slice(0, 200));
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

/** At most this many added and removed lines are shown on the card. */
const DIFF_LINES = 6;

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
	// Slides and sheets repeat text in derived fields: show each line once.
	const added = [...new Set(only(now, wasCount))];
	const removed = [...new Set(only(was, nowCount))];
	if (
		!added.length &&
		!removed.length &&
		before &&
		after?.kind === "presentation" &&
		JSON.stringify(before) !== JSON.stringify(after)
	)
		added.push("Same words; the order, look or layout changes");
	return {
		added: added.slice(0, DIFF_LINES),
		removed: removed.slice(0, DIFF_LINES),
		...(added.length > DIFF_LINES
			? { moreAdded: added.length - DIFF_LINES }
			: {}),
		...(removed.length > DIFF_LINES
			? { moreRemoved: removed.length - DIFF_LINES }
			: {}),
	};
}

/** At most this much of a new sheet is shown on the card. */
const TABLE_ROWS = 6;
const TABLE_COLUMNS = 8;

/** The first rows of a new sheet, as they will read once it is saved. */
export function sheetTable(
	content: Extract<OsOutputContent, { kind: "sheet" }>,
) {
	const cell = (value: unknown) => String(value ?? "").slice(0, 60);
	return {
		columns: content.columns.slice(0, TABLE_COLUMNS).map(cell),
		rows: content.rows
			.slice(0, TABLE_ROWS)
			.map((row) => row.slice(0, TABLE_COLUMNS).map(cell)),
		...(content.rows.length > TABLE_ROWS
			? { moreRows: content.rows.length - TABLE_ROWS }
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
			const previous = before.workbook.sheets;
			const next = after.workbook.sheets;
			const deleted = previous.reduce((count, sheet) => {
				// A replacement supplied as plain rows gets a fresh single-tab workbook.
				const tab =
					previous.length === 1 && next.length === 1
						? next[0]
						: next.find((t) => t.id === sheet.id);
				return count + Math.max(0, sheet.rows.length - (tab?.rows.length ?? 0));
			}, 0);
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
