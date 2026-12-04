import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: on an upright phone (375x812), someone presents a deck from the
// Slides editor; the show covers the whole screen with no page header, tabs or
// bottom bar, Next advances, and both system Back and the editor's Exit return
// to the editor on the same page.
const slide = (id: string, text: string) => ({
	id,
	name: id,
	layout: "blank",
	background: "#ffffff",
	elements: [
		{
			id: `${id}-title`,
			type: "title",
			x: 80,
			y: 80,
			width: 900,
			height: 90,
			text,
			style: { fontSize: 46, fontFamily: "Georgia", color: "#123456" },
		},
	],
});
const shots = process.env.SLIDES_PRESENT_SHOTS;
const phone = { width: 375, height: 812 };
const tabs = await startEditorTabs({
	kind: "presentation",
	ready: ".slides-stage .slides-element",
	phone,
	content: {
		kind: "presentation",
		slides: [],
		deck: {
			width: 1200,
			height: 675,
			activeSlideId: "one",
			slides: [slide("one", "First slide"), slide("two", "Second slide")],
		},
	},
});
try {
	const { page, frame } = await tabs.open();
	const label = `${phone.width}x${phone.height}`;
	const url = page.url();
	const shell = page.locator("[data-app-runtime-frame]").first();
	const presenter = frame.locator("#presenter");
	// Every point of the screen belongs to the app's frame, nothing else.
	const coversScreen = () =>
		page.evaluate(({ width, height }) => {
			const root = document.querySelector("[data-app-runtime-frame]")!;
			const box = root.getBoundingClientRect();
			const points = [
				[2, 2],
				[width / 2, 2],
				[width - 2, height / 2],
				[width / 2, height - 2],
				[2, height - 2],
			];
			return {
				box: [box.x, box.y, box.width, box.height].map(Math.round),
				covered: points.every(([x, y]) =>
					root.contains(document.elementFromPoint(x!, y!)),
				),
			};
		}, phone);
	assert.equal((await coversScreen()).covered, false, `${label}: editor`);
	const mode = frame.locator("#mode");
	await mode.tap();
	const saveStatus = frame.getByRole("status", { name: "Save status" });
	await saveStatus.waitFor();
	assert.equal(await saveStatus.textContent(), "Saved");
	assert(
		await saveStatus.evaluate((element) => {
			const { left, right } = element.getBoundingClientRect();
			return left >= 0 && right <= window.innerWidth;
		}),
		`${label}: save status fits inside the editor`,
	);
	await mode.tap();
	if (shots) await page.screenshot({ path: `${shots}/${label}-editor.png` });

	await frame.locator("#present").tap();
	await presenter.waitFor();
	await page.waitForFunction(() =>
		document.querySelector("[data-app-runtime-frame][data-presenting]"),
	);
	await page.waitForFunction(({ width, height }) => {
		const iframe = document.querySelector(
			"[data-app-runtime-frame][data-presenting] iframe",
		);
		const box = iframe?.getBoundingClientRect();
		return (
			box &&
			Math.round(box.width) === width &&
			Math.round(box.height) === height
		);
	}, phone);
	const shown = await coversScreen();
	assert.deepEqual(
		shown,
		{ box: [0, 0, phone.width, phone.height], covered: true },
		`${label}: the show covers the screen`,
	);
	const slideStage = frame.locator(".slides-present-stage");
	await slideStage.waitFor({ state: "visible" });
	const stage = await slideStage.boundingBox();
	assert.equal(Math.round(stage!.width), phone.width, `${label}: slide width`);
	// Layout can settle after the controls' idle timeout. A real tap outside
	// the centered slide wakes them without advancing the presentation.
	await presenter.tap({ position: { x: 4, y: 4 } });
	await frame.locator("#next").tap();
	assert.equal(await frame.locator("#position").textContent(), "2 / 2");
	if (shots) await page.screenshot({ path: `${shots}/${label}-present.png` });

	// System Back ends the show and stays in the editor.
	await page.goBack();
	await presenter.waitFor({ state: "hidden" });
	await page.waitForFunction(
		() => !document.querySelector("[data-app-runtime-frame][data-presenting]"),
	);
	assert.equal(page.url(), url, `${label}: Back stays on the editor`);
	// The full-screen frame lets go of the screen as the show closes.
	for (const deadline = Date.now() + 5_000; ;) {
		if (!(await coversScreen()).covered) break;
		assert.ok(Date.now() < deadline, `${label}: the editor is back in place`);
		await page.waitForTimeout(100);
	}
	await frame.locator(".slides-stage .slides-element").first().waitFor();
	if (shots) await page.screenshot({ path: `${shots}/${label}-back.png` });

	// Exit in the editor does the same and leaves no extra Back step.
	await frame.locator("#present").tap();
	await page.waitForFunction(() =>
		document.querySelector("[data-app-runtime-frame][data-presenting]"),
	);
	await frame.locator("#exit").tap();
	await page.waitForFunction(
		() => !document.querySelector("[data-app-runtime-frame][data-presenting]"),
	);
	assert.equal(await presenter.isHidden(), true);
	await page.waitForFunction(() => !history.state?.tedixPresent);
	assert.equal(page.url(), url);
	assert.equal(await shell.getAttribute("data-presenting"), null);
	console.log(
		`Slides present on a ${label} phone: full screen, Back and Exit return`,
	);
} finally {
	await tabs.stop();
}
