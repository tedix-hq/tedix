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
import {
	projectWorkbook,
	workbookFromProjection,
} from "@tedix/api-contract/utils/os-output-content";
import { evaluateWorkbook } from "./workbook-formulas";
import { mountSheetClient } from "../gadgets/sheet-client";
import type { SheetClientBridge } from "../gadgets/sheet-sync";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function editor({ readOnly = false, withChart = false } = {}) {
	document.body.innerHTML = '<div id="app"></div>';
	const calculate = (
		content: Omit<Sheet, "workbook"> & { workbook?: Sheet["workbook"] },
	): Sheet =>
		projectWorkbook(
			evaluateWorkbook(content.workbook ?? workbookFromProjection(content)),
		);
	let saved = calculate({
		kind: "sheet",
		columns: ["Amount", "Rate", "Total"],
		rows: [[1, 2, "=SUM(A1:B1)"]],
	});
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
	// Who saved the newest revision: a person, or an agent.
	let savedBy = "user";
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
				revision: { revision, createdByKind: savedBy },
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
	let mounted = await mountSheetClient(document.getElementById("app")!, {
		format: {
			...createNumberFormatters(() => "en-US"),
			date: createDateFormatter(
				() => "en-US",
				() => "UTC",
			).format,
		},
		call,
	} as SheetClientBridge);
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
			mounted = await mountSheetClient(document.getElementById("app")!, {
				format: {
					...createNumberFormatters(() => "en-US"),
					date: createDateFormatter(
						() => "en-US",
						() => "UTC",
					).format,
				},
				call,
			} as SheetClientBridge);
		},
		calculate,
		outputsRead,
		outputsWrite,
		saved: () => structuredClone(saved),
		revision: () => revision,
		changeExternal(value: number, by = "user", grow = false) {
			savedBy = by;
			saved.workbook!.sheets[0]!.rows[0]![0]!.input = String(value);
			// Someone wrote a cell beyond the grid: the rows in between are padded.
			if (grow) {
				const { rows, columns } = saved.workbook!.sheets[0]!;
				while (rows.length < 4) rows.push(rows[0]!.map(() => null));
				// Padding arrives as empty cells or as no cell at all.
				for (const row of rows) row.push({ input: "", value: null }, null);
				for (const label of ["D", "E"])
					columns.push({ ...columns[0]!, id: label, label });
				rows[3]![4] = { input: "far", value: "far" };
			}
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
	q<HTMLTableCellElement>(`td[aria-label="${address}"]`);
const click = (selector: string) => q<HTMLButtonElement>(selector).click();
function key(
	key: string,
	options: KeyboardEventInit = {},
	target: HTMLElement = q(".grid"),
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
	const data = {
		text,
		setData(_type: string, value: string) {
			this.text = value;
		},
		getData() {
			return this.text;
		},
	};
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", { value: data });
	q(".grid").dispatchEvent(event);
	return data.text;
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

it.each([
	'=VLOOKUP("a",A1:B3,"x")',
	'=HLOOKUP("a",A1:B3,"x")',
	'=INDEX(A1:B3,"x",1)',
	'=INDEX(A1:B3,1,"x")',
	'=INDEX(A1:B1,"x")',
	'=VLOOKUP("a",A1:B3,"Infinity")',
])("returns #VALUE! for an invalid index in %s", (formula) => {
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

describe("Portable Sheet grid", () => {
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
			for (const value of ["", "   ", "abc", "Infinity"]) {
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
			expect(q<HTMLSelectElement>('[aria-label="Chart type"]').disabled).toBe(
				readOnly,
			);
			expect(q<HTMLButtonElement>('[aria-label="Remove chart"]').disabled).toBe(
				readOnly,
			);
		},
	);

	it("shows another person's save in place, and keeps the person's value when both changed one cell", async () => {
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
		// The unsaved edit is the later one: it wins, and nobody is asked.
		expect(q("#updates").textContent).toBe("");
		expect(display("C1")).toBe("10");
		expect(q<HTMLInputElement>("#formula").disabled).toBe(false);
		vi.useRealTimers();
	});

	it("keeps undo working after someone else's save, without undoing their change", async () => {
		const app = await editor();
		edit("B1", "5");
		await vi.waitFor(() => expect(display("C1")).toBe("6"));
		app.changeExternal(4);
		await vi.waitFor(() => expect(display("C1")).toBe("9"));
		expect(q<HTMLButtonElement>("#undo").disabled).toBe(false);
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

	it("displays #VALUE! when a DATE argument cannot be converted to a finite number", async () => {
		await editor();
		edit("A1", '=DATE("x",1,1)');
		edit("B1", '=DATE(2026,"x",1)');
		edit("C1", '=DATE(2026,1,"x")');
		await vi.waitFor(() => {
			expect(display("A1")).toBe("#VALUE!");
			expect(display("B1")).toBe("#VALUE!");
			expect(display("C1")).toBe("#VALUE!");
		});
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
		edit("A1", "12");
		await vi.waitFor(() => expect(display("C1")).toBe("14"));
		let finish: (() => void) | undefined;
		app.call.mockImplementation(async (method, args) => {
			if (method === "outputs.patch" && !finish)
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			return original(method, args);
		});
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
		expect(cell("B1").classList.contains("active")).toBe(false);
	});

	it.each([
		{ direction: "down", address: "A1:A8", shortcut: "d" },
		{ direction: "right", address: "A1:H1", shortcut: "r" },
	])(
		"saves the same fill-$direction patch from the toolbar and shortcut",
		async ({ direction, address, shortcut }) => {
			// Give newly added columns the same IDs in both runs.
			let nextId = 0;
			vi.spyOn(crypto, "randomUUID").mockImplementation(
				() => `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`,
			);
			const toolbar = await editor();
			range(address);
			click(`#fill-${direction}`);
			await saved();
			const toolbarPatches = toolbar.call.mock.calls.filter(
				([method]) => method === "outputs.patch",
			);
			expect(toolbarPatches).toHaveLength(1);

			nextId = 0;
			const keyboard = await editor();
			range(address);
			key(shortcut, { ctrlKey: true });
			await saved();
			expect(
				keyboard.call.mock.calls.filter(
					([method]) => method === "outputs.patch",
				),
			).toEqual(toolbarPatches);
		},
	);

	it("fills a newly addressed range, keeps working when a save fails and saves once it can", async () => {
		const app = await editor();
		range("C1:C8");
		click("#fill-down");
		await vi.waitFor(() => expect(display("C8")).toBe("0"));
		const original = app.call.getMockImplementation()!;
		app.call.mockImplementation(async (method, args) => {
			if (method === "outputs.patch") throw new Error("Content exceeds 1 MB");
			return original(method, args);
		});
		key("s", { ctrlKey: true });
		await app.settle();
		expect(state()).toBe("error");
		expect(q(".status").textContent).toContain("Couldn't save");
		expect(q(".status").title).toContain("Content exceeds");
		expect(app.revision()).toBe(1);
		expect(display("C8")).toBe("0");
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
		expect(q("#updates").textContent).toContain("Keep mine");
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
		expect(state()).toBe("error");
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
