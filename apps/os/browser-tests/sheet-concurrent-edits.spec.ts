import assert from "node:assert/strict";
import type { Page, Route } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: two people edit the same Sheet in two tabs at once. Different
// cells, or new rows and columns past the stored edge, are all kept where they
// were typed, whether the server merges (A's save is held) or A's editor does
// (A's save fails for a moment); on the same cell A's unsaved value wins
// quietly. Nobody is asked anything. The Sheet editor has no unit merge tests,
// so this is the merge proof for Sheets.
const cell = (value: string | number) => ({ input: String(value), value });
const rows = Array.from({ length: 6 }, (_, row) => [
	cell(`Item ${row + 1}`),
	cell(row + 1),
]);
const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "td[data-row]",
	content: {
		kind: "sheet",
		columns: ["Name", "Amount"],
		rows: rows.map((row) => row.map((item) => item.value)),
		workbook: {
			activeSheetId: "s1",
			sheets: [
				{
					id: "s1",
					name: "Sheet1",
					columns: ["Name", "Amount"].map((label, index) => ({
						id: `c${index}`,
						label,
						width: 160,
					})),
					rows,
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	},
});
try {
	const a = await tabs.open();
	const b = await tabs.open();
	type Tab = typeof a;
	const at = (tab: Tab, row: number, column: number) =>
		tab.frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
	const type = async (tab: Tab, row: number, column: number, value: string) => {
		await tab.frame
			.locator('.status:not([data-state="loading"])')
			.waitFor({ state: "attached", timeout: 15_000 });
		const target = at(tab, row, column);
		await target.dblclick();
		const input = target.locator(".cell-edit");
		await input.fill(value);
		await input.press("Enter");
		await target.getByText(value, { exact: true }).waitFor();
	};
	const shows = (tab: Tab, row: number, column: number, value: string) =>
		at(tab, row, column)
			.getByText(value, { exact: true })
			.waitFor({ timeout: 15_000 });
	const question = (tab: Tab) =>
		tab.frame.getByRole("button", { name: "Keep mine" });
	const stored = async () =>
		(
			(await tabs.saved()).content.workbook.sheets[0].rows as {
				input: string;
			}[][]
		).map((row) => row.map((item) => item?.input ?? ""));
	/** Keep one tab's saves from reaching the server until released. */
	const hold = async (page: Page, fail = false) => {
		let release = () => {};
		const released = new Promise<void>((resolve) => (release = resolve));
		let open = false;
		const handler = async (route: Route) => {
			if (!open && fail) return route.abort("connectionfailed");
			if (!open) await released;
			await route.fallback();
		};
		await page.route("**/api/rpc/osWorkspaces/outputs/patch", handler);
		return {
			intercepted: fail
				? undefined
				: page.waitForRequest("**/api/rpc/osWorkspaces/outputs/patch"),
			release() {
				open = true;
				release();
			},
		};
	};
	const settle = async (expected: string[][], message: string) => {
		const deadline = Date.now() + 15_000;
		for (;;) {
			const now = await stored();
			if (JSON.stringify(now) === JSON.stringify(expected)) return;
			if (Date.now() > deadline) assert.deepEqual(now, expected, message);
			await a.page.waitForTimeout(250);
		}
	};
	const expected = rows.map((row) => row.map((item) => item.input));

	// 1. A's save is still on its way when B's lands: the server merges.
	let held = await hold(a.page);
	await type(a, 0, 1, "100");
	await held.intercepted;
	await type(b, 3, 0, "Bolts");
	expected[3]![0] = "Bolts";
	await settle(expected, "B saved while A's save was held");
	held.release();
	expected[0]![1] = "100";
	await settle(expected, "the server kept both cells");
	await shows(a, 3, 0, "Bolts");
	await shows(b, 0, 1, "100");
	assert.equal(await question(a).count(), 0, "A was not asked");
	assert.equal(await question(b).count(), 0, "B was not asked");
	await a.page.unroute("**/api/rpc/osWorkspaces/outputs/patch");

	// 2. A cannot save for a moment and B's change arrives meanwhile: A's
	// editor merges it into the unsaved sheet, then saves both.
	held = await hold(a.page, true);
	await type(a, 1, 1, "200");
	// A failed request can reach Playwright before the editor has entered its retry state.
	await a.page.waitForTimeout(1_500);
	await type(b, 4, 0, "Nuts");
	await shows(a, 4, 0, "Nuts");
	await shows(a, 1, 1, "200");
	assert.equal(await question(a).count(), 0, "A was not asked");
	held.release();
	expected[1]![1] = "200";
	expected[4]![0] = "Nuts";
	await settle(expected, "the editor merged and saved both cells");
	await shows(b, 1, 1, "200");
	assert.equal(await question(b).count(), 0, "B was not asked");
	await a.page.unroute("**/api/rpc/osWorkspaces/outputs/patch");

	// 3. Both change the same cell, and each another cell too.
	held = await hold(a.page, true);
	await type(a, 2, 1, "300");
	await type(a, 5, 0, "Washers");
	await a.page.waitForTimeout(1_500);
	await type(b, 2, 1, "333");
	await type(b, 5, 1, "66");
	// A's unsaved value is the later one: it wins quietly, nobody is asked.
	await shows(a, 2, 1, "300");
	assert.equal(await question(a).count(), 0, "A was not asked");
	held.release();
	expected[2]![1] = "300";
	expected[5] = ["Washers", "66"];
	await settle(expected, "A's value won the shared cell; the rest is kept");
	await shows(a, 5, 1, "66");
	await shows(b, 2, 1, "300");
	await shows(b, 5, 0, "Washers");
	await a.page.unroute("**/api/rpc/osWorkspaces/outputs/patch");

	// 4. Both type outside the sheet's stored rows and columns. Each new cell
	// stays at the position it was typed in, whether the editor merges (A's
	// save fails for a moment) or the server does (A's save is held).
	for (const [fail, at] of [
		[true, 9],
		[false, 14],
	] as const) {
		held = await hold(a.page, fail);
		await type(a, at, 0, "Far A");
		await type(a, 1, 3, `Wide A ${at}`);
		if (fail) await a.page.waitForTimeout(1_500);
		else await held.intercepted;
		await type(b, at - 2, 1, "Far B");
		await type(b, 2, 4, `Wide B ${at}`);
		if (fail) await shows(a, at - 2, 1, "Far B");
		else {
			const bSaved = Array.from({ length: at - 1 }, (_, row) =>
				Array.from({ length: 5 }, (_, column) => expected[row]?.[column] ?? ""),
			);
			bSaved[at - 2]![1] = "Far B";
			bSaved[2]![4] = `Wide B ${at}`;
			await settle(bSaved, "B saved before A's held save was released");
		}
		assert.equal(await question(a).count(), 0, "A was not asked");
		held.release();
		const grown = Array.from({ length: at + 1 }, (_, row) =>
			Array.from({ length: 5 }, (_, column) => expected[row]?.[column] ?? ""),
		);
		expected.splice(0, expected.length, ...grown);
		expected[at]![0] = "Far A";
		expected[1]![3] = `Wide A ${at}`;
		expected[at - 2]![1] = "Far B";
		expected[2]![4] = `Wide B ${at}`;
		await settle(expected, "every new cell is where it was typed");
		await Promise.all([
			shows(a, at - 2, 1, "Far B"),
			shows(a, 2, 4, `Wide B ${at}`),
			shows(b, at, 0, "Far A"),
			shows(b, 1, 3, `Wide A ${at}`),
		]);
		assert.equal(await question(a).count(), 0, "A was not asked");
		assert.equal(await question(b).count(), 0, "B was not asked");
		assert.equal(
			(await tabs.saved()).content.workbook.sheets[0].columns.length,
			5,
			"a column both added is one column",
		);
		await a.page.unroute("**/api/rpc/osWorkspaces/outputs/patch");
	}
	console.log(
		"Sheet concurrent edits passed: server merge, editor merge, new rows and columns, and the writer's value kept on the same cell",
	);
} finally {
	await tabs.stop();
}

for (const phone of [undefined, { width: 375, height: 844 }]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Name", "Amount"],
			rows: [
				["Name", "Amount"],
				["Zebra", 10],
				["Apple", 10],
			],
		},
	});
	try {
		const a = await tabs.open();
		const b = await tabs.open();
		const cellAt = (tab: typeof a, row: number, column: number) =>
			tab.frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
		const formula = a.frame.getByRole("textbox", { name: "Formula bar" });
		const select = async (address: string) => {
			const namebox = b.frame.getByRole("textbox", { name: "Cell or range" });
			await namebox.fill(address);
			await namebox.press("Enter");
		};
		const more = b.frame.getByRole("button", { name: "More actions" });
		const keep = a.frame.getByRole("button", { name: "Keep my version" });
		const useTheirs = a.frame.getByRole("button", {
			name: "Use their version",
		});

		for (const operation of ["sort", "insert"] as const) {
			const former = (await tabs.saved()).content.rows as (
				| string
				| number
				| null
			)[][];
			const amount = operation === "sort" ? 17 : 19;
			const target = cellAt(a, 1, 1);
			if (phone) await target.tap();
			else await target.dblclick();
			const editor = phone ? formula : target.locator(".cell-edit");
			await editor.fill(String(amount));

			const remoteRows =
				operation === "sort"
					? [former[0], former[2], former[1]]
					: [former[0], [null, null], former[1], former[2]];
			const peerSaved = tabs.waitForSave(
				b.page,
				(content) =>
					JSON.stringify((content as { rows: unknown }).rows) ===
					JSON.stringify(remoteRows),
			);
			if (operation === "sort") {
				await select("A1:B3");
				const sort = b.frame.locator("#sort-asc");
				if (await sort.isVisible()) await sort.click();
				else {
					await more.click();
					await b.frame.getByRole("menuitem", { name: "Sort A to Z" }).click();
				}
				const dialog = b.frame.getByRole("dialog", { name: "Sort A to Z" });
				await dialog
					.getByRole("checkbox", { name: "First row contains headers" })
					.check();
				await dialog.getByRole("button", { name: "Sort", exact: true }).click();
			} else {
				await select("A2");
				await more.click();
				await b.frame
					.getByRole("menuitem", { name: "Insert rows above" })
					.click();
			}
			await peerSaved;
			assert.equal(await editor.inputValue(), String(amount));
			await editor.press("Enter");
			await keep.waitFor({ timeout: 15_000 });
			await useTheirs.waitFor();
			await target.getByText(String(amount), { exact: true }).waitFor();
			assert.deepEqual(
				(await tabs.saved()).content.rows,
				remoteRows,
				"No positional write before the choice",
			);
			if (phone) {
				for (const button of [keep, useTheirs]) {
					const box = await button.boundingBox();
					assert(
						box && box.height >= 44 && box.x >= 0 && box.x + box.width <= 375,
					);
				}
			}

			const choiceSaved = tabs.waitForSave(
				a.page,
				(content) => (content as { rows: unknown[][] }).rows[1]?.[1] === amount,
			);
			if (phone) await keep.tap();
			else await keep.click();
			await choiceSaved;
			assert.deepEqual((await tabs.saved()).content.rows, [
				["Name", "Amount"],
				["Zebra", amount],
				["Apple", 10],
			]);
			await cellAt(b, 1, 1)
				.getByText(String(amount), { exact: true })
				.waitFor();
			console.log(
				`${phone?.width ?? 1280}px: peer ${operation}, kept Zebra=${amount}; saved Apple=10`,
			);
		}
	} finally {
		await tabs.stop();
	}
}
