import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const pictures: Record<string, string> = {
	red: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZAAAAEsCAIAAABi1XKVAAAD70lEQVR4nO3UQQkAMAzAwAqrfyZrFvYbgYMTkFfm7AIkzPcCgEeGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkHEBDyASV1/hCfMAAAAASUVORK5CYII=",
	blue: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZAAAAEsCAIAAABi1XKVAAAD70lEQVR4nO3UQQkAMAzAwAqrfyZrFvYbgYMTkFdm9wAkzPcCgEeGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkGFYQIZhARmGBWQYFpBhWECGYQEZhgVkGBaQYVhAhmEBGYYFZBgWkHEBPxESVwSBGL4AAAAASUVORK5CYII=",
};
const server = await startFixtureServer(
	"/browser-tests/chat-image-viewer.html",
);
const browser = await chromium.launch({ headless: true });
try {
	for (const [width, hasTouch] of [
		[375, true],
		[1280, false],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			hasTouch,
			reducedMotion: "reduce",
		});
		try {
			await page.route("**/api/rpc/osWorkspaces/resources/get?**", (route) => {
				route.fulfill({
					json: {
						json: {
							resource: {
								resourceType: "file",
								metadata: { mimeType: "image/png" },
							},
						},
					},
				});
			});
			await page.route("**/api/rpc/osWorkspaces/resources/get", (route) => {
				route.fulfill({
					json: {
						json: {
							resource: {
								resourceType: "file",
								metadata: { mimeType: "image/png" },
							},
						},
					},
				});
			});
			await page.route(
				/\/api\/rpc\/osWorkspaces\/resources\/getFile/,
				(route) => {
					const request = route.request();
					const input =
						request.method() === "GET"
							? JSON.parse(
									new URL(request.url()).searchParams.get("data") ?? "{}",
								).json
							: request.postDataJSON().json;
					const picture = pictures[input.resourceId];
					route.fulfill({
						json: {
							json: {
								filename: picture ? `${input.resourceId}.png` : "notes.txt",
								size: 1420,
								mimeType: picture ? "image/png" : "text/plain",
								url: picture ?? "data:text/plain,Notes",
							},
						},
					});
				},
			);
			await page.goto(`${server.origin}/browser-tests/chat-image-viewer.html`);
			const label = `${width}`;

			const dialog = page.getByRole("dialog");
			const zoomable = page.getByTestId("zoomable-image");
			await page.getByRole("button", { name: "Open Red picture" }).click();
			await dialog.getByRole("heading", { name: "Red picture" }).waitFor();
			await zoomable.waitFor();
			const sizeBefore = await zoomable.locator("img").boundingBox();
			assert(sizeBefore && sizeBefore.width > 200, `${label}: opens large`);

			// Click zooms in, a drag pans, Escape zooms out before closing.
			await zoomable.click({ position: { x: 20, y: 20 } });
			await page.waitForSelector("[data-zoomed]");
			const transform = () =>
				zoomable.locator("img").evaluate((img) => img.style.transform);
			const zoomedTransform = await transform();
			assert.match(zoomedTransform, /scale\(2\.5\)/, `${label}: zoomed in`);
			const box = (await zoomable.boundingBox())!;
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(
				box.x + box.width / 2 + 60,
				box.y + box.height / 2 + 30,
				{
					steps: 4,
				},
			);
			await page.mouse.up();
			assert.notEqual(await transform(), zoomedTransform, `${label}: panned`);
			assert.equal(await zoomable.getAttribute("data-zoomed"), "true");
			assert.equal(
				await zoomable.evaluate((node) => getComputedStyle(node).touchAction),
				"pinch-zoom",
			);
			await page.keyboard.press("Escape");
			await page.waitForFunction(
				() => !document.querySelector("[data-zoomed]"),
			);
			assert.equal(await dialog.isVisible(), true, `${label}: still open`);
			assert.match(await transform(), /scale\(1\)/);

			// Arrows and buttons move between the message's pictures.
			await page.keyboard.press("ArrowRight");
			await dialog.getByRole("heading", { name: "Blue picture" }).waitFor();
			await dialog.getByText("2 of 2").waitFor();
			await dialog.getByRole("button", { name: "Previous file" }).click();
			await dialog.getByRole("heading", { name: "Red picture" }).waitFor();
			await dialog.getByRole("button", { name: "Next file" }).click();
			await dialog.getByRole("heading", { name: "Blue picture" }).waitFor();
			await page.keyboard.press("ArrowLeft");
			await dialog.getByRole("heading", { name: "Red picture" }).waitFor();

			// A second Escape closes the viewer.
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });

			// Exercise the real composer and hold the send acknowledgement.
			const { promise: sendStarted, resolve: recordSend } =
				Promise.withResolvers<string>();
			await page.routeWebSocket(
				"**/workspace/fictional-workspace/chat",
				(socket) => {
					socket.onMessage((raw) => {
						const frame = JSON.parse(String(raw));
						if (frame.type === "subscribe") {
							socket.send(
								JSON.stringify({
									type: "hello",
									waiting: [],
									cursor: 0,
									serverTime: new Date().toISOString(),
									conversations: [],
								}),
							);
							socket.send(
								JSON.stringify({ type: "caught_up", conversationId: "c1" }),
							);
						}
						if (frame.type === "send_turn")
							recordSend(frame.attachments?.[0]?.outputId);
					});
				},
			);
			const resourceId = "00000000-0000-4000-8000-000000000001";
			const image = Buffer.from(pictures.red.split(",")[1]!, "base64");
			const uploadPart = `${server.origin}/api/test-upload-part`;
			await page.route("**/resources/requestFileUpload", (route) =>
				route.fulfill({
					json: {
						json: {
							resourceId,
							partSize: image.length,
							parts: [{ partNumber: 1, url: uploadPart }],
						},
					},
				}),
			);
			await page.route(uploadPart, (route) =>
				route.fulfill({ json: { etag: "part" } }),
			);
			await page.route("**/resources/confirmChatFileUpload", (route) =>
				route.fulfill({
					json: {
						json: {
							resourceId,
							filename: "sending.png",
							size: image.length,
							mimeType: "image/png",
						},
					},
				}),
			);
			await page.goto(`${server.origin}/browser-tests/workspace-chat.html`);
			await page
				.getByRole("textbox", { name: "Message the workspace" })
				.fill("Sending a picture");
			await page.getByRole("button", { name: "Add files" }).click();
			const [picker] = await Promise.all([
				page.waitForEvent("filechooser"),
				page.getByRole("button", { name: "Upload files" }).click(),
			]);
			await picker.setFiles({
				name: "sending.png",
				mimeType: "image/png",
				buffer: image,
			});
			await page.getByRole("button", { name: "Open sending.png" }).waitFor();
			await page.getByRole("button", { name: "Send", exact: true }).click();
			const bubble = page.locator('[data-pending="true"] .chat-user-bubble');
			await bubble.getByText("Sending a picture").waitFor();
			const pendingImage = bubble.getByRole("img", { name: "sending.png" });
			await pendingImage.waitFor();
			assert(
				await pendingImage.evaluate(
					(node) => (node as HTMLImageElement).naturalWidth > 0,
				),
			);
			assert.equal(await sendStarted, resourceId);
		} finally {
			await page.close();
		}
	}
} finally {
	await browser.close();
	await server.stop();
}
