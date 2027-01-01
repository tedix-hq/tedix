import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildEventPrepStarter } from "../scripts/build-event-prep-starter";
import { App } from "../src/runtime-apps/event-prep/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type Task = {
	id: string;
	title: string;
	version: number;
	dueDate: string | null;
};
const {
	gadgets: [starter],
} = await buildEventPrepStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				locale: "en-US",
			});
			await routeSandboxProxy(page);
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await page.request.post(
					`${server.origin}/api/rpc/${method}`,
					{ data: { json } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"osWorkspaces/workspaces/create",
				{
					name: "Sample event",
					visibility: "private",
				},
			);
			const projectId = crypto.randomUUID();
			const makeTask = (title: string, dueDate?: string) =>
				rpc<Task>("workItems/create", {
					projectId,
					workspaceId: workspace.id,
					title,
					dueDate,
				});
			const [venue, supplies, contract] = await Promise.all([
				makeTask("Confirm the venue"),
				makeTask("Pick up supplies"),
				makeTask("Sign the contract", "2027-02-05"),
			]);
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				"osWorkspaces/gadgets/create",
				{
					workspaceId: workspace.id,
					name: starter.name,
				},
			);
			await rpc("osWorkspaces/gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: starter.manifest,
				files: starter.files,
			});

			// The local fixture has no Dynamic Workers. Run the actual app server
			// against local Work reads and writes, through the generic app iframe.
			const storage = new Map<string, unknown>();
			const app = new App(
				{
					storage: {
						kv: {
							get: storage.get.bind(storage),
							put: storage.set.bind(storage),
						},
					},
				},
				{
					CONFIG: starter.manifest.config,
					CALLER: {
						principal: { kind: "user", id: "sample-organizer" },
						actorUserId: "sample-organizer",
						role: "build",
					},
					TEDIX: {
						workRead: async (
							slot: string,
							{ view, ids }: { view: string; ids?: string[] },
						) => {
							assert.equal(slot, "project");
							assert.equal(view, "prepTasks");
							const { data } = await rpc<{ data: Task[] }>("workItems/list", {
								projectId,
							});
							return {
								project: { id: projectId },
								rows: data
									.filter(({ id }) => !ids || ids.includes(id))
									.map(({ id, title, dueDate, version }) => ({
										id,
										title,
										dueDate,
										version,
									})),
								nextOffset: null,
							};
						},
						workSetDueDate: (
							slot: string,
							{
								projectId: reviewedProject,
								...input
							}: { projectId: string; id: string },
						) => {
							assert.equal(slot, "project");
							assert.equal(reviewedProject, projectId);
							return rpc("workItems/updateSpecification", input);
						},
					},
				},
			);
			await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				assert(["read", "previewDates", "applyDates"].includes(method));
				const result = await Reflect.apply(Reflect.get(app, method), app, args);
				await route.fulfill({ json: { json: { result } } });
			});
			await page.goto(
				`${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			const frame = page
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			const readDueDates = async () => {
				const { data } = await rpc<{ data: Task[] }>("workItems/list", {
					projectId,
				});
				const due = new Map(data.map(({ id, dueDate }) => [id, dueDate]));
				return [due.get(venue.id), due.get(supplies.id), due.get(contract.id)];
			};
			const chooseDay = (day: string) =>
				frame.getByLabel("Event date", { exact: true }).fill(day);
			const review = () =>
				frame.getByRole("button", { name: "Review dates" }).click();
			const apply = async () => {
				await frame.getByRole("button", { name: "Apply dates" }).click();
				await frame.getByRole("status").getByText("Dates saved.").waitFor();
			};
			await chooseDay("2027-02-14");
			await frame.getByLabel("Days before · Confirm the venue").fill("7");
			await frame.getByLabel("Days before · Pick up supplies").fill("2");
			await review();
			await frame.getByText("No due date → Feb 7, 2027").waitFor();
			await frame.getByText("No due date → Feb 12, 2027").waitFor();
			assert.deepEqual(await readDueDates(), [null, null, "2027-02-05"]);
			await apply();
			assert.deepEqual(await readDueDates(), [
				"2027-02-07",
				"2027-02-12",
				"2027-02-05",
			]);

			await page.reload();
			assert.equal(
				await frame.getByLabel("Days before · Confirm the venue").inputValue(),
				"7",
			);
			assert.equal(
				await frame.getByLabel("Days before · Pick up supplies").inputValue(),
				"2",
			);
			await chooseDay("2027-02-03");
			await review();
			await frame.getByText("Feb 7, 2027 → Jan 27, 2027").waitFor();
			await frame.getByText("Feb 12, 2027 → Feb 1, 2027").waitFor();
			assert.deepEqual(await readDueDates(), [
				"2027-02-07",
				"2027-02-12",
				"2027-02-05",
			]);
			assert(
				await frame
					.locator("body")
					.evaluate((body) => body.scrollWidth <= body.clientWidth),
			);
			const proofDir = process.env.EVENT_PREP_PROOF_DIR;
			if (proofDir)
				await frame
					.getByRole("main")
					.screenshot({ path: `${proofDir}/event-prep-${width}.png` });
			await apply();
			assert.deepEqual(await readDueDates(), [
				"2027-01-27",
				"2027-02-01",
				"2027-02-05",
			]);

			// A hand edit on a linked task between review and apply needs a new review.
			await chooseDay("2027-03-02");
			await review();
			await frame.getByText("Jan 27, 2027 → Feb 23, 2027").waitFor();
			await rpc("workItems/updateSpecification", {
				id: venue.id,
				dueDate: "2027-02-20",
			});
			await frame.getByRole("button", { name: "Apply dates" }).click();
			await frame
				.getByRole("alert")
				.getByText(/schedule or a task changed/)
				.waitFor();
			assert.deepEqual(await readDueDates(), [
				"2027-02-20",
				"2027-02-01",
				"2027-02-05",
			]);
			await chooseDay("2027-03-02");
			await review();
			await frame
				.getByText("Keeping its current date · Feb 20, 2027")
				.waitFor();
			await apply();
			assert.deepEqual(await readDueDates(), [
				"2027-02-20",
				"2027-02-28",
				"2027-02-05",
			]);
			console.log(`Event prep passed at ${width}px`);
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
