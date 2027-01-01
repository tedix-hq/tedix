import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { createNumberFormatters } from "@/lib/format";
import { createDateFormatter } from "@/lib/time";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SHEET_SERVER_SOURCE } from "@tedix/api-contract/assets/sheet-blueprint";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OsWorkbookChartSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import {
	evaluateLiteralWorkbook,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";
import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { mountSheetClient } from "../gadgets/sheet-client";
import type { SheetClientBridge } from "../gadgets/sheet-sync-types";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function editor({
	readOnly = false,
	withChart = false,
	blank = false,
	personalLocale,
	workbookLocale,
	rows,
	prepareSheet,
}: {
	readOnly?: boolean;
	withChart?: boolean;
	blank?: boolean;
	personalLocale?: string;
	workbookLocale?: string;
	rows?: Sheet["rows"];
	prepareSheet?: (sheet: OsWorkbookSheet) => void;
} = {}) {
	document.body.innerHTML = '<div id="app"></div>';
	const calculate = (
		content: Omit<Sheet, "workbook"> & { workbook?: Sheet["workbook"] },
	): Sheet =>
		projectWorkbook(
			evaluateWorkbook(content.workbook ?? workbookFromProjection(content)),
		);
	let saved = calculate({
		kind: "sheet",
		columns: blank ? [] : ["Amount", "Rate", "Total"],
		rows: rows ?? (blank ? [] : [[1, 2, "=SUM(A1:B1)"]]),
	});
	if (workbookLocale) saved.workbook.locale = workbookLocale;
	if (!blank) {
		const sheet = saved.workbook!.sheets[0]!;
		sheet.rows[0]![0]!.format = {
			bold: true,
			numberFormat: "currency",
			fillColor: "#eeeeee",
		};
		sheet.columns[0]!.width = 180;
		if (withChart)
			sheet.charts = [
				OsWorkbookChartSchema.parse({
					id: "amount",
					type: "line",
					range: "A1:B1",
				}),
			];
		saved.workbook!.sheets.push({
			...structuredClone(sheet),
			id: "archive",
			name: "Archive",
		});
		prepareSheet?.(sheet);
	}
	let revision = 1,
		outputId = "output",
		// Saves follow an edit within a quarter second. A test about changes
		// that were never saved keeps them unsaved by going offline.
		offline = false;
	// What the server holds at each revision a client has read or saved.
	const stored = new Map<number, Sheet>();
	const output = () => ({
		id: outputId,
		title: "Budget",
		workspaceId: "workspace",
		kind: "sheet",
	});
	const outputsRead = vi.fn(async () => {
		stored.set(revision, structuredClone(saved));
		return {
			output: output(),
			revision: { revision, content: structuredClone(saved) },
		};
	});
	const outputsWrite = vi.fn(
		async (
			_slot: string,
			input: { content: Sheet; expectedRevision: number },
		) => {
			if (input.expectedRevision !== revision)
				throw new Error("Revision conflict");
			saved = structuredClone(input.content);
			revision++;
		},
	);
	const App = new Function(
		SHEET_SERVER_SOURCE.replace("export class App", "class App") +
			"\nreturn App;",
	)();
	const app = new App(
		{},
		{
			CONFIG: { version: 1, settings: { slot: "sheet" } },
			TEDIX: { outputsRead, outputsWrite },
		},
	);
	const drafts = new Map<string, { revision: number; content: Sheet }>();
	let inFlight = 0;
	const call = vi.fn(async (method: string, args?: Record<string, unknown>) => {
		inFlight++;
		try {
			return await answer(method, args);
		} finally {
			inFlight--;
		}
	});
	const answer = async (method: string, args?: Record<string, unknown>) => {
		if (method === "context")
			return {
				role: readOnly ? "view" : "owner",
				workspaceId: "workspace",
				grants: [
					{
						slot: "sheet",
						operations: readOnly
							? ["outputs.read"]
							: ["outputs.read", "outputs.write"],
					},
				],
				settings: { slot: "sheet" },
			};
		if (method === "app.draft.read") {
			await outputsRead();
			return drafts.get(String(args!.outputId)) ?? null;
		}
		if (method === "app.draft.clear") {
			drafts.delete(String(args!.outputId));
			return null;
		}
		if (method === "app.draft.write") {
			drafts.set(
				String(args!.outputId),
				structuredClone({
					revision: Number(args!.revision),
					content: args!.content as Sheet,
				}),
			);
			return null;
		}
		// The real host answers across a frame boundary, so with a copy.
		if (method === "sheet.evaluate")
			return calculate(structuredClone(args!.content as Sheet));
		if (method === "outputs.patch") {
			if (offline) throw new Error("Network unreachable");
			// Only the changed parts arrive; the server applies them to its copy.
			const { baseRevision, patch } = args as {
				baseRevision: number;
				patch: OutputPatch;
			};
			await outputsWrite(String(args!.slot), {
				content: applyOutputPatch(saved, patch),
				expectedRevision: baseRevision,
			});
			stored.set(revision, structuredClone(saved));
			return {
				output: output(),
				revision: { revision },
				mergedWith: null,
				catchUp: null,
			};
		}
		if (method === "outputs.changes") {
			// The same access check as a full read.
			await outputsRead();
			const since = stored.get(Number(args!.sinceRevision));
			return {
				output: output(),
				revision: { revision },
				patch: since ? diffOutputContent(since, saved) : null,
				...(since ? {} : { content: structuredClone(saved) }),
			};
		}
		if (method === "outputs.readRevision" && args?.revision !== undefined) {
			const content = stored.get(Number(args.revision));
			if (!content) throw new Error("That version is no longer available");
			return {
				output: output(),
				revision: {
					revision: Number(args.revision),
					content: structuredClone(content),
				},
			};
		}
		if (method === "outputs.replace")
			throw new Error("The editor must not send the whole sheet");
		if (method === "app.exportOutput") return null;
		if (method === "app.download") return null;
		if (method === "app.call")
			return app[args!.method as string](...(args!.args as unknown[]));
		throw new Error("Unknown host operation");
	};
	const mount = () =>
		mountSheetClient(document.getElementById("app")!, {
			format: {
				...createNumberFormatters(() => "en-US"),
				spreadsheetLocale: () => personalLocale,
				date: createDateFormatter(
					() => "en-US",
					() => "UTC",
				).format,
			},
			call,
		} as SheetClientBridge);
	let mounted = await mount();
	cleanups.push(() => mounted.dispose());
	return {
		call,
		drafts,
		retarget(id: string) {
			outputId = id;
		},
		offline(on: boolean) {
			offline = on;
		},
		/** Wait until the editor has no call to the host in flight. */
		async settle() {
			let idleTurns = 0;
			while (idleTurns < 20) {
				await Promise.resolve();
				idleTurns = inFlight === 0 ? idleTurns + 1 : 0;
			}
		},
		async reopen() {
			await mounted.dispose();
			document.body.innerHTML = '<div id="app"></div>';
			mounted = await mount();
		},
		calculate,
		outputsRead,
		outputsWrite,
		saved: () => structuredClone(saved),
		revision: () => revision,
		changeExternal(value: number | ((rows: OsWorkbookSheet["rows"]) => void)) {
			const { rows } = saved.workbook!.sheets[0]!;
			if (typeof value === "function") value(rows);
			else rows[0]![0]!.input = String(value);
			saved = calculate(saved);
			revision++;
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: "tedix/outputs-changed",
						params: {
							outputs: [
								{
									slot: "sheet",
									outputId: "output",
									revisionId: `r${revision}`,
									revision,
								},
							],
						},
					},
				}),
			);
		},
	};
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
	document.querySelector<T>(selector)!;
