/**
 * Reads tasks out of what other tools export: CSV from Trello, Asana, Linear,
 * Notion or a spreadsheet, an Excel sheet, Trello's own JSON, or a plain list.
 * It only reads and proposes; the person decides what each column means.
 */
import { isRecord } from "./is-record";
import type { ImportedTaskComment } from "../schemas/work-item-import";
import { readCsv } from "./office-csv";
import {
	OFFICE_READ_LIMITS,
	type OfficeCell,
	readOfficeFile,
} from "./office-file-read";

export type ImportTool = "trello" | "asana" | "linear" | "notion" | "sheet";
export type ImportColumn =
	| "title"
	| "description"
	| "due"
	| "start"
	| "person"
	| "email"
	| "priority"
	| "status"
	| "labels"
	| "comments"
	| "commentAuthor"
	| "commentDate"
	| "finished"
	| "id"
	/** Kept as a line in the details. */
	| "note"
	| "skip";

export interface ImportTable {
	tool: ImportTool;
	headers: string[];
	rows: string[][];
	columns: ImportColumn[];
}

export type DateOrder = "day" | "month";

export interface ImportedTask {
	/** Row in the table, for a list that keeps the file's order. */
	row: number;
	key: string;
	title: string;
	description: string;
	/** The name or email address the other tool has for who does it. */
	person: string;
	dueDate?: string;
	startDate?: string;
	priority?: "urgent" | "high" | "normal" | "low";
	list: string;
	labels: string[];
	groupId?: string;
	comments: ImportedTaskComment[];
	detailFields: string[];
	finished: boolean;
}

export interface ImportedTaskGroup {
	/** The first importable row's existing key, whichever version is chosen. */
	key: string;
	rows: number[];
	versions: ImportedTask[];
}

type ImportMappings = {
	groups?: ReadonlyMap<string, string>;
	priorities?: ReadonlyMap<string, NonNullable<ImportedTask["priority"]>>;
};

const TOOL_NAMES: Record<ImportTool, string> = {
	trello: "Trello",
	asana: "Asana",
	linear: "Linear",
	notion: "Notion",
	sheet: "the file",
};
export const importToolName = (tool: ImportTool) => TOOL_NAMES[tool];

/** Column names as the tools write them, in lower case. */
const KNOWN: Partial<Record<ImportColumn, readonly string[]>> = {
	title: [
		"card name",
		"task name",
		"title",
		"task",
		"name",
		"summary",
		"to do",
		"todo",
		"what",
		"aufgabe",
		"titel",
		"was",
	],
	description: [
		"card description",
		"description",
		"notes",
		"details",
		"beschreibung",
		"notizen",
	],
	due: ["due date", "due", "deadline", "due on", "date", "fällig", "fällig am"],
	start: ["start date", "start", "starts", "start on", "beginn"],
	email: ["assignee email", "email", "e-mail"],
	person: [
		"members",
		"assignee",
		"assignees",
		"assigned to",
		"assign",
		"owner",
		"person",
		"responsible",
		"who",
		"zuständig",
		"verantwortlich",
		"wer",
	],
	priority: ["priority", "prio", "priorität"],
	status: ["list name", "section/column", "status", "section", "state", "list"],
	labels: ["labels", "tags"],
	comments: ["comments", "comment history", "comment"],
	commentAuthor: ["comment author", "comment by"],
	commentDate: ["comment date", "comment created at"],
	finished: [
		"due complete",
		"archived",
		"completed at",
		"completed",
		"canceled",
		"cancelled",
		"done",
		"erledigt",
	],
	id: ["card id", "task id", "id"],
	note: [
		"card url",
		"url",
		"link",
		"projects",
		"project",
		"parent task",
		"parent issue",
		"estimate",
	],
};
/** Every other column these tools add is about the tool, not the task. */
const COLUMN_BY_NAME = new Map(
	Object.entries(KNOWN).flatMap(([column, names]) =>
		names.map((name) => [name, column as ImportColumn] as const),
	),
);
const clean = (value: string) =>
	value
		.replace(/^\uFEFF/, "")
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/\s*[*:]$/, "");

function toolOf(headers: readonly string[], fileName: string): ImportTool {
	const names = new Set(headers.map(clean));
	const all = (...wanted: string[]) => wanted.every((name) => names.has(name));
	if (all("card id", "card name")) return "trello";
	if (all("task id", "name") && (all("section/column") || all("completed at")))
		return "asana";
	if (all("id", "team", "title", "status") && all("created")) return "linear";
	// Notion ends the file name with the page's 32-character ID.
	if (/[ _-][0-9a-f]{32}(_all)?\.csv$/i.test(fileName)) return "notion";
	return "sheet";
}

