import assert from "node:assert/strict";
import { join } from "node:path";
import type { Route } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const patch = "**/api/rpc/osWorkspaces/outputs/patch";

for (const width of [1280, 375]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		ready: "#formula:enabled",
		phone: width === 375 ? { width, height: 844 } : undefined,
		content: { kind: "sheet", columns: ["Amount", "Total"], rows: [[1, 2]] },
	});
	try {
		const { page, frame } = await tabs.open();
		const pendingSave = Promise.withResolvers<void>();
		const rejectSave = Promise.withResolvers<void>();
		const rejectedSave = Promise.withResolvers<void>();
		const closed = page.waitForEvent("close");
		const context = page.context();
		// A context route also intercepts requests issued as the tab tears down.
		const holdSave = async (route: Route) => {
			pendingSave.resolve();
			await rejectSave.promise;
			await route.abort().catch(() => undefined);
			rejectedSave.resolve();
		};
		await context.route(patch, holdSave);

		const range = frame.getByRole("textbox", { name: "Cell or range" });
		const formula = frame.getByRole("textbox", { name: "Formula bar" });
		for (const [cell, input] of [
			["A1", "125"],
			["B1", "=A1*2"],
		] as const) {
			await range.fill(cell);
			await range.press("Enter");
			await formula.fill(input);
			await formula.press("Enter");
		}
		await pendingSave.promise;
		await frame.getByText("Saving…", { exact: true }).waitFor();
		await page.waitForFunction(
			(outputId) =>
				Object.keys(localStorage).some(
					(key) =>
						key.startsWith("tedix.file-draft.saved.") &&
						key.endsWith(`:${outputId}`) &&
						localStorage.getItem(key)?.includes("=A1*2"),
				),
			tabs.outputId,
		);

		const warning = page.waitForEvent("dialog");
		await page.close({ runBeforeUnload: true });
		const dialog = await warning;
		assert.equal(dialog.type(), "beforeunload");
		rejectSave.resolve();
		await rejectedSave.promise;
		await dialog.accept();
		await closed;
		assert.equal((await tabs.saved()).content.rows[0][1], 2);
		await context.unroute(patch, holdSave);

		const reopened = await tabs.open();
		await reopened.frame.getByText("Restored your unsaved changes").waitFor();
		await reopened.frame
			.getByRole("gridcell", { name: "B1: 250", exact: true })
			.waitFor();
		const proof = process.env.SHEET_RECOVERY_PROOF_DIR;
		if (proof)
			await reopened.page.screenshot({
				path: join(proof, `sheet-recovered-${width}.png`),
			});
		await reopened.frame.getByText("Saved", { exact: true }).waitFor();
		const { rows, workbook } = (await tabs.saved()).content;
		assert.deepEqual(rows[0], [125, 250]);
		assert.equal(workbook.sheets[0].rows[0][1].input, "=A1*2");
		console.log(
			`PASS ${width}px: warned before close, recovered both edits on reopen, and saved the formula.`,
		);
	} finally {
		await tabs.stop();
	}
}
