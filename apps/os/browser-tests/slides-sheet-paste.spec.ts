import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";
import { demoRevenueSheetId as sheetId, uid } from "../dev/demo-pack";

// Real clipboard across two sandboxed editor frames. The sample workbook has
// a chart and the two source cells used by this spec.
const server = await startFixtureServer("/", { shared: false });
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const context = await browser.newContext();
	const fixtureRpc = async (method: string, input: unknown) => {
		const response = await context.request.post(
			`${server.origin}/api/rpc/${method}`,
			{
				data: { json: input },
			},
		);
		assert(response.ok(), `${method}: ${await response.text()}`);
		return (await response.json()).json;
	};
	const rpc = (method: string, input: unknown) =>
		fixtureRpc(`osWorkspaces/${method}`, input);
	const workspaceId = uid(48, 1);
	const { output } = await rpc("outputs/create", {
		workspaceId,
		kind: "presentation",
		title: "Clipboard test",
		content: {
			kind: "presentation",
			slides: [{ title: "Weekly update", bullets: [] }],
		},
	});
	const outputId: string = output.id;
	await installFixtureEditor(fixtureRpc, workspaceId, outputId, "presentation");
	await installFixtureEditor(fixtureRpc, workspaceId, sheetId, "sheet");

	const frame = (page: Page) =>
		page
			.frameLocator('iframe[title]:not([title=""])')
			.first()
			.frameLocator("iframe");
	const open = async (id: string) => {
		const page = await context.newPage();
		await page.goto(
			`${server.origin}/workspace/${workspaceId}?workpiece=output%3A${id}&pane=workpiece`,
			{
				waitUntil: "domcontentloaded",
			},
		);
		return page;
	};
	const sheet = await open(sheetId);
	const slides = await open(outputId);
	const stage = frame(slides).getByLabel("Slide canvas");
	const chooser = frame(slides).getByRole("group", {
		name: "Paste from Sheet",
	});
	const save = () =>
		slides.waitForResponse(
			(response) =>
				response.ok() && response.url().endsWith("/osWorkspaces/outputs/patch"),
		);
	const deck = async (): Promise<OsPresentationDeck> =>
		(await rpc("outputs/get", { outputId })).currentRevision.content.deck;
	const paste = async (mode: "Linked" | "Just this once") => {
		await slides.bringToFront();
		await stage.focus();
		await slides.keyboard.press("ControlOrMeta+V");
		await chooser.waitFor({ timeout: 8_000 });
		const saved = save();
		await chooser.getByRole("button", { name: mode, exact: true }).click();
		await saved;
	};

	await sheet.bringToFront();
	await frame(sheet)
		.getByRole("button", { name: "Copy chart" })
		.click({ timeout: 60_000 });
	await paste("Linked");
	await paste("Just this once");
	const range = frame(sheet).getByRole("textbox", { name: "Cell or range" });
	await sheet.bringToFront();
	await range.fill("A1:B1");
	await range.press("Enter");
	await frame(sheet).getByRole("grid", { name: "Sheet cells" }).focus();
	await sheet.keyboard.press("ControlOrMeta+C");
	await slides.bringToFront();
	await stage.focus();
	await slides.keyboard.press("ControlOrMeta+V");
	await chooser.waitFor({ timeout: 8_000 });
	assert.equal(
		await chooser
			.getByRole("button", { name: "Just this once" })
			.evaluate((node) => node === document.activeElement),
		true,
	);
	await slides.keyboard.press("Escape");
	await paste("Linked");
	await paste("Just this once");

	let elements = (await deck()).slides[0]!.elements;
	assert.deepEqual(
		elements
			.filter(({ type }) => type === "chart")
			.map(({ props }) => [
				props?.sheetSource?.kind,
				props?.chart?.series[0]?.values[0],
			]),
		[
			["chart", 371500],
			[undefined, 371500],
		],
	);
	assert.deepEqual(
		elements
			.filter(({ type }) => type === "table")
			.map(({ props }) => [props?.sheetSource?.kind, props?.rows?.[0]?.[0]]),
		[
			["table", "W29"],
			[undefined, "W29"],
		],
	);

	await rpc("outputs/setSheetRange", {
		outputId: sheetId,
		startRow: 0,
		startColumn: 0,
		cells: [["Revised", 420000]],
	});
	const refreshedAtOpen = save();
	await slides.reload({ waitUntil: "domcontentloaded" });
	await refreshedAtOpen;
	elements = (await deck()).slides[0]!.elements;
	assert.deepEqual(
		elements
			.filter(({ type }) => type === "chart")
			.map(({ props }) => props?.chart?.series[0]?.values[0]),
		[420000, 371500],
	);
	assert.deepEqual(
		elements
			.filter(({ type }) => type === "table")
			.map(({ props }) => props?.rows?.[0]?.[0]),
		["Revised", "W29"],
	);

	await rpc("outputs/setSheetRange", {
		outputId: sheetId,
		startRow: 0,
		startColumn: 0,
		cells: [["Final"]],
	});
	const manuallyRefreshed = save();
	await frame(slides).getByRole("button", { name: "Refresh links" }).click();
	await manuallyRefreshed;
	await rpc("outputs/archive", { outputId: sheetId });
	await frame(slides).getByRole("button", { name: "Refresh links" }).click();
	await frame(slides)
		.getByText(/showing last values/i)
		.waitFor();
	assert.equal(
		(await deck()).slides[0]!.elements.find(
			({ props }) => props?.sheetSource?.kind === "table",
		)?.props?.rows?.[0]?.[0],
		"Final",
	);

	await frame(slides)
		.getByRole("button", { name: "Edit", exact: true })
		.click();
	const excelSaved = save();
	await stage.evaluate((node) => {
		const clipboard = new DataTransfer();
		clipboard.setData("text/plain", "Excel value");
		clipboard.setData(
			"text/html",
			"<table><tr><td>Excel value</td></tr></table>",
		);
		node.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData: clipboard,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await excelSaved;
	assert.deepEqual((await deck()).slides[0]!.elements.at(-1)?.props?.rows, [
		["Excel value"],
	]);
	await frame(slides).getByRole("button", { name: "Edit table" }).click();
	await frame(slides)
		.getByRole("textbox", { name: "Row 1, column 1" })
		.fill("Edited");
	const edited = save();
	await frame(slides).locator("#save-table").click();
	await edited;
	assert.deepEqual((await deck()).slides[0]!.elements.at(-1)?.props?.rows, [
		["Edited"],
	]);
	console.log(
		"PASS Sheet chart and cells paste linked and once; automatic and manual refresh, missing source fallback, and Excel table",
	);
} finally {
	await browser?.close();
	await server.stop();
}
