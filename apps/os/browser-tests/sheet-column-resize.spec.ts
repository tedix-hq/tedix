import assert from "node:assert/strict";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const content = {
	kind: "sheet" as const,
	columns: ["A", "B", "C"],
	rows: [["Bolts", 12, "East"]],
};
const workbook = workbookFromProjection(content);
const columns = workbook.sheets[0]!.columns;
columns[1]!.width = columns[2]!.width = 100;

for (const width of [1440, 375]) {
	const phone = width === 375 ? { width, height: 844 } : undefined;
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: { ...content, workbook },
	});
	try {
		const { page, frame } = await tabs.open();
		await page.setViewportSize({ width, height: phone?.height ?? 800 });
		const headers = "thead th[scope=col]";
		const widths = () =>
			frame
				.locator(headers)
				.evaluateAll((elements) =>
					elements.slice(0, 3).map((el) => el.getBoundingClientRect().width),
				);
		assert.deepEqual(await widths(), [120, 100, 100]);

		const columnA = frame.locator(headers).nth(0);
		const columnB = frame.locator(headers).nth(1);
		await columnA.click();
		await columnB.click({ modifiers: ["Shift"] });
		assert.equal(await frame.locator(`${headers}.sel`).count(), 2);
		const handle = frame.getByLabel("Resize column A", { exact: true });
		const box = await handle.boundingBox();
		assert(box);
		const x = Math.round(box.x + box.width / 2);
		const y = Math.round(box.y + box.height / 2);
		const touch = phone ? await page.context().newCDPSession(page) : undefined;
		if (touch) {
			await touch.send("Input.dispatchTouchEvent", {
				type: "touchStart",
				touchPoints: [{ x, y }],
			});
			await touch.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: x + 34, y }],
			});
		} else {
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x + 34, y, { steps: 4 });
		}
		assert.deepEqual(await widths(), [154, 154, 100], "preview during drag");
		if (touch) {
			await touch.send("Input.dispatchTouchEvent", {
				type: "touchEnd",
				touchPoints: [],
			});
			await touch.detach();
		} else {
			await page.mouse.up();
		}

		await frame.getByText("Saved", { exact: true }).waitFor();
		assert.deepEqual(await widths(), [154, 154, 100], "after release");
		assert.deepEqual(
			(await tabs.saved()).content.workbook.sheets[0].columns
				.slice(0, 3)
				.map((column: { width: number }) => column.width),
			[154, 154, 100],
		);
		await page.close();
		const reopened = await tabs.open();
		assert.deepEqual(
			await reopened.frame
				.locator(headers)
				.evaluateAll((elements) =>
					elements.slice(0, 3).map((el) => el.getBoundingClientRect().width),
				),
			[154, 154, 100],
			"after reopening",
		);
		console.log(
			`PASS ${width}px (${touch ? "touch" : "mouse"}): A/B/C widths 120/100/100 → 154/154/100 during drag, saved and reopened.`,
		);
	} finally {
		await tabs.stop();
	}
}