const cell = (address: string) =>
	q<HTMLTableCellElement>(`td[aria-label^="${address}:"]`);
const click = (selector: string) => q<HTMLButtonElement>(selector).click();
function key(
	key: string,
	options: KeyboardEventInit = {},
	target: HTMLElement = q('table[role="grid"]'),
) {
	target.dispatchEvent(
		new KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
			...options,
		}),
	);
}
function select(address: string, shiftKey = false) {
	cell(address).dispatchEvent(
		new MouseEvent("mousedown", { bubbles: true, button: 0, shiftKey }),
	);
	document.dispatchEvent(new MouseEvent("mouseup"));
}
function edit(address: string, value: string) {
	select(address);
	cell(address).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
	const input = q<HTMLInputElement>(".cell-edit");
	input.value = value;
	input.dispatchEvent(new Event("input"));
	key("Enter", {}, input);
}
function range(value: string) {
	const input = q<HTMLInputElement>("#range");
	input.value = value;
	key("Enter", {}, input);
}
function clipboard(type: string, text = "") {
	const entries = new Map([["text/plain", text]]);
	const data = {
		setData(format: string, value: string) {
			entries.set(format, value);
		},
		getData(format: string) {
			return entries.get(format) ?? "";
		},
	};
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", { value: data });
	q(".grid").dispatchEvent(event);
	return data.getData("text/plain");
}
const display = (address: string) =>
	cell(address)?.querySelector("output")?.textContent;
const state = () => q(".status").dataset.state;
const saveStatus = () => q(".editor-save-status");
const choose = (name: string) => click(`#updates [data-choice="${name}"]`);
/** Ask for a save now and wait until the editor reports it. */
async function saved() {
	key("s", { ctrlKey: true });
	await vi.waitFor(() => expect(saveStatus().dataset.state).toBe("saved"));
}

it("picks allowed sheet values and keeps the list with the cells after a row insert and reload", async () => {
	const app = await editor({ blank: true });
	range("A2:A10");
	click("#more");
	click('[data-action="choice-list"]');
	q<HTMLInputElement>("#command-value").value = "Open, Waiting, Done";
	click("#command-apply");

	cell("A2").querySelector<HTMLButtonElement>(".choice-btn")!.click();
	click('[data-action="choose-value"]:nth-child(2)');
	expect(display("A2")).toBe("Waiting");

	select("A3");
	key("ArrowDown", { altKey: true });
	key("ArrowDown", {}, document.activeElement as HTMLElement);
	key("ArrowDown", {}, document.activeElement as HTMLElement);
	key("Enter", {}, document.activeElement as HTMLElement);
	// Synthetic key events have no native button activation.
	(document.activeElement as HTMLElement).click();
	expect(display("A3")).toBe("Done");

	select("A4");
	key("ArrowDown", { altKey: true });
	key("Escape", {}, document.activeElement as HTMLElement);
	expect(document.querySelector('[aria-label="List of choices"]')).toBeNull();
	edit("A4", "Other");
	expect(q(".status").textContent).toContain("Choose a value from the list");
	expect(display("A4")).toBe("");

	select("A1");
	click("#more");
	click('[data-action="insert-row"]');
	await saved();
	await app.reopen();
	expect(cell("A2").querySelector(".choice-btn")).toBeNull();
	expect(cell("A11").querySelector(".choice-btn")).not.toBeNull();
	expect(display("A3")).toBe("Waiting");
	expect(display("A4")).toBe("Done");
	expect(display("A5")).toBe("");
});

it.each([
	'=DATE("x",1,1)',
	'=DATE(2026,"x",1)',
	'=DATE(2026,1,"x")',
	'=VLOOKUP("a",A1:B3,"x")',
	'=HLOOKUP("a",A1:B3,"x")',
	'=INDEX(A1:B3,"x",1)',
	'=INDEX(A1:B3,1,"x")',
	'=INDEX(A1:B1,"x")',
	'=VLOOKUP("a",A1:B3,"Infinity")',
])("returns #VALUE! for invalid arguments in %s", (formula) => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["A", "B", "Result"],
		rows: [
			["a", 1, formula],
			["b", 2],
			["c", 3],
		],
	});
	expect(evaluateWorkbook(workbook).sheets[0]?.rows[0]?.[2]?.value).toBe(
		"#VALUE!",
	);
});

it.each(["=SUM(Data!A1:Z1048576)", "=SUM(A2:Z1048576)"])(
	"evaluates %s within the sheet bounds in under 100 ms",
	(formula) => {
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["A"],
			rows: [[formula], [2], [3], [5]],
		});
		const data = workbookFromProjection({
			kind: "sheet",
			columns: ["A", "B"],
			rows: [
				[2, 3],
				[null, 5],
			],
		}).sheets[0]!;
		workbook.sheets.push({ ...data, id: "data", name: "Data" });

		const started = performance.now();
		const evaluated = evaluateWorkbook(workbook);
		const elapsed = performance.now() - started;

		expect(evaluated.sheets[0]?.rows[0]?.[0]?.value).toBe(10);
		expect(elapsed).toBeLessThan(100);
	},
);

it("preserves cross-sheet reference text and still evaluates real references", () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Literal", "Mixed"],
		rows: [
			[
				'="See Notes!A1"',
				'="See Notes!A1:A2: "&Notes!A1&", "&SUM(Notes!A1:A2)',
			],
		],
	});
	const [notes] = workbookFromProjection({
		kind: "sheet",
		columns: ["Number"],
		rows: [[2], [3]],
	}).sheets;
	workbook.sheets.push({ ...notes!, id: "notes", name: "Notes" });

	const row = evaluateWorkbook(workbook).sheets[0]?.rows[0];
	expect(row?.map((cell) => cell?.value)).toEqual([
		"See Notes!A1",
		"See Notes!A1:A2: 2, 5",
	]);
});