/** What each column most likely holds. One column per meaning. */
function guessColumns(
	headers: readonly string[],
	rows: readonly (readonly string[])[],
	tool: ImportTool,
): ImportColumn[] {
	const taken = new Map<ImportColumn, { index: number; rank: number }>();
	const guesses = headers.map((header, index): ImportColumn => {
		const name = clean(header);
		const column = COLUMN_BY_NAME.get(name);
		if (!column) return tool === "sheet" || tool === "notion" ? "note" : "skip";
		if (column === "note" || column === "finished") return column;
		const rank = KNOWN[column]!.indexOf(name);
		const other = taken.get(column);
		if (!other || rank < other.rank) taken.set(column, { index, rank });
		return column;
	});
	const columns = guesses.map((column, index) =>
		column === "note" || column === "skip" || column === "finished"
			? column
			: taken.get(column)?.index === index
				? column
				: "note",
	);
	if (!columns.includes("title")) {
		// An unknown heading: the first column with words in every row.
		const words = headers.findIndex(
			(_, index) =>
				["note", "skip"].includes(columns[index]!) &&
				rows.some((row) => /\p{L}/u.test(row[index] ?? "")),
		);
		if (words >= 0) columns[words] = "title";
	}
	return columns;
}

function tableOf(cells: string[][], fileName: string): ImportTable {
	const filled = cells.filter((row) => row.some((cell) => cell.trim()));
	const [first = [], ...rows] = filled;
	const headers = first.map(
		(header, index) =>
			header.replace(/^\uFEFF/, "").trim() || `Column ${index + 1}`,
	);
	const tool = toolOf(headers, fileName);
	return { tool, headers, rows, columns: guessColumns(headers, rows, tool) };
}

const cellText = (cell: OfficeCell) => (cell === null ? "" : String(cell));

function readTrelloJson(text: string): string[][] | null {
	let board: unknown;
	try {
		board = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(board) || !Array.isArray(board.cards)) return null;
	const names = (value: unknown, key: string) =>
		new Map(
			(Array.isArray(value) ? value : [])
				.filter(isRecord)
				.map((entry) => [String(entry.id), entry[key]] as const),
		);
	const lists = names(board.lists, "name");
	const closedLists = names(board.lists, "closed");
	const members = names(board.members, "fullName");
	const string = (value: unknown) => (typeof value === "string" ? value : "");
	const commentsByCard = new Map<string, ImportedTaskComment[]>();
	for (const action of Array.isArray(board.actions) ? board.actions : []) {
		if (
			!isRecord(action) ||
			action.type !== "commentCard" ||
			!isRecord(action.data)
		)
			continue;
		const { card, text } = action.data;
		const id = isRecord(card) ? string(card.id) : "";
		const body = string(text);
		if (!id || !body.trim()) continue;
		const creator = action.memberCreator;
		const author = isRecord(creator)
			? string(creator.fullName) || string(creator.username)
			: "";
		const authorId = string(action.idMemberCreator);
		const history = commentsByCard.get(id) ?? [];
		history.push({
			body,
			author: author || string(members.get(authorId)) || authorId || undefined,
			date: string(action.date) || undefined,
		});
		commentsByCard.set(id, history);
	}
	return [
		[
			"Card ID",
			"Card Name",
			"Card Description",
			"List Name",
			"Members",
			"Start Date",
			"Due Date",
			"Due Complete",
			"Archived",
			"Labels",
			"Comments",
			"Card URL",
		],
		...board.cards.filter(isRecord).map((card) => [
			string(card.id),
			string(card.name),
			string(card.desc),
			string(lists.get(String(card.idList))),
			(Array.isArray(card.idMembers) ? card.idMembers : [])
				.map((id) => string(members.get(String(id))))
				.filter(Boolean)
				.join(", "),
			string(card.start),
			string(card.due),
			String(card.dueComplete === true),
			String(
				card.closed === true || closedLists.get(String(card.idList)) === true,
			),
			JSON.stringify(
				(Array.isArray(card.labels) ? card.labels : [])
					.filter(isRecord)
					.map((label) => string(label.name) || string(label.color))
					.filter(Boolean),
			),
			JSON.stringify(commentsByCard.get(string(card.id)) ?? []),
			string(card.shortUrl) || string(card.url),
		]),
	];
}

const LIST_MARK = /^\s*(?:[-*+•–—▪◦☐☑✓]\s+|\d{1,3}[.)]\s+)?(?:\[[ xX]?\]\s*)?/u;

