import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildProgrammeNoticesStarter } from "../scripts/build-programme-notices-starter";
import { App } from "../src/runtime-apps/programme-notices/server.js";
import manifest from "../src/runtime-apps/programme-notices/manifest.json";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildProgrammeNoticesStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const organizer = await browser.newPage({
				viewport: { width, height: 900 },
			});
			const guest = await browser.newPage({ viewport: { width, height: 900 } });
			await routeSandboxProxy(organizer);
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await organizer.request.post(
					`${server.origin}/api/rpc/${method}`,
					{ data: { json } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}

			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"osWorkspaces/workspaces/create",
				{ name: "Fictional event", visibility: "private" },
			);
			const previous = "Starts at 09:00 in Studio A";
			const updated = "Starts at 10:30 in Studio B";
			const content = (text: string) => ({
				kind: "document",
				blocks: [{ type: "paragraph", text }],
			});
			const { output } = await rpc<{ output: { id: string } }>(
				"osWorkspaces/outputs/create",
				{
					workspaceId: workspace.id,
					title: "Fictional programme",
					kind: "document",
					content: content(previous),
				},
			);
			const { share } = await rpc<{ share: { id: string; url: string } }>(
				"osShares/shares/create",
				{
					resourceType: "output",
					resourceId: output.id,
					access: "anyone_with_link",
					role: "viewer",
					revisionMode: "living",
				},
			);
			const privateMarkers = [
				"Fictional dietary note",
				"Fictional access note",
				"Private venue contract",
			];
			const registration = [
				["Ada Guest", "ada@example.test", "guest", privateMarkers[0]],
				["Jo Helper", "jo@example.test", "helper", privateMarkers[1]],
				["Lee Guest", "lee@example.test", "guest", ""],
			];
			await rpc("osWorkspaces/outputs/create", {
				workspaceId: workspace.id,
				title: "Private contacts",
				kind: "sheet",
				content: {
					kind: "sheet",
					columns: ["Name", "Email", "Role", "Notes"],
					rows: registration,
				},
			});
			await rpc("osWorkspaces/outputs/create", {
				workspaceId: workspace.id,
				title: privateMarkers[2],
				kind: "document",
				content: content("Private"),
			});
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

			const delivered: { email: string; text: string }[] = [];
			const storage = new Map();
			const app = new App(
				{
					storage: {
						kv: {
							get: storage.get.bind(storage),
							put: storage.set.bind(storage),
							delete: storage.delete.bind(storage),
						},
					},
				},
				{
					CONFIG: manifest.config,
					CALLER: {
						principal: { kind: "user", id: "organizer" },
						actorUserId: "organizer",
						role: "owner",
					},
					TEDIX: {
						// The fixture server does not run Dynamic Workers or email. The app's
						// server is real and the delivery stand-in records attempted recipients.
						outputsNotice: async (
							slot: string,
							request: { action: string; emails?: string[] },
						) => {
							assert.equal(slot, "programme");
							const { currentRevision } = await rpc<{
								currentRevision: {
									id: string;
									revision: number;
									content: ReturnType<typeof content>;
								};
							}>("osWorkspaces/outputs/get", { outputId: output.id });
							if (currentRevision.revision < 2) return { status: "unchanged" };
							const text = `See the latest programme: ${share.url}`;
							if (request.action === "send")
								return {
									status: "results",
									results: request.emails!.map((email) => {
										delivered.push({ email, text });
										return {
											email,
											status:
												email === "ada@example.test" ? "sent" : "unconfirmed",
										};
									}),
								};
							return {
								status: "review",
								url: share.url,
								subject: "The programme has changed",
								text,
								review: {
									shareId: share.id,
									programmeRevision: currentRevision.id,
									contactsRevision: "sample",
								},
								before: previous,
								after: currentRevision.content.blocks[0]?.text,
								contacts: registration.map(([name, email, role]) => ({
									name,
									email,
									role,
								})),
							};
						},
					},
				},
			);
			await organizer.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				assert(method === "review" || method === "send");
				const result = await Reflect.apply(Reflect.get(app, method), app, args);
				await route.fulfill({ json: { json: { result } } });
			});
			await organizer.goto(
				`${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			const frame = organizer
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			await frame.getByText(manifest.config.settings.copy.unchanged).waitFor();
			await guest.goto(share.url);
			const publicPage = guest.locator("[data-shared-output]");
			await publicPage.getByText(previous, { exact: true }).waitFor();

			await rpc("osWorkspaces/outputs/revise", {
				outputId: output.id,
				expectedRevision: 1,
				content: content(updated),
			});
			await frame
				.getByRole("button", { name: "Review latest version" })
				.click();
			await frame.getByText(previous, { exact: true }).waitFor();
			await frame.getByText(updated, { exact: true }).waitFor();
			await frame
				.getByText(`See the latest programme: ${share.url}`, { exact: true })
				.waitFor();
			const send = frame.getByRole("button", {
				name: "Send to selected people",
			});
			assert(await send.isDisabled());
			const ada = frame.getByRole("checkbox", { name: /Ada Guest/ });
			const jo = frame.getByRole("checkbox", { name: /Jo Helper/ });
			await ada.check();
			await jo.check();
			assert.deepEqual(delivered, []);
			assert(
				await frame
					.locator("main")
					.evaluate(
						(node) => node.scrollWidth <= document.documentElement.clientWidth,
					),
			);
			await send.click();
			await frame.getByRole("checkbox", { name: /Ada Guest.*Sent/ }).waitFor();
			await frame
				.getByRole("checkbox", { name: /Jo Helper.*Send unconfirmed/ })
				.waitFor();
			assert.deepEqual(
				delivered.map(({ email }) => email),
				["ada@example.test", "jo@example.test"],
			);
			assert(
				delivered.every(
					({ text }) => text === `See the latest programme: ${share.url}`,
				),
			);

			await organizer.reload();
			await frame.getByRole("checkbox", { name: /Ada Guest.*Sent/ }).waitFor();
			assert(
				await frame
					.getByRole("checkbox", { name: /Ada Guest.*Sent/ })
					.isDisabled(),
			);
			assert(
				await frame.getByRole("checkbox", { name: /Lee Guest/ }).isEnabled(),
			);
			await guest.reload();
			await publicPage.getByText(updated, { exact: true }).waitFor();
			for (const marker of [
				...privateMarkers,
				"Private contacts",
				...registration.flatMap(([name, email]) => [name!, email!]),
			])
				assert(!(await guest.locator("body").innerText()).includes(marker));
			assert.equal(delivered.length, 2);
			await organizer.close();
			await guest.close();
			console.log(
				`Programme notices at ${width}px: reviewed, explicitly selected, simulated mixed send results, and checked the anonymous page.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
