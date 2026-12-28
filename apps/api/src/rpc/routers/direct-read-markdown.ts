import { boundedText } from "./kernel-runtime/direct-read-receipt";

const MAX_ROWS = 20;
const MAX_COLUMNS = 6;
const MAX_FIELDS = 40;
const MAX_CELL = 200;
// Invisible direction controls can reorder what a reader sees.
const DIRECTION_CONTROLS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;

/** A tool's key or value as plain text inside Markdown. */
function plain(value: unknown): string {
	const text =
		value === null || value === undefined || value === ""
			? "—"
			: typeof value === "string"
				? value
				: JSON.stringify(value);
	const line = text.replace(DIRECTION_CONTROLS, "").replace(/\s+/g, " ").trim();
	return (
		line.length > MAX_CELL ? `${line.slice(0, MAX_CELL - 1)}…` : line
	).replace(/[\\`*_[\]<>|#~!&]/g, "\\$&");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const omitted = (count: number, what: string) =>
	count > 0 ? [`${count} more ${what}${count === 1 ? "" : "s"}`] : [];

function list(items: unknown[]): string {
	const rows = items.slice(0, MAX_ROWS);
	const more = omitted(items.length - rows.length, "item");
	if (!rows.length) return "No items.";
	if (!rows.every(isRecord))
		return [rows.map((item) => `- ${plain(item)}`).join("\n"), ...more].join(
			"\n\n",
		);
	const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
	const columns = keys.slice(0, MAX_COLUMNS);
	const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
	return [
		[
			line(columns.map(plain)),
			line(columns.map(() => "---")),
			...rows.map((row) => line(columns.map((key) => plain(row[key])))),
		].join("\n"),
		...more,
		...omitted(keys.length - columns.length, "column"),
	].join("\n\n");
}

/** A tool result as Markdown: lists of records as a table, a record as a list. */
export function directReadMarkdown(value: unknown): string {
	if (Array.isArray(value)) return list(value);
	if (!isRecord(value)) return boundedText(value);
	const entries = Object.entries(value);
	const shown = entries.slice(0, MAX_FIELDS);
	const nested = shown.filter(
		([, item]) => Array.isArray(item) && item.length > 0,
	) as [string, unknown[]][];
	const fields = shown.filter(
		([, item]) => !(Array.isArray(item) && item.length > 0),
	);
	return (
		[
			...(fields.length
				? [
						fields
							.map(([key, item]) => `- **${plain(key)}**: ${plain(item)}`)
							.join("\n"),
					]
				: []),
			...nested.map(([key, items]) => `**${plain(key)}**\n\n${list(items)}`),
			...omitted(entries.length - shown.length, "field"),
		].join("\n\n") || "The result is empty."
	);
}
