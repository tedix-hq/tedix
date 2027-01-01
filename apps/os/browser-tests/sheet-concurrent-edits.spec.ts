import assert from "node:assert/strict";
import type { Page, Route } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: two people edit the same Sheet in two tabs at once. Different
// cells, or new rows and columns past the stored edge, are all kept where they
// were typed, whether the server merges (A's save is held) or A's editor does
// (A's save fails for a moment). Overlapping values and new entries in the
// same blank row each get a choice.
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
	await type(b, 5, 1, "66");
	await type(b, 2, 1, "333");
	const putBack = a.frame.getByRole("button", { name: "Put mine back" });
	await putBack.waitFor();
	assert.match(await a.frame.locator("#updates").innerText(), /“333”.*“300”/);
	held.release();
	await a.frame.getByRole("button", { name: "Keep saved value" }).click();
	expected[2]![1] = "333";
	expected[5] = ["Washers", "66"];
	await settle(
		expected,
		"B's value stayed in the shared cell; the rest is kept",
	);
	await shows(a, 5, 1, "66");
	await shows(b, 2, 1, "333");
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
		"Sheet concurrent edits passed: server merge, editor merge, new rows and columns, and recovery of the overlapping value",
	);
} finally {
	await tabs.stop();
}

for (const width of [1440, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "sheet",
		desktopWidth: width,
		phone: phone ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Item", "Quantity"],
			rows: [
				["Nuts", 5],
				["Bolts", 10],
				["Washers", 8],
			],
		},
	});
	try {
		const a = await tabs.open();
		const b = await tabs.open();
		const cell = (tab: typeof a, row: number, column: number) =>
			tab.frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
		const activate = (target: ReturnType<typeof cell>) =>
			phone ? target.tap() : target.click();
		const edit = async (tab: typeof a, row: number) => {
			const target = cell(tab, row, 1);
			if (phone) {
				await target.tap();
				return tab.frame.getByRole("textbox", { name: "Formula bar" });
			}
			await target.dblclick();
			return target.locator(".cell-edit");
		};
		const mine = a.frame.getByRole("button", { name: "Put mine back" });
		const saved = a.frame.getByRole("button", { name: "Keep saved value" });
		const name = a.frame.locator("#updates");
		for (const filtered of [false, true]) {
			if (filtered) {
				await activate(a.frame.getByRole("button", { name: "More actions" }));
				await activate(
					a.frame.getByRole("menuitem", { name: "Filter rows just for me…" }),
				);
				await a.frame
					.getByRole("searchbox", { name: "Filter rows just for me" })
					.fill("Bolts");
				await activate(a.frame.getByRole("button", { name: "Done" }));
				await cell(a, 0, 0).waitFor({ state: "hidden" });
				await cell(b, 0, 0).waitFor();
			}
			const myValue = filtered ? 22 : 21;
			const peerValue = filtered ? 33 : 32;
			const peerOther = filtered ? 6 : 7;
			const editor = await edit(a, 1);
			await editor.fill(String(myValue));

			// B changes a second cell in the same save, so recovery has
			// something concrete to preserve besides the rest of the sheet.
			const firstSaved = tabs.waitForSave(b.page, (content) => {
				const { rows } = content as { rows: unknown[][] };
				return rows[0]?.[1] === peerOther && rows[1]?.[1] === peerValue;
			});
			const target = cell(b, 0, 1);
			await activate(target);
			await target.evaluate((element, values) => {
				const clipboardData = new DataTransfer();
				clipboardData.setData("text/plain", values);
				element.dispatchEvent(
					new ClipboardEvent("paste", { bubbles: true, clipboardData }),
				);
			}, `${peerOther}\n${peerValue}`);
			await firstSaved;
			assert.equal(await editor.inputValue(), String(myValue));
			await editor.press("Enter");
			await mine.waitFor();
			await saved.waitFor();
			assert.match(
				await name.innerText(),
				new RegExp(
					`B2: Saved by Local operator: “${peerValue}”. Yours: “${myValue}”`,
				),
			);
			assert.deepEqual((await tabs.saved()).content.rows, [
				["Nuts", peerOther],
				["Bolts", peerValue],
				["Washers", 8],
			]);
			if (phone) {
				for (const button of [mine, saved]) {
					const box = await button.boundingBox();
					assert(
						box && box.height >= 44 && box.x >= 0 && box.x + box.width <= width,
					);
				}
			}
			if (process.env.SHEET_CONFLICT_EVIDENCE_DIR) {
				await a.page.screenshot({
					path: `${process.env.SHEET_CONFLICT_EVIDENCE_DIR}/sheet-conflict-${width}-${filtered ? "filtered" : "all"}.png`,
				});
			}
			const recovered = tabs.waitForSave(
				a.page,
				(content) =>
					(content as { rows: unknown[][] }).rows[1]?.[1] === myValue,
			);
			await activate(mine);
			await recovered;
			await cell(b, 1, 1).getByText(String(myValue), { exact: true }).waitFor();
			await mine.waitFor({ state: "hidden" });
			assert.deepEqual((await tabs.saved()).content.rows, [
				["Nuts", peerOther],
				["Bolts", myValue],
				["Washers", 8],
			]);
			console.log(
				`${width}px ${filtered ? "with a personal filter" : "without a filter"}: both values and author shown; put mine back; other cells preserved`,
			);
		}
	} finally {
		await tabs.stop();
	}
}