/** The lines of a plain list, without bullets, numbers or tick boxes. */
export function listLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(LIST_MARK, "").trim())
		.filter(Boolean);
}

/** Pasted text is a table when it has columns; otherwise each line is a task. */
export function readPastedTasks(text: string): ImportTable {
	const json = readTrelloJson(text);
	if (json) return tableOf(json, "");
	const table = csvCells(new TextEncoder().encode(text));
	const names = (table[0] ?? []).map(clean);
	const known = names.filter((name) => COLUMN_BY_NAME.has(name));
	const columns = text.split(/\r?\n/, 1)[0]!.includes("\t");
	if (
		columns ||
		(known.length > 0 && (names.length > 1 || known[0] === names[0]))
	)
		return tableOf(table, "");
	return {
		tool: "sheet",
		headers: ["Task"],
		rows: listLines(text).map((line) => [line]),
		columns: ["title"],
	};
}

function csvCells(bytes: Uint8Array): string[][] {
	const content = readCsv(bytes, OFFICE_READ_LIMITS, true);
	if (content.kind !== "sheet") return [];
	return content.sheets[0]!.rows.map((row) => row.map(cellText));
}

export async function readTaskFile(
	fileName: string,
	bytes: Uint8Array,
): Promise<ImportTable> {
	const name = fileName.toLowerCase();
	const zipped = bytes[0] === 0x50 && bytes[1] === 0x4b;
	if (zipped && !name.endsWith(".xlsx"))
		throw new Error(
			"This is a ZIP file. Open it on your computer first, then choose the CSV file inside.",
		);
	if (zipped) {
		const content = await readOfficeFile(bytes, "xlsx");
		const sheet =
			content.kind === "sheet"
				? content.sheets.find(({ rows }) => rows.length > 1)
				: undefined;
		return tableOf(
			(sheet?.rows ?? []).map((row) => row.map(cellText)),
			fileName,
		);
	}
	if (name.endsWith(".json")) {
		const cards = readTrelloJson(new TextDecoder().decode(bytes));
		if (cards) return tableOf(cards, fileName);
		throw new Error(
			"This JSON file is not a Trello board. Export a CSV file instead.",
		);
	}
	return tableOf(csvCells(bytes), fileName);
}

const pad = (value: number) => String(value).padStart(2, "0");
function calendarDay(year: number, month: number, day: number) {
	const full = year < 100 ? 2000 + year : year;
	const date = new Date(Date.UTC(full, month - 1, day));
	return full >= 1970 &&
		full < 2200 &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
		? `${full}-${pad(month)}-${pad(day)}`
		: null;
}

const SLASHED = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?!\d)/;

/** `null` when both ways of reading 03/04 are possible for every date. */
export function dateOrderOf(values: readonly string[]): DateOrder | null {
	let slashed = false;
	for (const value of values) {
		const match = SLASHED.exec(value.trim());
		if (!match) continue;
		slashed = true;
		if (Number(match[1]) > 12) return "day";
		if (Number(match[2]) > 12) return "month";
	}
	return slashed ? null : "day";
}

/** The calendar day a tool's date means, or `null` when it is not a date. */
export function readImportDate(
	value: string,
	order: DateOrder,
	end = false,
): string | null {
	// Notion writes a range as "May 1, 2027 → May 3, 2027".
	const parts = value.split(/\s*→\s*/);
	const text = (end ? parts.at(-1)! : parts[0]!).replace(/^@/, "").trim();
	if (!text) return null;
	const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(T.*(?:Z|[+-]\d{2}:?\d{2}))?/.exec(
		text,
	);
	if (iso) {
		const at = iso[4] ? new Date(text) : null;
		// A moment falls on the day it has where the reader is.
		return at && !Number.isNaN(at.getTime())
			? calendarDay(at.getFullYear(), at.getMonth() + 1, at.getDate())
			: calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
	}
	const dotted = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4}|\d{2})(?!\d)/.exec(text);
	if (dotted)
		return calendarDay(Number(dotted[3]), Number(dotted[2]), Number(dotted[1]));
	const slashed = SLASHED.exec(text);
	if (slashed) {
		const [first, second] = [Number(slashed[1]), Number(slashed[2])];
		return order === "day"
			? calendarDay(Number(slashed[3]), second, first)
			: calendarDay(Number(slashed[3]), first, second);
	}
	// Excel counts days from 1899-12-30.
	if (/^\d{5}(\.\d+)?$/.test(text)) {
		const day = new Date(
			Date.UTC(1899, 11, 30) + Math.floor(Number(text)) * 86_400_000,
		);
		return day.toISOString().slice(0, 10);
	}
	if (!/\p{L}{3}/u.test(text) || !/\b\d{4}\b/.test(text)) return null;
	const named = new Date(text);
	return Number.isNaN(named.getTime())
		? null
		: calendarDay(named.getFullYear(), named.getMonth() + 1, named.getDate());
}

