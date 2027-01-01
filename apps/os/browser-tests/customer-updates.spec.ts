import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";
import { buildCustomerUpdatesStarter } from "../scripts/build-customer-updates-starter";
import { App } from "../src/runtime-apps/customer-updates/server.js";
import manifest from "../src/runtime-apps/customer-updates/manifest.json";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type Task = { id: string; projectId: string; dueDate: string; title: string };
type Revision = { id: string; revision: number; content: object };

async function enterSampleCode(form: Locator) {
	await form
		.getByRole("textbox", { name: "Email", exact: true })
		.fill("kai@example.test");
	await form.getByRole("button", { name: "Show sample code" }).click();
	const delivered = form.getByText(/^Sample code: \d{6}$/);
	const code = (await delivered.innerText()).match(/\d{6}$/)![0];
	await form.getByRole("textbox", { name: "6-digit code" }).fill(code);
	await form.getByRole("button", { name: "Open shared link" }).click();
	await form.getByText("Sample guest: kai@example.test").waitFor();
}

const {
	gadgets: [starter],
} = await buildCustomerUpdatesStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const options = { viewport: { width, height: 850 } };
			const owner = await browser.newPage(options);
			const recipient = await browser.newPage(options);
			await routeSandboxProxy(owner);
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await owner.request.post(
					`${server.origin}/api/rpc/${method}`,
					{ data: { json } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"osWorkspaces/workspaces/create",
				{ name: "Sample release", visibility: "private" },
			);
			const projectId = crypto.randomUUID();
			const staffing = "Maya is covering for Alex during illness";
			const privateLink = "https://internal.example.test/work/launch";
			const original = "2027-01-18";
			const revised = "2027-01-21";
			const pending = "2027-02-14";
			const other = "2027-02-19";
			const createTask = (title: string, dueDate: string, project: string) =>
				rpc<Task>("workItems/create", {
					title,
					dueDate,
					projectId: project,
					description: `${staffing} · ${privateLink}`,
				});
			const milestone = await createTask(
				"Internal rollout handoff",
				original,
				projectId,
			);
			await createTask(staffing, pending, projectId);
			await createTask("Other project release", other, crypto.randomUUID());

			const { output } = await rpc<{ output: { id: string } }>(
				"osWorkspaces/outputs/create",
				{
					workspaceId: workspace.id,
					title: starter.name,
					kind: "document",
					content: { kind: "document", blocks: [] },
				},
			);
			const readOutput = () =>
				rpc<{ output: { id: string }; currentRevision: Revision }>(
					"osWorkspaces/outputs/get",
					{ outputId: output.id },
				);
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
			const { share } = await rpc<{ share: { id: string; url: string } }>(
				"osShares/shares/create",
				{
					resourceType: "output",
					resourceId: output.id,
					access: "invited",
					role: "viewer",
				},
			);
			await rpc("osShares/shares/invitees/add", {
				shareId: share.id,
				email: "kai@example.test",
			});
			await recipient.goto(share.url);
			const guest = recipient.getByRole("main");
			await enterSampleCode(guest);

			// The sample API does not run Dynamic Workers. Execute the actual gadget
			// server here against the fixture's Work reads and revision-checked file writes.
			const app = new App(
				{},
				{
					CONFIG: manifest.config,
					CALLER: {
						principal: { kind: "user", id: "sample-owner" },
						actorUserId: "sample-owner",
						role: "build",
					},
					TEDIX: {
						workRead: async (
							slot: string,
							{ view, ids }: { view: string; ids?: string[] },
						) => {
							assert.equal(slot, manifest.config.settings.projectSlot);
							assert.equal(view, "milestoneDates");
							const { data } = await rpc<{ data: Task[] }>("workItems/list", {
								projectId,
							});
							return {
								project: { id: projectId, name: "Sample release" },
								rows: data
									.filter(({ id }) => !ids || ids.includes(id))
									.map(({ id, title, dueDate }) => ({
										id,
										title,
										day: dueDate,
									})),
								nextOffset: null,
							};
						},
						outputsRead: async (slot: string) => {
							assert.equal(slot, manifest.config.settings.outputSlot);
							const { currentRevision: revision } = await readOutput();
							return { output, revision };
						},
						outputsWrite: (slot: string, input: object) => {
							assert.equal(slot, manifest.config.settings.outputSlot);
							return rpc("osWorkspaces/outputs/revise", {
								...input,
								outputId: output.id,
							});
						},
					},
				},
			);
			await owner.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				assert(["milestones", "review", "publish"].includes(method));
				const result = await Reflect.apply(Reflect.get(app, method), app, args);
				await route.fulfill({ json: { json: { result } } });
			});
			await owner.goto(
				`${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			const frame = owner
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			const select = () =>
				frame
					.getByRole("checkbox", { name: /Internal rollout handoff/ })
					.check();
			await select();
			assert.equal(await frame.getByText("Other project release").count(), 0);
			const setWeek = (week: string) =>
				frame.getByLabel("Week of", { exact: true }).fill(week);
			const setName = () =>
				frame
					.getByLabel("Customer-facing name · Internal rollout handoff")
					.fill("Rollout");
			const review = () =>
				frame.getByRole("button", { name: "Review update" }).click();
			const publish = () =>
				frame.getByRole("button", { name: "Approve and publish" }).click();
			const guestBody = guest.locator("[data-shared-output]");
			const assertPrivate = async (additions: string[] = []) => {
				const text = await guestBody.innerText();
				for (const privateText of [
					staffing,
					privateLink,
					milestone.title,
					pending,
					other,
					"Other project release",
					...additions,
				])
					assert(!text.includes(privateText), `Customer saw ${privateText}`);
				assert.equal(
					await guestBody.locator(`a[href*="internal.example.test"]`).count(),
					0,
				);
			};

			await setWeek("2027-01-11");
			await setName();
			await review();
			await frame.getByText(`Rollout — ${original}`, { exact: true }).waitFor();
			await assertPrivate([original]);
			await publish();
			await frame.getByText(/^Update published/).waitFor();
			await recipient.reload();
			await guestBody
				.getByText(`Rollout — ${original}`, { exact: true })
				.waitFor();
			await assertPrivate([revised]);

			await select();
			await setWeek("2027-01-18");
			await setName();
			await review();
			await frame.getByText(`Rollout — ${original}`, { exact: true }).waitFor();
			await rpc("workItems/updateSpecification", {
				id: milestone.id,
				dueDate: revised,
			});
			await publish();
			await frame
				.getByText(/A milestone or the customer document changed/)
				.waitFor();
			await review();
			await frame.getByText(`Rollout — ${revised}`, { exact: true }).waitFor();
			await recipient.reload();
			await guestBody
				.getByText(`Rollout — ${original}`, { exact: true })
				.waitFor();
			await assertPrivate([revised]);
			assert(
				await frame
					.locator("main")
					.evaluate(
						(node) => node.scrollWidth <= document.documentElement.clientWidth,
					),
			);
			const evidence = process.env.CUSTOMER_UPDATE_EVIDENCE_DIR;
			if (evidence)
				await owner.screenshot({ path: `${evidence}/review-${width}.png` });
			await publish();
			await frame.getByText(/^Update published/).waitFor();
			await recipient.reload();
			await guestBody
				.getByText(`Rollout — ${revised}`, { exact: true })
				.waitFor();
			await guestBody
				.getByText(`Rollout — ${original}`, { exact: true })
				.waitFor();
			await guestBody
				.getByText("Week of 2027-01-11", { exact: true })
				.waitFor();
			await guestBody
				.getByText("Week of 2027-01-18", { exact: true })
				.waitFor();
			await assertPrivate();
			assert(
				await recipient.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			if (evidence)
				await recipient.screenshot({
					path: `${evidence}/customer-${width}.png`,
				});
			console.log(
				`PASS ${width}px: approved only, stale review refused, earlier update retained, private data absent for a separate guest`,
			);
			await owner.close();
			await recipient.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