for (const width of [1440, 375]) {
	const phone = width === 375 ? { width, height: 844 } : undefined;
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Item", "Quantity", "Total"],
			rows: [
				["Bookings", null, "=SUM(B2:B20)"],
				...(phone
					? [
							[null, null, null],
							["Existing", 3, null],
						]
					: []),
			],
		},
	});
	try {
		const a = await tabs.open();
		const b = await tabs.open();
		if (!phone)
			await Promise.all(
				[a, b].map(({ page }) => page.setViewportSize({ width, height: 900 })),
			);
		const at = (tab: typeof a, row: number, column: number) =>
			tab.frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
		const paste = async (tab: typeof a, text: string) => {
			const target = at(tab, 1, 0);
			if (phone) await target.tap();
			else await target.click();
			await target.evaluate((cell, value) => {
				const clipboardData = new DataTransfer();
				clipboardData.setData("text/plain", value);
				cell.dispatchEvent(
					new ClipboardEvent("paste", { bubbles: true, clipboardData }),
				);
			}, text);
		};
		const patch = "**/api/rpc/osWorkspaces/outputs/patch";
		const { promise, resolve } = Promise.withResolvers<void>();
		await a.page.route(patch, async (route) => {
			await promise;
			await route.fallback();
		});
		const pending = a.page.waitForRequest(patch);
		await paste(a, "Bolts\t7");
		await pending;
		const firstSaved = tabs.waitForSave(
			b.page,
			(content) => (content as { rows: unknown[][] }).rows[1]?.[0] === "Nuts",
		);
		await paste(b, "Nuts\t5");
		await firstSaved;
		const stale = a.page.waitForResponse(
			(response) =>
				response.url().endsWith("/osWorkspaces/outputs/patch") &&
				response.status() === 409,
		);
		resolve();
		await stale;

		const add = a.frame.getByRole("button", { name: "Add mine below" });
		await add.waitFor();
		assert.deepEqual((await tabs.saved()).content.rows[1].slice(0, 2), [
			"Nuts",
			5,
		]);
		if (phone) {
			const box = await add.boundingBox();
			assert(
				box && box.height >= 44 && box.x >= 0 && box.x + box.width <= width,
			);
		}
		const bothSaved = tabs.waitForSave(
			a.page,
			(content) => (content as { rows: unknown[][] }).rows[2]?.[0] === "Bolts",
		);
		if (phone) await add.tap();
		else await add.click();
		await bothSaved;
		const total = phone ? 15 : 12;
		for (const tab of [a, b]) {
			await at(tab, 1, 0).getByText("Nuts", { exact: true }).waitFor();
			await at(tab, 2, 0).getByText("Bolts", { exact: true }).waitFor();
			await at(tab, 0, 2)
				.getByText(String(total), { exact: true })
				.waitFor({ state: "attached" });
		}
		const saved = (await tabs.saved()).content.rows;
		assert.equal(saved[0][2], total);
		assert.deepEqual(
			saved.slice(1, 3).map((row: unknown[]) => row.slice(0, 2)),
			[
				["Nuts", 5],
				["Bolts", 7],
			],
		);
		if (phone) assert.deepEqual(saved[3].slice(0, 2), ["Existing", 3]);
		else {
			const undone = tabs.waitForSave(a.page, (content) => {
				const { rows } = content as { rows: unknown[][] };
				return rows[1]?.[0] === "Nuts" && !rows[2]?.[0] && rows[0]?.[2] === 5;
			});
			await a.frame.locator("#undo").click();
			await undone;
		}
		console.log(
			`${width}px: both windows kept Nuts=5 and Bolts=7; saved sum=${total}`,
		);
	} finally {
		await tabs.stop();
	}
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