function priorityOf(value: string): ImportedTask["priority"] {
	const text = clean(value);
	if (/urgent|critical|highest|dringend/.test(text)) return "urgent";
	if (/high|hoch/.test(text)) return "high";
	if (/medium|normal|mittel/.test(text)) return "normal";
	if (/low|niedrig/.test(text)) return "low";
	return undefined;
}

const NOT_FINISHED = new Set(["", "false", "no", "nein", "0", "open", "offen"]);
const FINISHED_STATUS =
	/^(done|completed?|closed|cancell?ed|archived?|duplicate|won.?t do|shipped|erledigt|fertig|abgeschlossen)$/;

const people = (value: string) =>
	value
		.split(/[,;]/)
		.map((name) => name.trim())
		.filter(Boolean);

const DESCRIPTION_MAX = 10_000;

function arrayCell(value: string): unknown[] | undefined {
	if (!value.startsWith("[")) return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function labelsIn(value: string): string[] {
	const array = arrayCell(value);
	const labels = array?.every(
		(label): label is string => typeof label === "string",
	)
		? array
		: value.split(/[,;\n]/);
	return [...new Set(labels.map((label) => label.trim()).filter(Boolean))];
}

function commentsIn(
	body: string,
	author: string,
	date: string,
): ImportedTaskComment[] {
	if (!body) return [];
	const array = arrayCell(body);
	if (
		!author &&
		!date &&
		array?.every(
			(comment): comment is ImportedTaskComment =>
				isRecord(comment) &&
				typeof comment.body === "string" &&
				!!comment.body.trim() &&
				(comment.author === undefined || typeof comment.author === "string") &&
				(comment.date === undefined || typeof comment.date === "string"),
		)
	)
		return array.map(({ body, author, date }) => ({
			body,
			author: author?.trim() || undefined,
			date: date?.trim() || undefined,
		}));
	return [{ body, author: author || undefined, date: date || undefined }];
}

const PRIORITIES = ["urgent", "high", "normal", "low"] as const;

/** The tasks a table holds, once each column has a meaning. */
export function importedTasks(
	table: ImportTable,
	order: DateOrder,
	mappings: ImportMappings = {},
): { tasks: ImportedTask[]; unreadableDates: number; untitled: number } {
	const { headers, rows, columns, tool } = table;
	const at = (column: ImportColumn) => columns.indexOf(column);
	const cell = (row: string[], column: ImportColumn) =>
		at(column) < 0 ? "" : (row[at(column)] ?? "").trim();
	const seen = new Map<string, number>();
	const tasks: ImportedTask[] = [];
	let unreadableDates = 0;
	let untitled = 0;
	rows.forEach((row, index) => {
		const name = cell(row, "title").replace(/\s+/g, " ");
		if (!name) {
			untitled += 1;
			return;
		}
		const notes: string[] = [];
		const detailFields: string[] = [];
		const note = (label: string, value: string) => {
			if (!value) return;
			detailFields.push(label);
			notes.push(`- ${label}: ${value.replace(/\s*\n\s*/g, " ")}`);
		};
		const day = (column: "due" | "start") => {
			const value = cell(row, column);
			if (!value) return undefined;
			const read = readImportDate(value, order, column === "due");
			if (read) return read;
			unreadableDates += 1;
			note(headers[at(column)]!, value);
			return undefined;
		};
		const dueDate = day("due");
		const startDate = day("start");
		if (startDate && dueDate && startDate > dueDate)
			note(headers[at("start")]!, cell(row, "start"));
		const everyone = people(cell(row, "person"));
		const status = cell(row, "status");
		const groupId = mappings.groups?.get(status);
		if (!groupId && at("status") >= 0) note(headers[at("status")]!, status);
		if (everyone.length) note(headers[at("person")]!, everyone.join(", "));
		const labels = labelsIn(cell(row, "labels"));
		const priorityText = cell(row, "priority");
		const explicitPriority = priorityOf(priorityText);
		const mappedPriority = PRIORITIES.find((priority) =>
			labels.some((label) => mappings.priorities?.get(label) === priority),
		);
		const priority = explicitPriority ?? mappedPriority;
		note(
			headers[at("labels")]!,
			labels
				.filter(
					(label) => !priority || mappings.priorities?.get(label) !== priority,
				)
				.join(", "),
		);
		if (!explicitPriority) note(headers[at("priority")]!, priorityText);
		const comments = commentsIn(
			cell(row, "comments"),
			cell(row, "commentAuthor"),
			cell(row, "commentDate"),
		);
		if (!comments.length) {
			note(headers[at("commentAuthor")]!, cell(row, "commentAuthor"));
			note(headers[at("commentDate")]!, cell(row, "commentDate"));
		}
		const id = cell(row, "id");
		if (at("id") >= 0) note(headers[at("id")]!, id);
		columns.forEach((column, position) => {
			if (column === "note")
				note(headers[position]!, (row[position] ?? "").trim());
		});
		// Only these tools' IDs are used to check for repeat imports.
		const same =
			id && (tool === "trello" || tool === "asana" || tool === "linear")
				? `${tool}:${id}`
				: `title:${name.toLowerCase().slice(0, 600)}`;
		const times = (seen.get(same) ?? 0) + 1;
		seen.set(same, times);
		const origin = notes.length
			? `From ${importToolName(tool)}:\n${notes.join("\n")}`
			: "";
		const text = cell(row, "description");
		const room = DESCRIPTION_MAX - origin.length - 3;
		tasks.push({
			row: index,
			key: times > 1 ? `${same}#${times}` : same,
			title: name.length > 500 ? `${name.slice(0, 499)}…` : name,
			description: [name.length > 500 ? name : "", text]
				.filter(Boolean)
				.join("\n\n")
				.slice(0, Math.max(0, room))
				.concat(
					origin && (text || name.length > 500) ? `\n\n${origin}` : origin,
				)
				.slice(0, DESCRIPTION_MAX),
			person: cell(row, "email") || everyone[0] || "",
			dueDate,
			startDate:
				startDate && dueDate && startDate > dueDate ? undefined : startDate,
			priority,
			list: status,
			labels,
			groupId,
			comments,
			detailFields,
			finished:
				FINISHED_STATUS.test(clean(status)) ||
				columns.some(
					(column, position) =>
						column === "finished" &&
						!NOT_FINISHED.has(clean(row[position] ?? "")),
				),
		});
	});
	return { tasks, unreadableDates, untitled };
}

/** Find repeats within this source, without changing its saved import keys. */
export function groupImportedTasks(
	table: ImportTable,
	tasks: readonly ImportedTask[],
): ImportedTaskGroup[] {
	const idColumn = table.columns.indexOf("id");
	const titleColumn = table.columns.indexOf("title");
	const groups = new Map<
		string,
		{ tasks: ImportedTask[]; versions: Map<string, ImportedTask> }
	>();
	for (const task of tasks) {
		const cells = table.rows[task.row]!.map((cell) => cell.trim());
		while (cells.at(-1) === "") cells.pop();
		const sourceId = cells[idColumn];
		const identity = sourceId
			? `id:${sourceId}`
			: cells.some((value, column) => value && column !== titleColumn)
				? `row:${JSON.stringify(cells)}`
				: `line:${task.row}`;
		const { row, key, ...values } = task;
		const version = JSON.stringify(values);
		let group = groups.get(identity);
		if (!group) {
			group = { tasks: [], versions: new Map() };
			groups.set(identity, group);
		}
		group.tasks.push(task);
		if (!group.versions.has(version)) group.versions.set(version, task);
	}
	return [...groups.values()].map(({ tasks, versions }) => ({
		key: (tasks.find((task) => !task.finished) ?? tasks[0]!).key,
		rows: tasks.map(({ row }) => row),
		versions: [...versions.values()],
	}));
}

/** The member a name or email address from the other tool stands for. */
export function matchMember<
	T extends { name?: string | null; email?: string | null },
>(person: string, members: readonly T[]): T | undefined {
	const wanted = clean(person);
	if (!wanted) return undefined;
	const exact = members.filter(
		({ name, email }) =>
			clean(email ?? "") === wanted || clean(name ?? "") === wanted,
	);
	if (exact.length) return exact.length === 1 ? exact[0] : undefined;
	// A first name or the start of an address, when only one member has it.
	const partly = members.filter(({ name, email }) =>
		[
			clean(name ?? "").split(" ")[0],
			clean(email ?? "").split("@")[0],
		].includes(wanted.split("@")[0]),
	);
	return partly.length === 1 ? partly[0] : undefined;
}
