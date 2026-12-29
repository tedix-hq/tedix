import type {
	OFFICE_READ_LIMITS,
	OfficeCell,
	OfficeFileContent,
} from "./office-file-read";
import { decodeText } from "./office-xml";

function csvDelimiter(text: string) {
	const firstLine = text.slice(0, text.search(/\r?\n|$/));
	let best = ",";
	let bestCount = 0;
	for (const delimiter of [",", ";", "\t", "|"]) {
		let count = 0;
		let quoted = false;
		for (const char of firstLine) {
			if (char === '"') quoted = !quoted;
			else if (!quoted && char === delimiter) count += 1;
		}
		if (count > bestCount) {
			best = delimiter;
			bestCount = count;
		}
	}
	return best;
}

const PLAIN_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function csvValue(text: string): OfficeCell {
	if (text === "") return null;
	if (PLAIN_NUMBER.test(text)) {
		const value = Number(text);
		if (Number.isFinite(value)) return value;
	}
	return text;
}

export function readCsv(
	bytes: Uint8Array,
	limits: Pick<typeof OFFICE_READ_LIMITS, "rows" | "columns">,
	/** Keep every value as written, so a long ID never becomes a number. */
	asText = false,
): OfficeFileContent {
	const text = decodeText(bytes);
	const delimiter = csvDelimiter(text);
	const rows: OfficeCell[][] = [];
	let row: OfficeCell[] = [];
	let field = "";
	let quoted = false;
	let wasQuoted = false;
	let truncated = false;
	const endField = () => {
		if (row.length < limits.columns)
			row.push(wasQuoted || asText ? field || null : csvValue(field));
		else truncated = true;
		field = "";
		wasQuoted = false;
	};
	const endRow = () => {
		endField();
		rows.push(row);
		row = [];
	};
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (quoted) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index += 1;
				} else quoted = false;
			} else field += char;
		} else if (char === '"' && field === "") {
			quoted = true;
			wasQuoted = true;
		} else if (char === delimiter) endField();
		else if (char === "\n" || char === "\r") {
			if (char === "\r" && text[index + 1] === "\n") index += 1;
			endRow();
			if (rows.length >= limits.rows) {
				truncated = index < text.length - 1;
				break;
			}
		} else field += char;
	}
	if (field !== "" || row.length > 0 || wasQuoted) endRow();
	return {
		kind: "sheet",
		format: "csv",
		truncated,
		sheets: [{ name: "Sheet1", rows: trimRows(rows), formulas: [] }],
	};
}

export function trimRows(rows: OfficeCell[][]) {
	for (const row of rows)
		while (row.length > 0 && row.at(-1) === null) row.pop();
	while (rows.length > 0 && rows.at(-1)!.length === 0) rows.pop();
	return rows;
}
