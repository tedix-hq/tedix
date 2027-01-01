import assert from "node:assert/strict";
import { join } from "node:path";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { diffOutputContent } from "@tedix/api-contract/utils/output-patch";
import type { Locator } from "playwright";
import { deleteRows } from "../src/lib/workbook-rows-columns";
import { deleteSheet } from "../src/lib/workbook-sheets";
import { startEditorTabs } from "./doc-editor-tabs";

for (const width of [1280, 375]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: width === 375 ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["A", "B", "C"],
			rows: [10, 20, 30, 40, 50].map((value) => [value]),
			workbook: {
				activeSheetId: "budget",
				sheets: [
					{
						id: "budget",
						name: "Budget",
						columns: [
							{ id: "a", label: "A", width: 120 },
							{ id: "b", label: "B", width: 120 },
							{ id: "c", label: "C", width: 120 },
						],
						rows: [10, 20, 30, 40, 50].map((value) => [
							{ input: String(value), value },
						]),
						frozenRows: 0,
						frozenColumns: 0,
					},
					{
						id: "totals",
						name: "Totals",
						columns: [{ id: "a", label: "A", width: 120 }],
						rows: [
							[{ input: "=Budget!A3", value: 30 }],
							[{ input: "=SUM(Budget!A1:A5)", value: 150 }],
						],
						frozenRows: 0,
						frozenColumns: 0,
					},
				],
			},
		},
	});
	try {
		const duplicates: string[] = [];
		const { page } = await tabs.open((page) => {
			page.on("console", (message) => {
				if (
					message.text().includes("Encountered two children with the same key")
				)
					duplicates.push(message.text());
			});
		});
		const activate = (target: Locator) =>
			width === 375 ? target.tap() : target.click();
		const historyButton = page.getByRole("button", {
			name: "Version history",
			exact: true,
		});
		const history = page.getByRole("dialog", { name: "Version history" });
		const viewVersion = async (version: number) => {
			const view = history.getByRole("button", {
				name: `View version ${version}`,
				exact: true,
			});
			if (!(await view.isVisible())) {
				const group = history.getByRole("button", { name: / · \d+ versions/ });
				for (const trigger of await group.all())
					if ((await trigger.getAttribute("aria-expanded")) === "false")
						await activate(trigger);
			}
			await activate(view);
		};
		const saveEdit = async (
			change: (workbook: SheetContent["workbook"]) => SheetContent["workbook"],
		) => {
			const { content } = await tabs.saved();
			const before: SheetContent = content;
			const patch = diffOutputContent(before, {
				...before,
				workbook: change(structuredClone(before.workbook)),
			});
			assert(patch);
			await tabs.writeAsAgent(patch);
		};
		const sharing = { resourceType: "output", resourceId: tabs.outputId };
		const { share } = await tabs.rpc("osShares/shares/create", sharing);
		await activate(historyButton);
		await history
			.getByText(/every autosave is kept for at least 24 hours/i)
			.waitFor();
		await history.getByRole("button", { name: "View version 1" }).waitFor();
		await activate(history.getByRole("button", { name: "Close", exact: true }));
		await history.waitFor({ state: "hidden" });

		await saveEdit((workbook) => deleteRows(workbook, "budget", 1, 3));
		await saveEdit((workbook) => {
			workbook.sheets[0]!.rows[1]![0] = { input: "60", value: 60 };
			workbook.sheets[1]!.rows.push([
				{ input: "Later note", value: "Later note" },
			]);
			return workbook;
		});

		const recover = async (revision: number, label: string) => {
			await viewVersion(revision);
			const preview = page.getByRole("dialog", {
				name: `Version ${revision}`,
				exact: true,
			});
			const target = preview.getByRole("button", { name: label, exact: true });
			await target.waitFor();
			const box = await target.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			await activate(target);
			const confirm = page.getByRole("alertdialog", {
				name: `${label} from version ${revision}?`,
			});
			const evidenceDir = process.env.TEDIX_SHEET_VERSION_EVIDENCE_DIR;
			if (evidenceDir)
				await page.screenshot({
					path: join(evidenceDir, `sheet-${revision}-${width}.png`),
				});
			await activate(
				confirm.getByRole("button", { name: "Restore", exact: true }),
			);
			await confirm.waitFor({ state: "hidden" });
			await history.waitFor();
		};

		// This is the same page that opened history before the deletion.
		await activate(historyButton);
		await history
			.getByRole("button", { name: "View version 3", exact: true })
			.waitFor();
		await recover(1, "Restore rows 2–4 in “Budget”");
		const restored = await tabs.saved();
		assert.equal(restored.revision, 4);
		assert.deepEqual(
			restored.content.workbook.sheets[0].rows.map(
				(row: { input: string }[]) => row[0]?.input,
			),
			["10", "20", "30", "40", "60"],
		);
		assert.deepEqual(
			restored.content.workbook.sheets[1].rows.map(
				(row: { value: unknown }[]) => row[0]?.value,
			),
			[30, 160, "Later note"],
		);

		await activate(history.getByRole("button", { name: "Close", exact: true }));
		await history.waitFor({ state: "hidden" });
		await saveEdit((workbook) => deleteSheet(workbook, "budget"));
		await saveEdit((workbook) => {
			workbook.sheets[0]!.rows[2]![0] = {
				input: "Keep this",
				value: "Keep this",
			};
			return workbook;
		});
		await activate(historyButton);
		await history
			.getByRole("button", { name: "View version 6", exact: true })
			.waitFor();
		await recover(4, "Restore tab “Budget”");
		const final = await tabs.saved();
		assert.equal(final.revision, 7);
		assert.deepEqual(
			final.content.workbook.sheets[0].rows,
			restored.content.workbook.sheets[0].rows,
		);
		assert.equal(final.content.workbook.sheets[0].id, "budget");
		assert.deepEqual(
			final.content.workbook.sheets[1].rows.map(
				(row: { value: unknown }[]) => row[0]?.value,
			),
			[30, 160, "Keep this"],
		);
		assert.deepEqual((await tabs.rpc("osShares/shares/list", sharing)).items, [
			share,
		]);
		const guest = await page.context().newPage();
		await guest.goto(share.url);
		const shared = guest.locator("[data-shared-output]");
		await shared.getByText("160", { exact: true }).waitFor();
		await activate(shared.getByRole("tab", { name: "Budget", exact: true }));
		await shared.getByText("60", { exact: true }).waitFor();
		assert.deepEqual(duplicates, []);
		console.log(
			`PASS ${width}px: same-page history, row and tab recovery, current formulas and existing share link`,
		);
	} finally {
		await tabs.stop();
	}
}
