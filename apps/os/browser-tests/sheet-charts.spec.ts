import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookChart } from "@tedix/api-contract/schemas/os-output-workbook";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const chartOf = (content: unknown) =>
	(content as SheetContent).workbook?.sheets[0]?.charts?.[0];

async function checkCharts(phone?: { width: number; height: number }) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Month", "Budget", "Spent"],
			rows: [
				["Jan", 100, 25],
				["Feb", 200, 50],
				["Mar", 300, 75],
			],
		},
	});
	try {
		const { frame, page } = await tabs.open();
		const nameBox = frame.getByRole("textbox", { name: "Cell or range" });
		await nameBox.fill("A1:B3");
		await nameBox.press("Enter");
		const activate = (control: Locator) =>
			phone ? control.tap() : control.click();
		const addChart = frame.getByRole("button", { name: "Add chart" });
		if (await addChart.isVisible()) {
			await Promise.all([
				tabs.waitForSave(page, (content) => !!chartOf(content)),
				activate(addChart),
			]);
		} else {
			await activate(frame.getByRole("button", { name: "More actions" }));
			await Promise.all([
				tabs.waitForSave(page, (content) => !!chartOf(content)),
				activate(
					frame.getByRole("menuitem", {
						name: "Add chart",
					}),
				),
			]);
		}
		const initial = chartOf((await tabs.saved()).content)!;
		const card = frame.locator(".sheet-chart");
		const settings = card.getByRole("button", { name: "Chart settings" });
		const panel = frame.getByRole("dialog", { name: "Chart settings" });
		const apply = panel.getByRole("button", { name: "Apply" });
		const title = panel.getByRole("textbox", { name: "Title" });
		const range = panel.getByRole("textbox", { name: "Data range" });
		const expectSave = async (
			changed: Partial<OsWorkbookChart>,
			action: () => Promise<void>,
		) => {
			await Promise.all([
				tabs.waitForSave(page, (content) => {
					const chart = chartOf(content);
					return (
						!!chart &&
						Object.entries(changed).every(
							([key, value]) => chart[key as keyof OsWorkbookChart] === value,
						)
					);
				}),
				action(),
			]).catch(async (error) => {
				throw new Error(
					`Expected ${JSON.stringify(changed)} at ${phone?.width ?? 1280} px, saved ${JSON.stringify(chartOf((await tabs.saved()).content))}`,
					{ cause: error },
				);
			});
		};
		const drag = async (control: Locator, dx: number, dy: number) => {
			await control.scrollIntoViewIfNeeded();
			const box = (await control.boundingBox())!;
			const x = Math.min(
				phone ? phone.width - 12 : Infinity,
				box.x + box.width / 2,
			);
			const y = box.y + box.height / 2;
			if (phone) {
				const input = await page.context().newCDPSession(page);
				try {
					await input.send("Input.dispatchTouchEvent", {
						type: "touchStart",
						touchPoints: [{ x, y }],
					});
					await input.send("Input.dispatchTouchEvent", {
						type: "touchMove",
						touchPoints: [{ x: x + dx, y: y + dy }],
					});
					await input.send("Input.dispatchTouchEvent", {
						type: "touchEnd",
						touchPoints: [],
					});
				} finally {
					await input.detach();
				}
			} else {
				await page.mouse.move(x, y);
				await page.mouse.down();
				await page.mouse.move(x + dx, y + dy, { steps: 4 });
				await page.mouse.up();
			}
		};
		await activate(settings);
		await title.fill("Monthly spending");
		await expectSave({ title: "Monthly spending" }, () => activate(apply));
		await card.getByText("Monthly spending", { exact: true }).waitFor();

		await activate(settings);
		await range.fill("Other!B1:C3");
		await activate(apply);
		await panel.getByRole("alert").waitFor();
		await range.fill("b1:c3");
		await expectSave({ range: "B1:C3" }, () => activate(apply));
		await card.locator("svg").getByText("Spent", { exact: true }).waitFor();

		await expectSave({ x: initial.x - 8, y: initial.y + 24 }, () =>
			drag(card.locator(".chart-move"), -8, 24),
		);
		await expectSave(
			{ width: initial.width + 8, height: initial.height + 24 },
			() => drag(card.locator(".chart-resize"), 8, 24),
		);

		const undo = async () => {
			if (phone) {
				await frame.getByRole("button", { name: "More actions" }).tap();
				await frame.getByRole("menuitem", { name: "Undo", exact: true }).tap();
			} else {
				await frame.getByRole("button", { name: "Undo", exact: true }).click();
			}
		};
		for (const values of [
			{ width: initial.width, height: initial.height },
			{ x: initial.x, y: initial.y },
			{ range: initial.range },
			{ title: initial.title },
		])
			await expectSave(values, undo);

		const editByKeyboard = async (
			label: string,
			value: string,
			expected: Partial<OsWorkbookChart>,
		) => {
			await settings.press("Enter");
			const input = panel.getByLabel(label, { exact: true });
			await input.press("ControlOrMeta+A");
			await input.pressSequentially(value);
			await expectSave(expected, () => input.press("Enter"));
			assert.equal(
				await settings.evaluate((button) => button === document.activeElement),
				true,
			);
		};
		await editByKeyboard("Title", "Budget review", { title: "Budget review" });
		await editByKeyboard("Data range", "B1:C3", { range: "B1:C3" });
		await editByKeyboard("Left", String(initial.x + 16), { x: initial.x + 16 });
		await editByKeyboard("Width", String(initial.width + 32), {
			width: initial.width + 32,
		});

		for (const values of [
			{ width: initial.width },
			{ x: initial.x },
			{ range: initial.range },
			{ title: initial.title },
		])
			await expectSave(values, () => page.keyboard.press("ControlOrMeta+Z"));
		for (const values of [
			{ title: "Budget review" },
			{ range: "B1:C3" },
			{ x: initial.x + 16 },
			{ width: initial.width + 32 },
		])
			await expectSave(values, () =>
				page.keyboard.press("ControlOrMeta+Shift+Z"),
			);

		await page.close();
		const reopened = (await tabs.open()).frame;
		const chart = reopened.getByRole("region", { name: "Budget review" });
		assert.equal(
			await chart.evaluate((node: HTMLElement) => node.offsetLeft),
			initial.x + 16,
		);
		assert.equal(
			await chart.evaluate((node: HTMLElement) => node.offsetWidth),
			initial.width + 32,
		);
		await chart.locator("svg").getByText("Spent", { exact: true }).waitFor();
		await chart.getByRole("button", { name: "Chart settings" }).press("Enter");
		assert.equal(
			await reopened.getByRole("textbox", { name: "Data range" }).inputValue(),
			"B1:C3",
		);
		console.log(
			`PASS Sheet chart editing at ${phone?.width ?? 1280} px: pointer, keyboard, per-edit undo and reopen`,
		);
	} finally {
		await tabs.stop();
	}
}

await checkCharts();
await checkCharts({ width: 375, height: 844 });
