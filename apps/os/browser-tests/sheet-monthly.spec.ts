import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const monthNames = Array.from({ length: 12 }, (_, index) =>
	new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(
		new Date(Date.UTC(2000, index, 1)),
	),
);
const columns = ["Team", "Amount"];
const expected = monthNames.map((name, index) => [
	name,
	"North",
	(index + 1) * 100,
]);
const sourceContent = (index: number, headings = columns) => ({
	kind: "sheet",
	columns: headings,
	rows: [headings, ["North", (index + 1) * 100]],
});

for (const width of [1280, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "sheet",
		content: { kind: "sheet", columns: ["Keep"], rows: [[42]] },
		phone: phone ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
	});
	try {
		const sources = await Promise.all([
			...monthNames.map((_, index) =>
				tabs.createOutput(
					"sheet",
					`Ledger 2026-${String(index + 1).padStart(2, "0")}`,
					sourceContent(index),
				),
			),
			tabs.createOutput(
				"sheet",
				"Other January",
				sourceContent(0, ["Team", "Hours"]),
			),
		]);
		const { frame, page } = await tabs.open();
		const before = await tabs.saved();
		await frame.getByRole("button", { name: "More actions" }).click();
		await frame
			.getByRole("menuitem", { name: "Gather monthly sheets…" })
			.click();
		const dialog = frame.getByRole("dialog", { name: "Gather monthly sheets" });
		const choose = (name: string) =>
			dialog.getByRole("checkbox", { name, exact: true });
		await choose("Ledger 2026-01").check();
		await choose("Other January").check();
		await dialog.getByLabel("Common range").fill("A1:B2");
		const preview = dialog.getByRole("button", { name: "Preview rows" });
		const save = dialog.getByRole("button", {
			name: /Save (annual table|available months)/,
		});
		await preview.click();
		await dialog.getByText(/Missing months: February/).waitFor();
		assert(
			await dialog
				.getByText(/January · Ledger 2026-01 .* 1 row · Duplicate month/)
				.isVisible(),
		);
		assert(
			await dialog
				.getByText(
					/January · Other January .* 1 row · Duplicate month · Column mismatch/,
				)
				.isVisible(),
		);
		assert(await save.isDisabled());
		assert.equal((await tabs.saved()).id, before.id);
		const box = await dialog.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width);
		assert(
			await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
		);
		if (process.env.TEDIX_MONTHLY_PROOF_DIR)
			await page.screenshot({
				path: `${process.env.TEDIX_MONTHLY_PROOF_DIR}/monthly-preview-${width}.png`,
			});

		await dialog.getByRole("button", { name: "Edit selection" }).click();
		await choose("Other January").uncheck();
		for (let index = 2; index <= 12; index++)
			await choose(`Ledger 2026-${String(index).padStart(2, "0")}`).check();
		assert.equal(await save.count(), 0);
		if (phone)
			await dialog
				.getByLabel("Save to")
				.selectOption({ label: "Browser test file" });
		await preview.click();
		await dialog.getByText("All 12 months are present.").waitFor();
		await dialog.getByText("12 data rows across 12 files.").waitFor();
		const response = page.waitForResponse((res) =>
			res
				.url()
				.endsWith(
					`/api/rpc/osWorkspaces/outputs/${phone ? "patch" : "create"}`,
				),
		);
		await save.click();
		const saved = await response;
		assert(saved.ok(), await saved.text());
		await dialog.getByText("Saved 12 data rows in “Annual table”.").waitFor();
		const { json } = await saved.json();
		const annual = (await tabs.saved(phone ? tabs.outputId : json.output.id))
			.content as SheetContent;
		const table = annual.workbook.sheets.find(
			({ name }) => name === "Annual table",
		);
		assert(table);
		assert.deepEqual(
			table.columns.map(({ label }) => label),
			["Month", ...columns],
		);
		assert.deepEqual(
			table.rows.map((row) => row.map((cell) => cell?.value)),
			expected,
		);
		if (phone)
			assert.deepEqual(
				annual.workbook.sheets[0],
				before.content.workbook.sheets[0],
			);
		else assert.equal((await tabs.saved()).id, before.id);
		for (const source of sources)
			assert.deepEqual(await tabs.saved(source.output.id), source.revision);
		console.log(
			`Monthly Sheets at ${width}px: missing months, duplicate and mismatch previewed; 12 values saved in order; source revisions unchanged.`,
		);
	} finally {
		await tabs.stop();
	}
}
