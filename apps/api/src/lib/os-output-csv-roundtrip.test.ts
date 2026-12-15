import assert from "node:assert/strict";
import {
	OsOutputContentSchema,
	type OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import { type OsSheetCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { unzipSync } from "fflate";
import { describe, it } from "vite-plus/test";
import { buildOsSheetCsv } from "./os-output-csv";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
type WorkbookSheet = NonNullable<Sheet["workbook"]>["sheets"][number];

// Only separators outside quoted fields are records; require CRLF there.
function decodeCsv(bytes: Uint8Array): string[][] {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const records: string[][] = [];
	let row: string[] = [];
	let field = "";
	let state: "start" | "plain" | "quoted" | "closed" = "start";
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (state === "quoted") {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index += 1;
				} else state = "closed";
			} else field += char;
			continue;
		}
		if (char === "," || char === "\r") {
			row.push(field);
			field = "";
			state = "start";
			if (char === "\r") {
				assert.equal(text[++index], "\n", "records must end with CRLF");
				records.push(row);
				row = [];
			}
		} else if (char === '"') {
			assert.equal(state, "start", "quote inside an unquoted field");
			state = "quoted";
		} else {
			assert.notEqual(char, "\n", "bare LF outside a quoted field");
			assert.notEqual(state, "closed", "text after a closing quote");
			field += char;
			state = "plain";
		}
	}
	assert.equal(state, "start", "unterminated field or missing final CRLF");
	assert.deepEqual(row, [], "unterminated record");
	return records;
}

async function exportSheet(content: Sheet) {
	OsOutputContentSchema.parse(content);
	return buildOsSheetCsv(content);
}

function workbookSheet(
	id: string,
	name: string,
	labels: string[],
	rows: OsSheetCell[][],
): WorkbookSheet {
	return {
		id,
		name,
		columns: labels.map((label, index) => ({
			id: `column-${index}`,
			label,
			width: 120,
		})),
		rows: rows.map((row) =>
			row.map((value) => ({
				input: value === null ? "" : String(value),
				value,
			})),
		),
		frozenRows: 0,
		frozenColumns: 0,
	};
}

describe("CSV round trips", () => {
	it.each(["rich", "zip"] as const)(
		"neutralizes formula-like headers and text without changing numbers in %s exports",
		async (kind) => {
			const unsafe = [
				"=1+1",
				"+SUM(1,2)",
				"-1+2",
				"@SUM(A1:A2)",
				"\t=1+1",
				" \t\r\n+1",
				"\u00a0@SUM(A1:A2)",
				"＝1+1",
				'=1+1",=2+2\r\n=3+3',
			];
			const safe = ["plain", "a=b", "1+1", "'already text", "  plain", "文字"];
			const labels = [...unsafe, ...safe];
			const rows: OsSheetCell[][] = [
				labels,
				[
					-42,
					0,
					1.25,
					-1e-7,
					1e21,
					true,
					false,
					null,
					...Array<string>(labels.length - 8).fill(""),
				],
			];
			const sheets = [workbookSheet("one", "One", labels, rows)];
			if (kind === "zip")
				sheets.push(workbookSheet("two", "Two", labels, rows));
			const content: Sheet = {
				kind: "sheet",
				columns: labels,
				rows,
				workbook: { activeSheetId: "one", sheets },
			};
			const result = await exportSheet(content);
			assert.equal(result.extension, kind === "zip" ? "zip" : "csv");
			const files =
				kind === "zip"
					? Object.values(unzipSync(result.bytes))
					: [result.bytes];
			assert.equal(files.length, kind === "zip" ? 2 : 1);
			const escaped = [...unsafe.map((value) => `'${value}`), ...safe];
			for (const bytes of files) {
				const decoded = decodeCsv(bytes);
				assert.deepEqual(decoded, [
					escaped,
					escaped,
					[
						"-42",
						"0",
						"1.25",
						"-1e-7",
						"1e+21",
						"true",
						"false",
						"",
						...Array<string>(labels.length - 8).fill(""),
					],
				]);
				assert.deepEqual(
					decoded[2]!.slice(0, 5).map(Number),
					[-42, 0, 1.25, -1e-7, 1e21],
				);
			}
		},
	);
});
