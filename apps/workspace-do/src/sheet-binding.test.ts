import { describe, expect, test } from "bun:test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import type {
	OutputDetail,
	WorkspaceDataPort,
	WorkspaceRunPort,
} from "./data-port";
import { buildSheetBinding } from "./sheet-binding";
import { type StagedCapture, stagedDataPort } from "./staged-changes";
import type { StagedChanges } from "./staged-change-store";
import {
	evaluateWorkbook,
	refreshWorkbookDisplayCaches,
} from "@tedix/api-contract/utils/workbook-formulas";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import { sheetDiff, stagedTitle } from "./staged-change-review";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";

function fixture(
	ask = false,
	stage?: StagedCapture,
	actorKind: "tedi" | "user" = "tedi",
) {
	const content: Extract<OsOutputContent, { kind: "sheet" }> = {
		kind: "sheet",
		columns: ["A", "B"],
		rows: [[2, 4]],
		workbook: {
			activeSheetId: "main",
			sheets: [
				{
					id: "main",
					name: "Main",
					columns: [
						{ id: "a", label: "A", width: 120 },
						{ id: "b", label: "B", width: 120 },
					],
					rows: [
						[
							{ input: "2", value: 2, format: { bold: true } },
							{ input: "=A1*2", value: 4 },
						],
					],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};
	let output: OutputDetail = {
		id: "sheet",
		kind: "sheet",
		title: "Budget",
		status: "active",
		revision: 1,
		revisionId: "r1",
		updatedAt: "t",
		content,
	};
	let writes = 0;
	const data: WorkspaceDataPort = {
		workspace: async () => ({
			id: "workspace",
			name: "Workspace",
			description: null,
			organizationId: "org",
			projectIds: [],
		}),
		listOutputs: async () => [],
		getOutput: async (id) => (id === output.id ? output : null),
		outputTitle: async () => null,
		createOutput: async () => {
			throw new Error("Unused");
		},
		reviseOutput: async (input) => {
			if (input.expectedRevision !== output.revision)
				throw new Error("Revision conflict");
			writes++;
			output = {
				...output,
				revision: output.revision + 1,
				revisionId: `r${output.revision + 1}`,
				content: input.content,
			};
			return output;
		},
		listApps: async () => [],
		listAppVersions: async () => [],
		getAppAccess: async () => [],
		getAppCode: async () => {
			throw new Error("unused");
		},
		editAppFiles: async () => {
			throw new Error("unused");
		},
		publishAppDraft: async () => {
			throw new Error("unused");
		},
		listAppOperations: async () => {
			throw new Error("unused");
		},
		runAppOperation: async () => {
			throw new Error("unused");
		},
		checkNewApp: async () => {
			throw new Error("unused");
		},
		readableFileTitles: async () => [],
		allowAppRead: async () => {
			throw new Error("unused");
		},
		createApp: async () => {
			throw new Error("unused");
		},
		registerAppSchedule: async () => {
			throw new Error("unused");
		},
		listResources: async () => [],
		listWork: async () => [],
		listOpenWork: async () => ({
			covers: "linked_projects",
			workspaceTasks: null,
			notSearched: [],
			items: [],
			projects: [],
		}),
		createWork: async () => {
			throw new Error("unused");
		},
	};
	const adapters = createInMemoryAdapters(
		ask ? { policies: { output: { disposition: "ask" } } } : {},
	);
	const binding = buildSheetBinding({
		data: stage
			? stagedDataPort(
					data as WorkspaceDataPort & WorkspaceRunPort,
					{
						pendingFor: () => undefined,
						creating: () => undefined,
						pending: () => [],
					} as unknown as StagedChanges,
					"conversation",
					stage,
				)
			: data,
		...adapters,
		actor: { id: "agent", kind: actorKind, organizationId: "org" },
		source: { surface: "workspace_object", traceId: "test" },
	});
	const edit = (startRow = 0, startColumn = 0) =>
		binding.edit({
			outputId: "sheet",
			expectedRevision: 1,
			startRow,
			startColumn,
			cells: [[3]],
		});
	return { binding, edit, adapters, writes: () => writes };
}
describe("Sheet binding", () => {
	test("a tedi links a photo area and keeps it on a numeric correction", async () => {
		const { binding, writes } = fixture();
		const cell = { outputId: "sheet", startRow: 0, startColumn: 0 };
		const source = {
			outputId: "00000040-0000-4000-8000-000000000001",
			revision: 1,
			locator: { kind: "image", x: 43, y: 42, width: 52, height: 39 },
		} as const;
		await expect(
			binding.edit({
				...cell,
				expectedRevision: 1,
				cells: [],
				source: { ...source, locator: { ...source.locator, width: 58 } },
			}),
		).rejects.toThrow();
		expect(writes()).toBe(0);
		await binding.edit({ ...cell, expectedRevision: 1, cells: [], source });
		const linked = await binding.read({ outputId: "sheet" });
		expect(linked.content.workbook.sheets[0]?.rows[0]?.[0]?.source).toEqual(
			source,
		);
		await binding.edit({
			...cell,
			expectedRevision: linked.revision,
			cells: [[99]],
		});
		const corrected = await binding.read({ outputId: "sheet" });
		expect(corrected.content.workbook.sheets[0]?.rows[0]?.[0]).toMatchObject({
			input: "99",
			value: 99,
			source,
		});
	});

	test("an agent can save and read a repeated-value color rule", async () => {
		const { binding } = fixture();
		const { content, revision } = await binding.read({ outputId: "sheet" });
		const colorRules = [
			{
				id: "repeat",
				range: "B2:B10",
				when: "repeated",
				compareColumn: 0,
				bold: true,
			},
		] as const;
		await binding.replace({
			outputId: "sheet",
			expectedRevision: revision,
			content: {
				...content,
				workbook: {
					...content.workbook,
					sheets: content.workbook.sheets.map((sheet) => ({
						...sheet,
						colorRules,
					})),
				},
			},
		});
		const saved = await binding.read({ outputId: "sheet" });
		expect(saved.content.workbook.sheets[0]?.colorRules).toEqual(colorRules);
	});

	test("filtering overdue unpaid invoices keeps every row and identifies dates needing review", async () => {
		const { binding } = fixture();
		const content = {
			kind: "sheet",
			columns: ["A", "B", "C"],
			rows: [
				["Due", "Amount", "Paid"],
				["2026-12-01", 100, 0],
				["2026-12-31", 100, 0],
				["2026-12-01", 100, 100],
				["2026-02-30", 100, 0],
				[null, 100, 0],
			],
		};
		const before = await binding.replace({
			outputId: "sheet",
			expectedRevision: 1,
			content,
		});
		const filtered = await binding.filter({
			outputId: "sheet",
			expectedRevision: before.revision,
			filter: {
				row: 0,
				endRow: 5,
				columns: [0, 1, 2],
				criteria: {},
				conditions: {
					0: { kind: "dateBefore", day: "2026-12-31" },
					1: { kind: "openBalance", paidColumn: 2 },
				},
			},
		});
		if (filtered.content?.kind !== "sheet" || before.content?.kind !== "sheet")
			throw new Error("Expected sheet");
		const sheet = filtered.content.workbook.sheets[0]!;
		expect(sheet.rows).toEqual(before.content.workbook.sheets[0]!.rows);
		expect(filtered.content.rows).toEqual(content.rows);
		expect(filteredRows(sheet)).toEqual(new Set([2, 3]));
		expect(filtered.reviewRows).toEqual([5, 6]);
		expect(filtered.reviewNote).toContain("Rows 5–6");
		expect(filtered.reviewNote).toContain("stay visible");
		expect(filtered.reviewNote).toContain("3 of 5 rows show");
		const shortened = await binding.replace({
			outputId: "sheet",
			expectedRevision: filtered.revision,
			content: { ...content, rows: content.rows.slice(0, 2) },
		});
		expect(
			stagedTitle({
				kind: "output",
				creates: false,
				output: shortened,
				before: filtered.content,
				edits: 1,
			}),
		).toContain("delete 4 rows");
	});
	test.each(["user", "tedi"] as const)(
		"applies calendar months and inclusive ranges as %s through the shared filter",
		async (actorKind) => {
			const { binding, writes } = fixture(false, undefined, actorKind);
			const outputId = "sheet";
			const content = {
				kind: "sheet",
				columns: ["Date"],
				rows: [
					["2027-01-31"],
					["2027-02-01"],
					["2027-02-28"],
					["2027-03-01"],
					[null],
					["2027-02-29"],
				],
			};
			const before = await binding.replace({
				outputId,
				expectedRevision: 1,
				content,
			});
			const apply = (
				expectedRevision: number,
				rule:
					| { kind: "dateMonth"; month: string }
					| { kind: "dateRange"; start: string; end: string },
			) =>
				binding.filter({
					outputId,
					expectedRevision,
					filter: {
						row: -1,
						endRow: 5,
						columns: [],
						criteria: {},
						conditions: { 0: rule },
					},
				});
			const month = await apply(before.revision, {
				kind: "dateMonth",
				month: "2027-02",
			});
			let saved = await binding.read({ outputId });
			expect(saved.content.rows).toEqual(content.rows);
			expect(filteredRows(saved.content.workbook.sheets[0]!)).toEqual(
				new Set([0, 3]),
			);
			expect(month.reviewRows).toEqual([5, 6]);
			expect(month.reviewNote).toContain("stay visible");
			const range = await apply(month.revision, {
				kind: "dateRange",
				start: "2027-02-28",
				end: "2027-03-01",
			});
			saved = await binding.read({ outputId });
			expect(filteredRows(saved.content.workbook.sheets[0]!)).toEqual(
				new Set([0, 1]),
			);
			expect(range.reviewRows).toEqual([5, 6]);
			await expect(
				apply(range.revision, {
					kind: "dateRange",
					start: "2027-03-01",
					end: "2027-02-28",
				}),
			).rejects.toThrow();
			expect(writes()).toBe(3);
		},
	);

	test("filters and clears the first data row under column labels", async () => {
		const { binding } = fixture();
		const outputId = "sheet";
		const content = {
			kind: "sheet",
			columns: ["Date", "Status", "Amount", "Name"],
			rows: [
				["2026-12-31", "Paid", 99, "Oak"],
				...["Ash", "Elm", "Fir", "Pine", "Yew", "Birch"].map((name) => [
					"2027-02-01",
					"Unpaid",
					20,
					name,
				]),
			],
		};
		const before = await binding.replace({
			outputId,
			expectedRevision: 1,
			content,
		});
		expect((await binding.read({ outputId })).columnHeaders).toEqual(
			content.columns,
		);
		const filter = {
			row: -1,
			endRow: 6,
			columns: [],
			criteria: { 1: ["s:Unpaid"] },
		};
		const unpaid = await binding.filter({
			outputId,
			expectedRevision: before.revision,
			filter,
		});
		if (unpaid.content?.kind !== "sheet" || before.content?.kind !== "sheet")
			throw new Error("Expected sheet");
		expect(filteredRows(unpaid.content.workbook.sheets[0]!)).toEqual(
			new Set([0]),
		);
		const paid = await binding.filter({
			outputId,
			expectedRevision: unpaid.revision,
			filter: {
				...filter,
				criteria: { 1: ["s:Paid"] },
				conditions: { 0: { kind: "dateBefore", day: "2027-02-01" } },
			},
		});
		if (paid.content?.kind !== "sheet") throw new Error("Expected sheet");
		expect(sheetDiff(unpaid.content, paid.content).changes).toEqual([
			{
				kind: "filter",
				rules: [
					{ kind: "values", column: "Status", values: ["Paid"] },
					{ kind: "dateBefore", column: "Date", day: "2027-02-01" },
				],
				was: [{ kind: "values", column: "Status", values: ["Unpaid"] }],
				keepsRows: true,
				range: [1, 7],
			},
		]);
		expect([...filteredRows(paid.content.workbook.sheets[0]!)]).toEqual([
			1, 2, 3, 4, 5, 6,
		]);
		const cleared = await binding.filter({
			outputId,
			expectedRevision: paid.revision,
			filter: null,
		});
		expect(cleared.content).toEqual(before.content);
	});

	test("converts text amounts and dates as the button does and names unclear cells", async () => {
		const { binding } = fixture();
		const rows = [
			["Invoice", "Customer", "Amount", "Due date", "Status"],
			["INV-101", "Ana", "1.234", "03/07/2025", "Unpaid"],
			["INV-102", "Ben", "250.00", "15/11/2026", "Unpaid"],
			["INV-103", "Cem", "nope", "20/03/2027", "Unpaid"],
			["INV-104", "Dia", "980.50", "31/02/2027", "Paid"],
			["INV-105", "Eli", "1,420.00", "28/10/2026", "Unpaid"],
			["INV-106", "Fay", "75.25", "25/04/2027", "Unpaid"],
		];
		let revision = (
			await binding.replace({
				outputId: "sheet",
				expectedRevision: 1,
				content: { kind: "sheet", columns: ["A", "B", "C", "D", "E"], rows },
			})
		).revision;
		const convert = async (column: number, format: "en-US" | "dmy") => {
			const result = await binding.convert({
				outputId: "sheet",
				expectedRevision: revision,
				column,
				format,
				firstRowIsHeader: true,
			});
			revision = result.revision;
			return result;
		};
		const amounts = await convert(2, "en-US");
		const dates = await convert(3, "dmy");
		expect(amounts.conversion.unchanged.map(({ cell }) => cell)).toEqual([
			"C2",
			"C4",
		]);
		expect(dates.conversion.unchanged).toEqual([
			{ cell: "D2", text: "03/07/2025", reason: "ambiguous" },
			{ cell: "D5", text: "31/02/2027", reason: "invalid" },
		]);
		if (dates.content?.kind !== "sheet") throw new Error("Expected sheet");
		expect(dates.content.rows.map((row) => row.slice(0, 5))).toEqual(rows);
		const saved = dates.content.workbook.sheets[0]!.rows.slice(1);
		const shown = (column: number) =>
			saved.map((row) =>
				formatWorkbookNumber(row[column] ?? null, { locale: "en-GB" }),
			);
		expect(shown(5)).toEqual(["", "250.00", "", "980.50", "1,420.00", "75.25"]);
		expect(shown(6)).toEqual([
			"",
			"15/11/2026",
			"20/03/2027",
			"",
			"28/10/2026",
			"25/04/2027",
		]);
		await expect(convert(0, "dmy")).rejects.toThrow("Nothing was converted");
	});
	test("a date formula an agent writes shows as a date, not as a day count", async () => {
		const formulas = [
			["=DATE(2026,11,15)", '=iferror(DATE(2026,11,15),"a)b")+30'],
			["=TODAY()-DATE(2026,1,1)", "=SUM(1,2)"],
		];
		const input = { outputId: "sheet", expectedRevision: 1 };
		const checkDisplay = (output: OutputDetail) => {
			if (output.content?.kind !== "sheet") throw new Error("Expected sheet");
			const { workbook } = output.content;
			expect(
				workbook.sheets[0]!.rows[0]![0]?.format?.numberFormat,
			).toBeUndefined();
			for (const calculated of [
				evaluateWorkbook(workbook),
				refreshWorkbookDisplayCaches(workbook),
			]) {
				const rows = calculated.sheets[0]!.rows;
				expect(
					rows[0]!.map((cell) =>
						formatWorkbookNumber(cell, { locale: "en-US" }),
					),
				).toEqual(["11/15/2026", "12/15/2026"]);
				expect(rows[1]!.map((cell) => cell?.valueFormat)).toEqual([
					undefined,
					undefined,
				]);
			}
		};
		const edited = await fixture().binding.edit({
			...input,
			startRow: 0,
			startColumn: 0,
			cells: formulas,
		});
		checkDisplay(edited);
		const replaced = await fixture(false, { writes: [] }).binding.replace({
			...input,
			content: { kind: "sheet", columns: ["A", "B"], rows: formulas },
		});
		checkDisplay(replaced);
	});
	test("a formula shows a date or a number by the branch it takes and the cells it adds", async () => {
		const { binding } = fixture();
		const shown = async (cells: string[][], expectedRevision: number) => {
			const edited = await binding.edit({
				outputId: "sheet",
				expectedRevision,
				startRow: 0,
				startColumn: 0,
				cells,
			});
			if (edited.content?.kind !== "sheet") throw new Error("Expected sheet");
			return evaluateWorkbook(edited.content.workbook).sheets[0]!.rows.map(
				(row) =>
					row.map((cell) => formatWorkbookNumber(cell, { locale: "en-US" })),
			);
		};
		const formulas = [
			["=IF(1=0,DATE(2026,11,15),250)", "=IF(1=1,DATE(2026,11,15),250)"],
			["=IF(A4=1,DATE(2026,11,15),250)", "=IF(A4=1,250,DATE(2026,11,15))+30"],
			["=IFERROR(1/A4,(DATE(2026,11,15)))", "=IF(A4=1,TODAY(),B5)"],
		];
		const sums = [
			["=IF(A4=1,DATE(2026,11,15)+A4,DATE(2026,11,15))", "=A4+B5+A4*7"],
			["=IF(A4=1,DATE(2026,11,15)-B5,B5-A4)", "=DATE(2026,11,20)-B5+A4"],
			["=DATE(2026,11,15)+A4", "=IF(A4=1,ISERROR(B5)+250,B5+A4)"],
			["=DATE(2026,11,15)+A4/2", "=IF(A4=1,B5,1)*2"],
		];
		const dates = ["", "=(DATE(2026,11,15))"];
		expect(await shown([...formulas, ["1", ""], dates, ...sums], 1)).toEqual([
			["250", "11/15/2026"],
			["11/15/2026", "280"],
			["1", expect.stringMatching(/^\d+\/\d+\/20\d\d$/)],
			["1", ""],
			["", "11/15/2026"],
			["11/16/2026", "11/23/2026"],
			["0", "6"],
			["11/16/2026", "250"],
			["11/15/2026, 12:00:00 PM", "92682"],
		]);
		// The same formulas after the cell they read changes.
		expect(await shown([...formulas, ["0", ""], dates, ...sums], 2)).toEqual([
			["250", "11/15/2026"],
			["250", "12/15/2026"],
			["11/15/2026", "11/15/2026"],
			["0", ""],
			["", "11/15/2026"],
			["11/15/2026", "11/15/2026"],
			["11/15/2026", "5"],
			["11/15/2026", "11/15/2026"],
			["11/15/2026", "2"],
		]);
	});
	test("a Date-formatted reference needs a numeric date value to pass its format on", async () => {
		const { binding } = fixture();
		const outputId = "sheet";
		const { content } = await binding.read({ outputId });
		content.rows = [
			[null, null],
			[null, null],
		];
		content.workbook.sheets[0]!.rows = [
			[{ input: "", value: null, format: { numberFormat: "date" } }, null],
			[
				{
					input: "=IF(FALSE,DATE(2026,11,15),FALSE)",
					value: false,
					format: { numberFormat: "date" },
				},
				null,
			],
		];

		const seeded = await binding.replace({
			outputId,
			expectedRevision: 1,
			content,
		});
		const edited = await binding.edit({
			outputId,
			expectedRevision: seeded.revision,
			startRow: 0,
			startColumn: 1,
			cells: [["=A1+1"], ["=A2+1"]],
		});
		const readResults = (output: OutputDetail) => {
			if (output.content?.kind !== "sheet") throw new Error("Expected sheet");
			return evaluateWorkbook(output.content.workbook).sheets[0]!.rows.map(
				(row) => formatWorkbookNumber(row[1] ?? null, { locale: "en-US" }),
			);
		};
		expect(readResults(edited)).toEqual(["1", "1"]);

		const fill = (expectedRevision: number, input: string | null) =>
			binding.edit({
				outputId,
				expectedRevision,
				startRow: 0,
				startColumn: 0,
				cells: [[input]],
			});
		const dated = await fill(edited.revision, "2026-11-15");
		expect(readResults(dated)).toEqual(["11/16/2026", "1"]);
		expect(readResults(await fill(dated.revision, null))).toEqual(["1", "1"]);
	});
	test("counts all seven value edits and both formatting edits when the card shows only six", async () => {
		const { binding } = fixture();
		const amounts = [250, 980.5, 75.25, 12, 13, 14, 15];
		const text = (value: number, index: number) =>
			index === 2 ? "75.25" : value.toFixed(2);
		const before = await binding.replace({
			outputId: "sheet",
			expectedRevision: 1,
			content: {
				kind: "sheet",
				columns: ["A", "B"],
				rows: [
					["Invoice", "Amount"],
					...amounts.map((value, i) => [`INV-10${i + 1}`, text(value, i)]),
				],
			},
		});
		if (before.content?.kind !== "sheet") throw new Error("Expected sheet");
		const asText = structuredClone(before.content);
		for (const [i, value] of amounts.entries()) {
			const cell = asText.workbook.sheets[0]!.rows[i + 1]![1]!;
			cell.input = text(value, i);
			cell.value = text(value, i);
		}
		const after = structuredClone(asText);
		for (const [i, value] of amounts.entries()) {
			const cell = after.workbook.sheets[0]!.rows[i + 1]![1]!;
			cell.input = String(value);
			cell.value = value;
		}
		for (const cell of after.workbook.sheets[0]!.rows[0]!.slice(0, 2))
			cell.format = { numberFormat: "currency" };

		const card = sheetDiff(asText, after);
		const all = sheetChanges(asText, after);
		expect(all).toHaveLength(9);
		expect(card.changes).toEqual(all.slice(0, 6));
		expect(card.more).toBe(3);
		expect(all.slice(-2)).toEqual(
			["A1", "B1"].map((cell) => ({
				kind: "formats",
				cells: 1,
				detail: { cell, edits: [{ field: "numberFormat", after: "currency" }] },
			})),
		);
		expect(all).toContainEqual({
			kind: "cell",
			cell: "B4",
			row: "INV-103",
			before: "75.25",
			after: "75.25",
			types: ["text", "number"],
		});
	});
	test("holds a range write for approval without mutating the output", async () => {
		const { edit, adapters, writes } = fixture(true);
		await expect(edit()).rejects.toThrow();
		expect(writes()).toBe(0);
		const [record] = await adapters.accountability.list();
		expect(record?.outcome).toBe("needs_approval");
	});
	test("records canonical CAS edits while preserving formula inputs, cached values and formats", async () => {
		const { binding, edit, adapters, writes } = fixture();
		const edited = await edit();
		if (edited.content?.kind !== "sheet") throw new Error("Expected sheet");
		expect(edited.content.workbook!.sheets[0]!.rows[0]).toEqual([
			{ input: "3", value: 3, format: { bold: true } },
			{ input: "=A1*2", value: 4 },
		]);
		const [record] = await adapters.accountability.list();
		expect(record?.before?.revisionId).toBe("r1");
		expect(record?.after?.revisionId).toBe("r2");
		expect(record?.undo).toEqual({
			kind: "rollback_revision",
			toRevision: record?.before,
		});
		await expect(
			binding.replace({
				outputId: "sheet",
				expectedRevision: 1,
				content: edited.content,
			}),
		).rejects.toThrow("Revision conflict");
		expect(writes()).toBe(1);
	});
	test("refuses rows changed against the old workbook instead of staging them", async () => {
		const capture: StagedCapture = { writes: [] };
		const { binding } = fixture(false, capture);
		const read = await binding.read({ outputId: "sheet" });
		await expect(
			binding.replace({
				outputId: "sheet",
				expectedRevision: 1,
				content: { ...read.content, rows: [[3, 6]] },
			}),
		).rejects.toThrow("rows and its workbook disagree");
		expect(capture.writes).toEqual([]);
		const staged = await binding.replace({
			outputId: "sheet",
			expectedRevision: 1,
			content: { kind: "sheet", columns: ["A", "B"], rows: [[3, 6]] },
		});
		expect(staged.revision).toBe(2);
		expect(capture.writes).toHaveLength(1);
	});
	test("rejects unavailable documents, malformed ranges and writes outside sheet bounds", async () => {
		const { binding, edit, writes } = fixture();
		await expect(
			binding.read({ outputId: "another-workspace" }),
		).rejects.toThrow();
		await expect(edit(0, 2)).rejects.toThrow();
		await expect(edit(OS_SHEET_MAX_ROWS, 0)).rejects.toThrow();
		await expect(edit(-1, 0)).rejects.toThrow();
		expect(writes()).toBe(0);
	});
});
