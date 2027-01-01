import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import WebSocket from "ws";
import { TASK_DETAILS_ROOM_KEY } from "../src/collab/protocol";
import { workItemId } from "../dev/local-fixtures/work";
import { startFixtureServer } from "./fixture-server";

const taskId = workItemId(0xd1);
const path = `/work/items/${taskId}`;
const server = await startFixtureServer(path, { shared: false });
try {
	const browser = await chromium.launch({ headless: true });
	try {
		const roomUrl = `${server.origin.replace(/^http/, "ws")}/collab/work/${taskId}/${encodeURIComponent(TASK_DETAILS_ROOM_KEY)}`;
		const outsiderStatus = await new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(roomUrl, {
				headers: { "x-tedix-sample-person": "outside-the-team" },
				handshakeTimeout: 5_000,
			});
			socket.on("error", reject);
			socket.once("unexpected-response", (_request, response) => {
				response.resume();
				resolve(response.statusCode ?? 0);
			});
			socket.once("open", () => {
				socket.close();
				reject(new Error("A person outside the task joined the room"));
			});
		});
		assert.equal(outsiderStatus, 403);

		for (const width of [1440, 375]) {
			const viewport = { width, height: 960 };
			const maya = await browser.newPage({ viewport });
			const alex = await browser.newPage({
				viewport,
				extraHTTPHeaders: { "x-tedix-sample-person": "demo-alex" },
			});
			try {
				const people = [
					{ name: "Maya Lindqvist", page: maya },
					{ name: "Alex", page: alex },
				].map((person) => {
					const { page } = person;
					const edit = page.getByRole("button", { name: "Edit task details" });
					const title = page.getByRole("textbox", {
						name: "Title",
						exact: true,
					});
					return {
						...person,
						edit,
						title,
						form: page.locator("form").filter({ has: title }),
						save: page.getByRole("button", { name: "Save task details" }),
					};
				});
				for (const winnerIndex of [0, 1]) {
					const winner = people[winnerIndex]!;
					const loser = people[1 - winnerIndex]!;
					await Promise.all(
						people.map(async ({ page, edit }) => {
							await page.goto(`${server.origin}${path}`);
							await edit.click();
						}),
					);
					await Promise.all(
						people.map(async ({ form }, index) => {
							await form
								.getByText(`Also editing: ${people[1 - index]!.name}`, {
									exact: true,
								})
								.waitFor();
							assert.ok(
								await form.evaluate(
									(element) => element.scrollWidth <= element.clientWidth,
								),
							);
						}),
					);

					const savedTitle = `Supplier report — saved by ${winner.name} at ${width}px`;
					const draft = `Supplier report — ${loser.name}'s unsaved draft`;
					await winner.title.fill(savedTitle);
					await loser.title.fill(draft);
					await winner.save.click();
					await winner.form
						.getByText("Task details saved.", { exact: true })
						.waitFor();
					await loser.save.click();
					await loser.form
						.getByText(
							`${winner.name} saved changes to this task before your save.`,
							{ exact: false },
						)
						.waitFor();
					assert.equal(await loser.title.inputValue(), draft);
					const latest = loser.form.getByRole("button", {
						name: "Load latest details",
					});
					await latest.waitFor();
					if (process.env.TASK_PRESENCE_EVIDENCE_DIR)
						await loser.form.screenshot({
							path: join(
								process.env.TASK_PRESENCE_EVIDENCE_DIR,
								`task-${width}-${winnerIndex}.png`,
							),
							animations: "disabled",
						});
					await latest.click();
					assert.equal(await loser.title.inputValue(), savedTitle);
					await winner.edit.click();
					await loser.form
						.getByText("Also editing:", { exact: false })
						.waitFor({ state: "hidden" });
				}
				console.log(
					`PASS ${width}px: Maya and Alex each saw the other, won a save, saw the winning name after a refused save, kept the losing draft, and saw presence clear on close. Outside socket refused (403).`,
				);
			} finally {
				await Promise.all([maya.close(), alex.close()]);
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