describe("Portable Sheet grid", () => {
	it("filters row 1 from a column label, then reopens and clears the saved filter", async () => {
		vi.stubGlobal("Option", function (text: string, value: string) {
			const option = document.createElement("option");
			option.textContent = text;
			option.value = value;
			return option;
		});
		const app = await editor({
			rows: [
				[1, "Paid", "Oak"],
				[2, "Unpaid", "Ash"],
			],
		});
		click("#filter-toggle");
		click('thead .filter-btn[data-column="1"]');
		expect(q(".filter-head").textContent).toBe("Column B: Rate");
		const paid = [
			...document.querySelectorAll<HTMLLabelElement>(".filter-values label"),
		].find((label) => label.textContent === "Paid")!;
		paid.querySelector<HTMLInputElement>("input")!.click();
		click(".filter-actions .primary");
		await saved();
		expect(app.saved().workbook.sheets[0]!.filter?.row).toBe(-1);
		await app.reopen();
		expect(q("#filter-state").textContent).toContain("1 of 2");
		click("#filter-state");
		await saved();
		expect(cell("C1").closest("tr")?.hidden).toBe(false);
		expect(app.saved().rows).toEqual([
			[1, "Paid", "Oak"],
			[2, "Unpaid", "Ash"],
		]);
	});

	it("keeps a saved text amount as text when opening, leaving and saving another cell", async () => {
		const app = await editor({ rows: [[1, "250.00", 3]] });
		const expectText = () => {
			expect(display("B1")).toBe("250.00");
			expect(cell("B1").style.textAlign).toBe("");
		};
		expectText();

		select("B1");
		cell("B1").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		const input = q<HTMLInputElement>(".cell-edit");
		expect(input.value).toBe("250.00");
		input.blur();
		expectText();

		edit("C1", "8");
		await saved();
		expect(app.saved().rows[0]).toEqual([1, "250.00", 8]);
		expect(app.saved().workbook.sheets[0]!.rows[0]![1]).toEqual({
			input: "250.00",
			value: "250.00",
		});
		await app.reopen();
		expectText();
	});

	it("totals saved text amounts in a pivot without changing the source cells", async () => {
		// Happy DOM does not implement the browser's Option constructor.
		vi.stubGlobal("Option", function (label: string, value: string) {
			const option = document.createElement("option");
			option.text = label;
			option.value = value;
			return option;
		});
		const app = await editor({
			rows: [
				["Category", "Amount"],
				["Travel", "250.00"],
				["Travel", "0.25"],
				["Travel", 1],
				["Travel", "Pending"],
			],
		});
		const source = app.saved().workbook.sheets[0]!;
		expect(display("B2")).toBe("250.00");

		range("A1:B5");
		click("#add-pivot");
		q<HTMLSelectElement>("#pivot-row").value = source.columns[0]!.id;
		q<HTMLSelectElement>("#pivot-value").value = source.columns[1]!.id;
		click("#pivot-form button[type=submit]");

		expect(display("A1")).toBe("Travel");
		expect(display("B1")).toBe("251.25");
		await saved();
		expect(app.saved().workbook.sheets[0]!.rows).toEqual(source.rows);
		await app.reopen();
		expect(display("B1")).toBe("251.25");
	});

	it("saves German entries as numbers and displays them after reopening", async () => {
		const app = await editor({ personalLocale: "de-DE" });
		const [original, archive] = app.saved().workbook.sheets;
		edit("A2", "31.12.2026");
		edit("B2", "1.234,56");
		edit("C2", "=A2-DATE(2026,12,30)");
		edit("D2", "=B2+1");
		edit("A3", "31.02.2026");
		await saved();
		const workbook = app.saved().workbook;
		expect(workbook.locale).toBeUndefined();
		expect(workbook.sheets[0]!.rows[0]!.slice(0, 3)).toEqual(original!.rows[0]);
		expect(workbook.sheets[1]!.rows[0]!.slice(0, 3)).toEqual(archive!.rows[0]);
		expect(workbook.sheets[0]!.rows[1]!.map((cell) => cell?.value)).toEqual([
			46387, 1234.56, 1, 1235.56,
		]);
		expect(workbook.sheets[0]!.rows[2]![0]?.value).toBe("31.02.2026");

		await app.reopen();
		expect(q("#sheet-locale").textContent).toBe("Formats: de-DE (personal)");
		expect(display("A2")).toBe("31.12.2026");
		expect(display("B2")).toBe("1.234,56");
	});

	it("keeps a workbook's explicit locale ahead of the personal preference", async () => {
		const app = await editor({
			personalLocale: "de-DE",
			workbookLocale: "en-US",
		});
		edit("A2", "31.12.2026");
		edit("B2", "1,234.56");
		await saved();
		expect(app.saved().workbook.locale).toBe("en-US");
		expect(app.saved().workbook.sheets[0]!.rows[1]![0]?.value).toBe(
			"31.12.2026",
		);
		expect(q("#sheet-locale").textContent).toBe("Formats: en-US (workbook)");
		expect(display("B2")).toBe("1,234.56");
	});

	it("converts pasted ISO dates in the selected range when choosing Date", async () => {
		const app = await editor({ blank: true });
		select("A1");
		clipboard(
			"paste",
			"2026-12-02\t2026-12-02\t2026-12-02\n2026-12-04\n2026-02-30",
		);
		edit("D1", "=A2-A1");
		const format = q<HTMLSelectElement>("#number-format");
		select("B1");
		format.value = "text";
		format.dispatchEvent(new Event("change", { bubbles: true }));
		range("A1:A3");
		format.value = "date";
		format.dispatchEvent(new Event("change", { bubbles: true }));
		await saved();

		const rows = app.saved().workbook.sheets[0]!.rows;
		expect(rows[0]?.map((cell) => cell?.value)).toEqual([
			46358,
			"2026-12-02",
			"2026-12-02",
			2,
		]);
		expect(rows[0]?.[0]).toMatchObject({
			input: "2026-12-02",
			format: { numberFormat: "date" },
		});
		expect(rows[1]?.[0]?.value).toBe(46360);
		expect(rows[2]?.[0]?.value).toBe("2026-02-30");
	});

	it.each(["typed", "pasted"])(
		"saves conditional expense totals from five %s rows",
		async (entry) => {
			const app = await editor({ blank: true });
			const expenses = [
				["Travel", "12.50"],
				["Meals", "25"],
				["Travel", "7.25"],
				["Lodging", "100"],
				["Supplies", "8"],
			];
			if (entry === "pasted") {
				select("A2");
				clipboard("paste", expenses.map((row) => row.join("\t")).join("\n"));
			} else {
				for (const [index, [category, amount]] of expenses.entries()) {
					edit(`A${index + 2}`, category!);
					edit(`B${index + 2}`, amount!);
				}
			}

			edit("A7", "Travel");
			edit("B7", "=SUMIF(A2:A6,A7,B2:B6)");
			edit("B8", "=SUMIFS($B$2:$B$6,$A$2:$A$6,$A$7)");
			edit("B9", '=SUMIFS(B2:B6,A2:A6,"Travel",B2:B6,">10")');
			await saved();

			expect([display("B7"), display("B8")]).toEqual(["19.75", "19.75"]);
			expect(
				app
					.saved()
					.rows.slice(6, 9)
					.map((row) => row[1]),
			).toEqual([19.75, 19.75, 12.5]);
		},
	);

	it("displays and copies clean totals while retaining stored formula precision", async () => {
		const app = await editor({ blank: true });
		const categories = ["Travel", "Meals", "Supplies", "Lodging", "Events"];
		const expenses = Array.from({ length: 500 }, (_, index) => {
			const i = index + 1;
			return [i, categories[index % 5], (1000 + ((i * 137) % 28000)) / 100];
		});
		const sumif = "=SUMIF(B15:B514,A515,C15:C514)";
		const sumifs = "=SUMIFS(C15:C514,B15:B514,A515)";
		range("A15");
		clipboard(
			"paste",
			[
				...expenses,
				[
					"Travel",
					sumif,
					"=0.000000000123456789012345",
					"0.1234567890123456",
					"=123456789012345.5",
				],
				...categories
					.slice(1)
					.map((category, index) => [
						category,
						`=SUMIF(B15:B514,A${516 + index},C15:C514)`,
					]),
				["", sumifs],
			]
				.map((row) => row.join("\t"))
				.join("\n"),
		);
		await saved();

		const rows = app.saved().workbook.sheets[0]!.rows;
		expect(rows[514]?.[1]).toMatchObject({
			input: sumif,
			value: 13484.500000000004,
		});
		expect(rows[519]?.[1]).toMatchObject({
			input: sumifs,
			value: 13484.500000000004,
		});

		await app.reopen();
		range("A515");
		expect(display("B515")).toBe("13484.5");
		expect(display("B520")).toBe("13484.5");
		expect(display("C515")).toBe("1.23456789012345e-10");
		expect(display("D515")).toBe("0.1234567890123456");
		expect(display("E515")).toBe("123456789012345.5");

		range("A515:B519");
		expect(clipboard("copy")).toBe(
			"Travel\t13484.5\nMeals\t13621.5\nSupplies\t13758.5\nLodging\t13615.5\nEvents\t13472.5",
		);
		range("C515:E515");
		expect(clipboard("copy")).toBe(
			"1.23456789012345e-10\t0.1234567890123456\t123456789012345.5",
		);
		range("B515");
		const total = clipboard("copy");
		range("B521");
		clipboard("paste", total);
		expect(q<HTMLInputElement>("#formula").value).toBe(
			"=SUMIF(B21:B520,A521,C21:C520)",
		);
	});

	it("pastes one formula per line without overwriting neighboring cells", async () => {
		const app = await editor();
		const formulas = Array.from(
			{ length: 5 },
			(_, index) => `=SUMIF(C2:C501,A${504 + index},E2:E501)`,
		);
		select("B1");
		clipboard("paste", formulas.join("\r\n") + "\r\n");
		await saved();

		const rows = app.saved().workbook.sheets[0]!.rows;
		expect(rows.slice(0, 5).map((row) => row[1]?.input)).toEqual(formulas);
		expect(rows[0]?.[2]?.input).toBe("=SUM(A1:B1)");
		expect(
			rows.slice(1, 5).flatMap((row) => row.slice(2).filter(Boolean)),
		).toEqual([]);
	});

	it("pastes into visible rows and downloads the same subtotals shown on opening a saved filter", async () => {
		const app = await editor({
			rows: [
				["Supplier", "Amount", "Subtotal"],
				["Keep", 1],
				["Hide", 20],
				["Keep", 3],
				["Hide", 40],
				["Keep", 5],
				["Total", "=SUBTOTAL(9,B2:B6)", "=SUBTOTAL(109,B2:B6)"],
			],
			prepareSheet(sheet) {
				sheet.filter = {
					row: 0,
					endRow: 5,
					columns: [0, 1, 2],
					criteria: { "0": ["s:Keep"] },
					rowOrder: [1, 2, 3, 4, 5],
					sort: null,
				};
			},
		});
		expect(app.saved().workbook.sheets[0]?.rows[6]?.[1]?.value).toBe(69);
		expect(display("B7")).toBe("9");
		expect(display("C7")).toBe("9");
		click("#download");
		click('[data-action="csv"]');
		await vi.waitFor(() =>
			expect(q<HTMLDialogElement>("#csv-dialog").open).toBe(true),
		);
		q<HTMLDialogElement>("#csv-dialog").close("visible");
		await vi.waitFor(() =>
			expect(app.call).toHaveBeenCalledWith(
				"app.download",
				expect.objectContaining({
					text: expect.stringContaining(
						"Keep,1,\r\nKeep,3,\r\nKeep,5,\r\nTotal,9,9",
					),
				}),
			),
		);

		select("B2");
		clipboard("paste", "10\n30\n50");
		await saved();
		const inputs = app.saved().workbook.sheets[0]!.rows.slice(1, 6);
		expect(inputs.map((row) => row[1]?.input)).toEqual([
			"10",
			"20",
			"30",
			"40",
			"50",
		]);
		expect(display("B7")).toBe("90");
		expect(display("C7")).toBe("90");
	});

	it.each([
		[
			"CSV",
			'"Books, used",12\nMusic,8',
			[
				["Books, used", "12"],
				["Music", "8"],
			],
		],
		[
			"CSV with formulas",
			'=IF(A2="x,y",1,0),12\n=SUM(1,2),8',
			[
				['=IF(A2="x,y",1,0)', "12"],
				["=SUM(1,2)", "8"],
			],
		],
		[
			"TSV with formulas",
			"Books\t=SUM(1,2)\nMusic\t=SUM(3,4)",
			[
				["Books", "=SUM(1,2)"],
				["Music", "=SUM(3,4)"],
			],
		],
	])("pastes %s into separate columns", async (_format, text, expected) => {
		const app = await editor({ blank: true });
		select("A1");
		clipboard("paste", text);
		await saved();

		const rows = app.saved().workbook.sheets[0]!.rows;
		expect(rows.map((row) => row.map((cell) => cell?.input))).toEqual(expected);
	});

	it("reviews and replaces matches in a range of a 500-row sheet, with one undo for Replace All", async () => {
		const app = await editor({
			rows: Array.from({ length: 500 }, (_, index) => [
				index === 1 ? '="Sample."' : "Sample.",
				"Sample.",
			]),
		});
		const type = (selector: string, value: string) => {
			const input = q<HTMLInputElement>(selector);
			input.value = value;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		};
		range("A1:A499");
		key("f", { metaKey: true });
		type("#find-value", "sample.");
		click("#find-replace-toggle");
		expect(q<HTMLInputElement>("#find-range").value).toBe("A1:A499");
		expect(q("#find-count").textContent).toBe("1 of 498");
		type("#find-range", "invalid");
		expect(q<HTMLButtonElement>("#find-replace-all").disabled).toBe(true);
		type("#find-range", "A1:A499");
		click("#find-next");
		expect(q<HTMLInputElement>("#range").value).toBe("A3");
		type("#find-replacement", "$& quoted");
		click("#find-replace-one");
		expect(q("#find-replace-status").textContent).toBe("1 cell replaced");
		expect(q<HTMLInputElement>("#range").value).toBe("A4");
		type("#find-replacement", "Final");
		click("#find-replace-all");
		expect(q("#find-replace-status").textContent).toBe("497 cells replaced");
		await saved();
		const [active, archive] = app.saved().workbook.sheets;
		expect(active!.rows[0]![0]).toMatchObject({
			input: "Final",
			format: { bold: true, numberFormat: "currency" },
		});
		expect(active!.rows[1]![0]!.input).toBe('="Sample."');
		expect(active!.rows[2]![0]!.input).toBe("$& quoted");
		expect(active!.rows[498]![0]!.input).toBe("Final");
		expect(active!.rows[499]![0]!.input).toBe("Sample.");
		expect(active!.rows.every((row) => row[1]?.input === "Sample.")).toBe(true);
		expect(archive!.rows[0]![0]!.input).toBe("Sample.");

		click("#undo");
		await saved();
		const restored = app.saved().workbook.sheets[0]!;
		expect(restored.rows.map((row) => row[0]?.input)).toEqual(
			Array.from({ length: 500 }, (_, index) =>
				index === 1 ? '="Sample."' : index === 2 ? "$& quoted" : "Sample.",
			),
		);
		expect(q("#find-count").textContent).toBe("497 found");
	});

	it("saves and reloads a blank Sheet's cells without turning grid letters into export headers", async () => {
		const app = await editor({ blank: true });
		edit("A1", "Lanterns");
		edit("B1", "42");
		edit("B2", "=B1*2");
		range("B28");
		edit("B28", "Final tally");
		await saved();

		const sheet = app.saved().workbook.sheets[0]!;
		expect(workbookColumnHeaders(sheet.columns)).toEqual([]);
		expect(sheet.rows[0]?.map((cell) => cell?.value)).toEqual(["Lanterns", 42]);
		expect(sheet.rows[1]?.[1]).toMatchObject({ input: "=B1*2", value: 84 });
		expect(sheet.rows[27]?.[1]?.value).toBe("Final tally");

		await app.reopen();
		expect(display("A1")).toBe("Lanterns");
		expect(display("B1")).toBe("42");
		expect(display("B2")).toBe("84");
		range("B28");
		expect(display("B28")).toBe("Final tally");
	});

	it("leaves a cell typed over with an arrow, but not one opened for editing", async () => {
		await editor();
		const type = (first: string, text: string) => {
			key(first);
			q<HTMLInputElement>(".cell-edit").value = text;
		};
		select("D12");
		type("a", "above");
		key("ArrowDown", {}, q(".cell-edit"));
		type("b", "below");
		key("ArrowRight", {}, q(".cell-edit"));
		expect(display("D12")).toBe("above");
		expect(display("D13")).toBe("below");
		expect(q(".cell-edit")).toBeNull();
		type("=", "=D12");
		key("ArrowLeft", {}, q(".cell-edit"));
		expect(q(".cell-edit")).not.toBeNull();
		key("Escape", {}, q(".cell-edit"));
		select("D12");
		key("F2");
		const input = q<HTMLInputElement>(".cell-edit");
		expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
		key("ArrowUp", {}, input);
		expect(q(".cell-edit")).not.toBeNull();
	});

	it("returns to the first field after tabbing across a record and selects whole axes", async () => {
		await editor();
		const address = () => q<HTMLInputElement>("#range").value;
		select("C3");
		key("x");
		key("Tab", {}, q(".cell-edit"));
		key("y");
		key("Tab", {}, q(".cell-edit"));
		key("z");
		key("Enter", {}, q(".cell-edit"));
		expect(address()).toBe("C4");
		key(" ", { shiftKey: true });
		expect(address()).toMatch(/^A4:[A-Z]+4$/);
		const row = address();
		select("C3");
		key(" ", { ctrlKey: true });
		expect(address()).toMatch(/^C1:C[0-9]+$/);
		const column = address();
		range("4:4");
		expect(address()).toBe(row);
		range("c:c");
		expect(address()).toBe(column);
	});

	it("jumps and extends across a pasted block, fills down and undoes the range", async () => {
		await editor();
		select("C3");
		clipboard("paste", "11\t12\r\n21\t22\r\n");
		select("C3");
		key("ArrowRight", { metaKey: true });
		expect(q<HTMLInputElement>("#range").value).toBe("D3");
		key("ArrowDown", { shiftKey: true });
		key("d", { metaKey: true });
		await vi.waitFor(() => expect(display("D4")).toBe("12"));
		key("z", { metaKey: true });
		expect(display("D4")).toBe("22");
		range("C3:D4");
		expect(clipboard("copy").replaceAll("\r", "").trim()).toBe(
			"11\t12\n21\t22",
		);
		key("Delete");
		expect(display("C3")).toBeFalsy();
		key("z", { metaKey: true });
		expect(display("C3")).toBe("11");
		expect(display("D4")).toBe("22");
	});

	it("inserts a function from the picker into the selected cell", async () => {
		await editor();
		select("B2");
		click("#fx");
		const search = q<HTMLInputElement>('[aria-label="Search functions"]');
		search.value = "vlookup";
		search.dispatchEvent(new Event("input", { bubbles: true }));
		key("Enter", {}, search);
		expect(q<HTMLInputElement>(".cell-edit").value).toBe("=VLOOKUP()");
	});

	it("keeps the sheet and explains a mismatched confirmation, then accepts Delete with trailing space", async () => {
		const app = await editor();
		const archive = () => q('[role="tab"][data-sheet="archive"]');
		const confirmDelete = (value: string) => {
			archive().dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
			);
			click('[data-action="delete-sheet"]');
			q<HTMLInputElement>("#command-value").value = value;
			click("#command-apply");
		};

		confirmDelete("delet");
		expect(archive()).not.toBeNull();
		expect(state()).toBe("error");
		expect(q(".status").textContent).toBe('Type "delete" to delete the sheet.');

		confirmDelete("Delete ");
		expect(archive()).toBeNull();
		await saved();
		expect(app.saved().workbook!.sheets.map((sheet) => sheet.id)).not.toContain(
			"archive",
		);
	});

	it.each([
		{ action: "row-height", range: "20–600" },
		{ action: "column-width", range: "36–640" },
	])(
		"keeps the current $action and shows the range for invalid entries",
		async ({ action, range }) => {
			await editor();
			const openSize = () => {
				click("#more");
				click(`[data-action="${action}"]`);
				return q<HTMLInputElement>("#command-value");
			};
			let input = openSize();
			const originalSize = input.value;
			for (const value of ["   ", "abc", "Infinity"]) {
				input.value = value;
				key("Enter", {}, input);
				expect(q(".status").textContent).toContain(`${range} pixels`);
				input = openSize();
				expect(input.value).toBe(originalSize);
			}
		},
	);

	it.each([true, false])(
		"shows the chart and matches its controls to the sheet's read-only state (%s)",
		async (readOnly) => {
			await editor({ readOnly, withChart: true });
			expect(q(".sheet-chart svg")).not.toBeNull();
			expect(document.querySelector(".chart-settings-button") !== null).toBe(
				!readOnly,
			);
			expect(document.querySelector(".chart-resize") !== null).toBe(!readOnly);
			expect(q<HTMLButtonElement>(".chart-copy").disabled).toBe(false);
		},
	);

	it("lets someone who can only view narrow the rows for themselves, and saves nothing", async () => {
		const app = await editor({
			readOnly: true,
			rows: [
				["Ana", "Mon"],
				["Ben", "Tue"],
				["Ana", "Wed"],
			],
		});
		click("#more");
		const item = [
			...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
		].find((entry) => entry.textContent === "Filter rows just for me…")!;
		expect(item.disabled).toBe(false);
		item.click();
		const box = q<HTMLInputElement>('.my-filter input[type="search"]');
		box.value = "ana";
		box.dispatchEvent(new Event("input"));
		const mine = q<HTMLButtonElement>("#my-filter-state");
		expect(mine.hidden).toBe(false);
		expect(mine.textContent).toBe("My filter: 2 of 3 rows · Clear");
		expect(q("#filter-state").hidden).toBe(true);
		mine.click();
		expect(mine.hidden).toBe(true);
		await app.settle();
		expect(app.outputsWrite).not.toHaveBeenCalled();
		expect(app.saved().workbook!.sheets[0]!.filter).toBeUndefined();
	});

	it("updates the read-only status when the host reports comment access", async () => {
		await editor({ readOnly: true });
		const status = q(".status span");
		expect(status.textContent).toBe("View only");
		for (const canComment of [true, false]) {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: "tedix/comments",
						params: { canComment, threads: [], reveal: 0, start: 0 },
					},
				}),
			);
			expect(status.textContent).toBe(canComment ? "Can comment" : "View only");
			expect(q("table").getAttribute("aria-readonly")).toBe("true");
		}
	});

	it("keeps the first point in a new chart and saves the first-row header setting", async () => {
		const categories = ["Travel", "Meals", "Software", "Training", "Equipment"];
		const app = await editor({
			rows: [
				["Category", "Total", null, "Expense", "Amount"],
				...categories.map((category, index) => [
					category,
					`=SUMIF(D2:D6,A${index + 2},E2:E6)`,
					null,
					category,
					(index + 1) * 10,
				]),
			],
		});
		const headerSetting = () =>
			q<HTMLInputElement>('#chart-settings [name="firstRowHeaders"]');
		const svg = () => document.querySelector(".sheet-chart svg")!;
		const points = () => [...svg().querySelectorAll("rect")];
		range("A1:B6");
		click("#add-chart");
		// Text above numbers starts as headers.
		click(".chart-settings-button");
		expect(headerSetting().checked).toBe(true);
		expect(points()).toHaveLength(5);
		const toggleHeaders = () => {
			headerSetting().click();
			click('#chart-settings button[type="submit"]');
		};
		toggleHeaders();
		expect(svg().textContent).toContain("Category");
		expect(points()).toHaveLength(6);

		click(".chart-settings-button");
		toggleHeaders();
		await vi.waitFor(() =>
			expect(
				app.saved().workbook!.sheets[0]!.charts?.[0]?.firstRowHeaders,
			).toBe(true),
		);
		await app.reopen();
		click(".chart-settings-button");
		expect(headerSetting().checked).toBe(true);
		expect(svg().textContent).not.toContain("Category");
		expect(svg().textContent).toContain("Total");
		for (const category of categories)
			expect(svg().textContent).toContain(category);
		expect(points()).toHaveLength(5);

		toggleHeaders();
		expect(points()).toHaveLength(6);

		click(".chart-settings-button");
		click("#chart-remove");
		range("A2:B6");
		click("#add-chart");
		click(".chart-settings-button");
		expect(headerSetting().checked).toBe(false);
		expect(svg().textContent).toContain("Travel");
		expect(points()).toHaveLength(5);
	});

	it("shows another person's save in place and asks which edit to keep when both changed one cell", async () => {
		const app = await editor();
		const first = cell("A1");
		select("B2");
		app.changeExternal(3);
		await app.settle();
		await vi.waitFor(() => expect(display("C1")).toBe("5"));
		// The update lands in the same cells: nothing is rebuilt or deselected.
		expect(cell("A1")).toBe(first);
		expect(cell("B2").classList.contains("active")).toBe(true);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		edit("A1", "8");
		await vi.advanceTimersByTimeAsync(10);
		expect(display("C1")).toBe("10");
		app.changeExternal(4);
		await app.settle();
		expect(q("#updates").textContent).toContain(
			"A1: Saved value: “4”. Yours: “8”.",
		);
		expect(display("C1")).toBe("10");
		expect(q<HTMLInputElement>("#formula").disabled).toBe(false);
		await vi.advanceTimersByTimeAsync(1200);
		expect(app.saved().rows[0]![0]).toBe(4);
		expect(app.outputsWrite).not.toHaveBeenCalled();
		choose("theirs");
		await app.settle();
		expect(display("C1")).toBe("6");
		expect(q("#updates").textContent).toBe("");
		expect(app.outputsWrite).not.toHaveBeenCalled();
	});

	it("says when someone else replaced a value just saved, and puts it back when asked", async () => {
		const app = await editor();
		edit("A1", "8");
		await vi.waitFor(() =>
			expect(q(".editor-save-status").dataset.state).toBe("saved"),
		);
		app.changeExternal(4);
		await vi.waitFor(() =>
			expect(q("#updates").textContent).toContain("“4” over your “8”"),
		);
		expect(display("C1")).toBe("6");
		[...q("#updates").querySelectorAll("button")]
			.find((button) => button.textContent === "Put mine back")!
			.click();
		await vi.waitFor(() => expect(display("C1")).toBe("10"));
		expect(q("#updates").textContent).toBe("");
	});

	it("does not offer to reinsert a row when someone edits the neighboring cell", async () => {
		const app = await editor({
			rows: [
				["Apple", 20],
				["Zebra", 10],
			],
		});
		edit("A1", "Apricot");
		await vi.waitFor(() =>
			expect(q(".editor-save-status").dataset.state).toBe("saved"),
		);
		app.changeExternal((rows) => void (rows[0]![1]!.input = "17"));
		await vi.waitFor(() => expect(display("B1")).toBe("17"));
		expect(display("A1")).toBe("Apricot");
		expect(q("#updates").textContent).toBe("");
	});

	it("puts a row back that someone else deleted right after text was saved in it", async () => {
		const app = await editor({
			rows: [
				["Ada", "Pier"],
				["Ben", "Deck"],
				["Cleo", "Bow"],
			],
		});
		edit("B2", "Engine");
		await vi.waitFor(() =>
			expect(q(".editor-save-status").dataset.state).toBe("saved"),
		);
		app.changeExternal((rows) => void rows.splice(1, 1));
		await vi.waitFor(() =>
			expect(q("#updates").textContent).toContain("deleted the row"),
		);
		expect(display("A2")).toBe("Cleo");
		[...q("#updates").querySelectorAll("button")]
			.find((button) => button.textContent === "Put mine back")!
			.click();
		await vi.waitFor(() => expect(display("B2")).toBe("Engine"));
		expect([display("A2"), display("A3"), display("B3")]).toEqual([
			"Ben",
			"Cleo",
			"Bow",
		]);
	});

	it("does not claim a cell that only moved up when this person deleted a row", async () => {
		const app = await editor({
			rows: [
				["Ada", "Pier"],
				["Ben", "Deck"],
				["Cleo", "Bow"],
			],
		});
		cell("A1").dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		);
		[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
			.find((item) => item.textContent!.includes("Delete selected rows"))!
			.click();
		await vi.waitFor(() => expect(app.saved().rows[0]![0]).toBe("Ben"));
		await vi.waitFor(() =>
			expect(q(".editor-save-status").dataset.state).toBe("saved"),
		);
		app.changeExternal((rows) => void (rows[1]![1]!.input = "Engine"));
		await vi.waitFor(() => expect(display("B2")).toBe("Engine"));
		expect(q("#updates").textContent).toBe("");
	});

	it("keeps undo working after someone else's save, without undoing their change", async () => {
		const app = await editor();
		edit("B1", "5");
		await vi.waitFor(() => expect(display("C1")).toBe("6"));
		app.changeExternal(4);
		await vi.waitFor(() => expect(display("C1")).toBe("9"));
		q<HTMLButtonElement>("#undo").click();
		// Their 4 in A1 stays; only the person's own 5 in B1 goes back to 2.
		await vi.waitFor(() => expect(display("C1")).toBe("6"));
		expect(display("B1")).toBe("2");
		expect(app.saved().rows[0]![0]).toBe(4);
	});

	it("leaves text being typed alone when an update arrives, then merges it", async () => {
		const app = await editor();
		select("C1");
		const formula = q<HTMLInputElement>("#formula");
		formula.focus();
		formula.value = "=A1*10";
		formula.dispatchEvent(new Event("input"));
		app.changeExternal(9);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(formula.value).toBe("=A1*10");
		expect(display("C1")).toBe("3");
		key("Enter", {}, formula);
		await vi.waitFor(() => expect(display("C1")).toBe("90"));
		await vi.waitFor(() => expect(app.revision()).toBe(3));
		expect(app.saved().workbook!.sheets[0]!.rows[0]![2]!.input).toBe("=A1*10");
		expect(app.saved().rows[0]![0]).toBe(9);
	});

	it("ignores delayed calculations from older edits and saves the latest formula values", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		let resolveOld: ((content: Sheet) => void) | undefined,
			oldSnapshot: Sheet | undefined;
		app.call.mockImplementation(async (method, args) => {
			if (method === "sheet.evaluate" && !oldSnapshot) {
				oldSnapshot = args!.content as Sheet;
				return new Promise<Sheet>((resolve) => {
					resolveOld = resolve;
				});
			}
			return original(method, args);
		});
		edit("A1", "5");
		await vi.waitFor(() => expect(resolveOld).toBeTypeOf("function"));
		edit("A1", "9");
		await vi.waitFor(() => expect(display("C1")).toBe("11"));
		resolveOld!(app.calculate(oldSnapshot!));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(display("C1")).toBe("11");
		await saved();
		expect(app.saved().rows[0]).toEqual([9, 2, 11]);
	});

	it("keeps the grid editable during a save, runs one save at a time and sends later edits next", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		let finish: (() => void) | undefined;
		app.call.mockImplementation(async (method, args) => {
			if (method === "outputs.patch" && !finish)
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			return original(method, args);
		});
		edit("A1", "12");
		await vi.waitFor(() => expect(display("C1")).toBe("14"));
		key("s", { ctrlKey: true });
		key("s", { ctrlKey: true });
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		expect(app.outputsWrite).not.toHaveBeenCalled();
		expect(q<HTMLInputElement>("#formula").disabled).toBe(false);
		edit("B1", "5");
		expect(display("B1")).toBe("5");
		finish!();
		await vi.waitFor(() => expect(app.revision()).toBe(3));
		expect(app.outputsWrite).toHaveBeenCalledTimes(2);
		expect(app.saved().rows[0]).toEqual([12, 5, 17]);
	});

	it.each([
		{ direction: "down", address: "A1:A8", shortcut: "d" },
		{ direction: "right", address: "A1:H1", shortcut: "r" },
	])(
		"saves the same fill-$direction patch from the toolbar and shortcut",
		async ({ direction, address, shortcut }) => {
			const patches = async (send: () => void) => {
				// Give newly added columns the same IDs in both runs.
				let nextId = 0;
				vi.spyOn(crypto, "randomUUID").mockImplementation(
					() => `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`,
				);
				const app = await editor();
				range(address);
				send();
				await saved();
				return app.call.mock.calls.filter(
					([method]) => method === "outputs.patch",
				);
			};
			const toolbarPatches = await patches(() => click(`#fill-${direction}`));
			expect(toolbarPatches).toHaveLength(1);
			expect(await patches(() => key(shortcut, { ctrlKey: true }))).toEqual(
				toolbarPatches,
			);
		},
	);

	it("fills a newly addressed range, keeps working when a save fails and saves once it can", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		app.call.mockImplementation(async (method, args) => {
			if (method === "outputs.patch") throw new Error("Content exceeds 1 MB");
			return original(method, args);
		});
		range("C1:C8");
		click("#fill-down");
		await vi.waitFor(() => expect(display("C8")).toBe("0"));
		key("s", { ctrlKey: true });
		await vi.waitFor(() => expect(state()).toBe("error"));
		expect(q(".status").textContent).toContain("Couldn't save");
		expect(q(".status").title).toContain("Content exceeds");
		expect(app.revision()).toBe(1);
		range("Z99");
		key("7");
		q<HTMLInputElement>(".cell-edit").value = "7";
		key("Enter", {}, q(".cell-edit"));
		expect(display("Z99")).toBe("7");
		expect(app.outputsWrite).not.toHaveBeenCalled();
		app.call.mockImplementation(original);
		await vi.waitFor(() => expect(app.revision()).toBe(2), { timeout: 8000 });
		await vi.waitFor(() => expect(saveStatus().textContent).toBe("Saved"));
		expect(app.saved().workbook!.sheets[0]!.rows[98]![25]!.input).toBe("7");
	}, 12000);

	it("restores changes that could not be saved before closing, then saves them", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		app.call.mockImplementation(async (method, args) => {
			if (method === "outputs.patch") throw new Error("Network unreachable");
			return original(method, args);
		});
		edit("A1", "7");
		await vi.waitFor(() => expect(app.drafts.has("output")).toBe(true));
		await app.reopen();
		expect(app.revision()).toBe(1);
		expect(q(".status").textContent).toContain("Restored your unsaved changes");
		expect(display("C1")).toBe("9");
		app.call.mockImplementation(original);
		await vi.waitFor(() => expect(app.revision()).toBe(2), { timeout: 4000 });
		await vi.waitFor(() => expect(app.drafts.size).toBe(0));
		expect(app.saved().rows[0]).toEqual([7, 2, 9]);
	});

	it("keeps the last formula and a concurrent cell change when closing mid-save", async () => {
		const app = await editor();
		const original = app.call.getMockImplementation()!;
		const { promise, resolve } = Promise.withResolvers<void>();
		const savedInFlight = Promise.withResolvers<void>();
		app.call.mockImplementation(async (method, args) => {
			const answer = await original(method, args);
			if (method !== "outputs.patch") return answer;
			const sent = app.saved();
			savedInFlight.resolve();
			await promise;
			return {
				...(answer as object),
				revision: { revision: app.revision() },
				catchUp: diffOutputContent(sent, app.saved()),
			};
		});
		edit("A1", "7");
		key("s", { ctrlKey: true });
		await savedInFlight.promise;
		edit("C1", "=A1*B1");
		const reopened = app.reopen();
		app.changeExternal((rows) => {
			rows[0]![1]!.input = "5";
		});
		resolve();
		await reopened;
		app.call.mockImplementation(original);
		expect(display("C1")).toBe("35");
		await vi.waitFor(() => expect(saveStatus().textContent).toBe("Saved"));
		expect(app.saved().rows[0]).toEqual([7, 5, 35]);
	});

	it("does not silently restore or rebase a draft after a concurrent revision", async () => {
		const app = await editor();
		app.offline(true);
		edit("A1", "7");
		await vi.waitFor(() => expect(app.drafts.has("output")).toBe(true));
		app.changeExternal(9);
		await app.reopen();
		app.offline(false);
		expect(display("C1")).toBe("11");
		expect(q("#updates").textContent).toContain("earlier visit");
		expect(q<HTMLInputElement>("#formula").disabled).toBe(true);
		choose("review");
		await vi.waitFor(() => expect(display("C1")).toBe("9"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(app.drafts.get("output")?.revision).toBe(1);
		expect(app.saved().rows[0]![0]).toBe(9);
		choose("theirs");
		await vi.waitFor(() => expect(display("C1")).toBe("11"));
		expect(app.drafts.size).toBe(0);
		expect(app.revision()).toBe(2);
	});

	it("never applies a retained draft to a different output binding", async () => {
		const app = await editor();
		app.outputsWrite.mockRejectedValue(new Error("Network unreachable"));
		edit("A1", "7");
		await vi.waitFor(() => expect(app.drafts.has("output")).toBe(true));
		app.retarget("different-output");
		await app.reopen();
		expect(display("C1")).toBe("3");
		expect(q(".status").textContent).not.toContain("Restored");
		expect(app.drafts.get("different-output")).toBeUndefined();
	});

	it("shows a fallback when the sheet context request fails", async () => {
		const app = await editor();
		const original = app.call.getMockImplementation()!;
		app.call.mockImplementation(async (method, args) => {
			if (method === "context") throw new Error("Failed to fetch");
			return original(method, args);
		});
		await app.reopen();
		expect(state()).toBe("error");
		expect(q(".status").textContent).toBe("This sheet can't be opened");
	});

	it("clears stale content and locks writes, copies and exports after source access is denied", async () => {
		const app = await editor();
		app.offline(true);
		edit("A1", "7");
		await vi.waitFor(() => expect(app.drafts.has("output")).toBe(true));
		app.outputsRead.mockRejectedValue(
			Object.assign(new Error("<html>Access denied</html>"), {
				name: "MalformedResponseError",
			}),
		);
		app.changeExternal(5);
		await vi.waitFor(() => expect(q(".grid").hidden).toBe(true));
		await vi.waitFor(() => expect(app.drafts.size).toBe(0));
		expect(document.querySelectorAll("td[data-row]")).toHaveLength(0);
		expect(q<HTMLInputElement>("#formula").value).toBe("");
		expect(q<HTMLInputElement>("#formula").disabled).toBe(true);
		expect(q<HTMLButtonElement>("#download").disabled).toBe(true);
		expect(q(".status").textContent).toBe("This sheet can't be opened");
		key("9");
		clipboard("paste", "secret");
		expect(clipboard("copy")).toBe("");
		key("s", { ctrlKey: true });
		expect(app.outputsWrite).not.toHaveBeenCalled();
		await app.reopen();
		expect(q(".grid").hidden).toBe(true);
		expect(app.drafts.size).toBe(0);
	});

	it("shows a save announced while the save before it is being read", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		let release: (() => void) | undefined;
		app.call.mockImplementation(async (method, args) => {
			const answer = await original(method, args);
			if (method === "outputs.changes" && !release)
				await new Promise<void>((resolve) => (release = resolve));
			return answer;
		});
		app.changeExternal(3);
		await vi.waitFor(() => expect(release).toBeTypeOf("function"));
		app.changeExternal(4);
		release!();
		await vi.waitFor(() => expect(display("C1")).toBe("6"));
	});

	it("orders draft clear after pending retention writes during Save", async () => {
		const app = await editor(),
			original = app.call.getMockImplementation()!;
		let finish: (() => void) | undefined,
			blocked = false;
		app.call.mockImplementation(async (method, args) => {
			if (method === "app.draft.write" && !blocked) {
				blocked = true;
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			}
			return original(method, args);
		});
		app.offline(true);
		edit("A1", "7");
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		app.offline(false);
		key("s", { ctrlKey: true });
		await vi.waitFor(() => expect(app.revision()).toBe(2));
		finish!();
		await vi.waitFor(() => expect(saveStatus().textContent).toBe("Saved"));
		await vi.waitFor(() => expect(app.drafts.size).toBe(0));
		await app.reopen();
		expect(display("C1")).toBe("9");
		expect(q(".status").textContent).not.toContain("Restored");
	});
});

it("a sheet without formulas gets the formula library's values on its own", () => {
	const cell = (input: string, numberFormat?: "text" | "date") => ({
		input,
		value: null,
		...(numberFormat ? { format: { numberFormat } } : {}),
	});
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["A"],
		rows: [],
	});
	const sheet = workbook.sheets[0]!;
	sheet.rows = [
		[cell("12.50"), cell(" TRUE "), cell(""), null, cell("1,200")],
		[cell("=A1", "text"), cell("2026-12-29", "date"), cell("2026-12-29")],
	];
	const plain = evaluateLiteralWorkbook(workbook);
	expect(plain).toEqual(evaluateWorkbook(workbook));
	expect(plain!.sheets[0]!.rows[0]![0]!.value).toBe(12.5);
	expect(sheet.rows[0]![0]!.value).toBeNull();
	sheet.rows[0]![0] = cell("=1+1");
	expect(evaluateLiteralWorkbook(workbook)).toBeNull();
});
