import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

/** A JPEG as a camera writes it: pixels plus an Exif block naming a place. */
async function cameraPhoto(page: Page) {
	const bytes = await page.evaluate(async () => {
		const canvas = document.createElement("canvas");
		canvas.width = 640;
		canvas.height = 480;
		const context = canvas.getContext("2d")!;
		context.fillStyle = "#334155";
		context.fillRect(0, 0, 640, 480);
		context.fillStyle = "#facc15";
		context.fillRect(260, 80, 120, 90);
		const blob = await new Promise<Blob>((resolve) =>
			canvas.toBlob((made) => resolve(made!), "image/jpeg"),
		);
		return Array.from(new Uint8Array(await blob.arrayBuffer()));
	});
	const exif = Buffer.from("Exif\0\0GPS 52.5200N 13.4050E");
	const app1 = Buffer.concat([
		Buffer.from([0xff, 0xe1, 0, exif.length + 2]),
		exif,
	]);
	const jpeg = Buffer.from(bytes);
	return {
		name: "IMG_0001.jpg",
		mimeType: "image/jpeg",
		buffer: Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]),
	};
}

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 800 },
				reducedMotion: "reduce",
				hasTouch: width < 640,
			});
			const creates: string[] = [];
			const uploads: Buffer[] = [];
			let dropReply = true;
			await context.route("**/api/rpc/workItems/create", async (route) => {
				creates.push(route.request().postDataJSON().json.idempotencyKey);
				const response = await route.fetch();
				// The task is saved, but the phone never hears of it.
				if (dropReply) {
					dropReply = false;
					await route.abort("failed");
				} else await route.fulfill({ response });
			});
			context.on("request", (request) => {
				if (request.method() === "PUT") uploads.push(request.postDataBuffer()!);
			});
			const proof = process.env.TEDIX_PHOTO_CAPTURE_PROOF_DIR;
			const screenshot = async (page: Page, label: string) => {
				if (proof)
					await page.screenshot({ path: `${proof}/${label}-${width}.png` });
			};

			const page = await context.newPage();
			await page.goto(`${server.origin}/work`);
			const button = page.getByRole("button", {
				name: "Photo task",
				exact: true,
			});
			await button.waitFor();
			await screenshot(page, "button");
			const photo = await cameraPhoto(page);
			const chooser = page.waitForEvent("filechooser");
			await button.click();
			await (await chooser).setFiles(photo);
			const dialog = page.getByRole("dialog");
			await dialog
				.getByRole("textbox", { name: "What is this?" })
				.fill("Broken street lamp at the north gate. Please fix it.");
			assert.equal(
				await dialog.getByRole("textbox", { name: "Title" }).inputValue(),
				"Broken street lamp at the north gate",
			);
			await screenshot(page, "review");

			await context.setOffline(true);
			await dialog.getByRole("button", { name: "Create task" }).click();
			const waiting = page.getByRole("button", {
				name: "Photo tasks not sent: 1",
			});
			await waiting.waitFor();
			assert.equal(creates.length, 0);
			await waiting.click();
			await page.getByText("Waiting to send").waitFor();
			await screenshot(page, "offline");
			await page.keyboard.press("Escape");

			await context.setOffline(false);
			// The first answer is lost; the next try has to find the same task.
			await page.waitForTimeout(1_000);
			await page.evaluate(() => window.dispatchEvent(new Event("online")));
			await page.getByText("Task created", { exact: true }).waitFor();
			await waiting.waitFor({ state: "detached" });
			assert.equal(creates.length, 2);
			assert.equal(creates[0], creates[1]);
			assert.equal(uploads.length, 1);
			assert.ok(!uploads[0]!.includes("Exif"), "location data was sent");
			await screenshot(page, "created");
			await page.getByRole("button", { name: "Open task" }).click();
			await page
				.getByRole("heading", {
					name: "Broken street lamp at the north gate",
				})
				.waitFor();
			await page.getByRole("img", { name: /photo-/ }).waitFor();
			assert.ok(
				await page.evaluate(
					() =>
						document.documentElement.scrollWidth <=
						document.documentElement.clientWidth,
				),
			);
			await screenshot(page, "task");
			await context.close();
		}
		console.log("Photo capture passed at 1280 and 375 px.");
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
