import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { chromium } from "playwright";
import { buildTeamAbsencesStarter } from "../scripts/build-team-absences-starter";
import { App } from "../src/runtime-apps/team-absences/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildTeamAbsencesStarter();
assert(starter?.files);
const roster = ["Maya", "Alex", "Bo", "Cy", "Dev", "Eli", "Flo", "Gio"].map(
	(name, index) => ({
		id: index ? `demo-${name.toLowerCase()}` : "dev-operator",
		name,
		manager: index === 0,
	}),
);
const [manager, requester, teammate] = roster;
const manifest = {
	...starter.manifest,
	config: {
		...starter.manifest.config,
		settings: {
			...starter.manifest.config?.settings,
			roster,
			closures: [{ day: "2027-07-06", name: "Company holiday" }],
		},
	},
};
const day = "2027-07-05";
const reason =
	"Fictional private appointment with a very long note that must wrap cleanly on a narrow phone.";
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			using db = new Database(":memory:");
			const storage = {
				sql: {
					exec: (sql: string, ...params: string[]) => {
						const rows = db.query(sql).all(...params);
						return { toArray: () => rows };
					},
				},
				transactionSync: <T>(run: () => T) => db.transaction(run)(),
			};
			const app = (person: string, kind = "user", role = "use") =>
				new App(
					{ storage },
					{
						CONFIG: manifest.config,
						CALLER: {
							principal: { kind, id: person },
							actorUserId: person,
							role,
						},
					},
				);
			const managerApp = app(manager!.id);
			const requesterApp = app(requester!.id);
			const options = {
				viewport: { width, height: 900 },
				hasTouch: width === 375,
			};
			const reviewer = await browser.newPage(options);
			const member = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": requester!.id },
			});
			const observer = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": teammate!.id },
			});
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await reviewer.request.post(
					`${server.origin}/api/rpc/osWorkspaces/${method}`,
					{ data: { json } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: { id: string } }>(
				"workspaces/create",
				{ name: "Sample team", visibility: "org" },
			);
			const { gadget } = await rpc<{ gadget: { id: string } }>(
				"gadgets/create",
				{ workspaceId: workspace.id, name: starter.name },
			);
			await rpc("gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				expectedRevision: 0,
				manifest,
				files: starter.files,
			});
			const url = `${server.origin}/workspace/${workspace.id}?pane=workpiece&workpiece=gadget%3A${gadget.id}`;
			const methods = manifest.operations!.map(({ name }) => name);
			// Local OS renders an installed revision through its generic iframe.
			// Sample OS has no Dynamic Worker host, so execute the actual server
			// module with separate caller identities and one real SQLite database.
			for (const [page, person] of [
				[reviewer, manager!],
				[member, requester!],
				[observer, teammate!],
			] as const) {
				await routeSandboxProxy(page);
				await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
					const { method, args, gadgetId } = route
						.request()
						.postDataJSON().json;
					assert.equal(gadgetId, gadget.id);
					assert(methods.includes(method));
					const serverApp = app(person.id);
					const result = Reflect.apply(
						Reflect.get(serverApp, method),
						serverApp,
						args,
					);
					await route.fulfill({ json: { json: { result } } });
				});
			}
			const frame = (page: typeof member) =>
				page
					.frameLocator(`iframe[title="${starter.name}"]`)
					.frameLocator("iframe");
			const memberApp = frame(member);
			const reviewApp = frame(reviewer);
			const observerApp = frame(observer);
			const refresh = (screen: typeof memberApp) =>
				screen.getByRole("button", { name: "Reload", exact: true }).click();
			const request = async (from: string, through: string, period: string) => {
				await memberApp.getByLabel("First day").fill(from);
				await memberApp.getByLabel("Last day").fill(through);
				await memberApp.getByLabel("Time away").selectOption(period);
				await memberApp.getByLabel("Private reason").fill(reason);
				await memberApp.getByRole("button", { name: "Send request" }).click();
			};
			for (const person of roster.slice(2)) {
				assert.deepEqual(
					app(person.id).save({
						from: day,
						through: day,
						period: "am",
						reason: "Private fixture",
					}),
					{ saved: true },
				);
			}
			await member.goto(url);
			await request(day, "2027-07-07", "am");
			await memberApp.getByText("Pending", { exact: true }).waitFor();
			const first = requesterApp.read().mine[0];
			assert.deepEqual(first.dates, [day, "2027-07-07"]);

			await reviewer.goto(url);
			const queue = reviewApp.getByRole("region", { name: "Review requests" });
			const review = queue
				.getByRole("article")
				.filter({
					has: reviewApp.getByRole("heading", { name: "Alex", exact: true }),
				});
			await review
				.getByText("If all pending are approved · 1", { exact: true })
				.waitFor();
			await review.getByText(reason, { exact: true }).first().waitFor();
			for (const pending of managerApp
				.read()
				.pending.filter(({ person }) => person !== requester!.id)) {
				assert.deepEqual(
					managerApp.decide({
						id: pending.id,
						version: pending.version,
						status: "approved",
					}),
					{ saved: true },
				);
			}
			assert.deepEqual(
				managerApp.decide({
					id: first.id,
					version: first.version,
					status: "approved",
				}),
				{ error: "staffingFloor" },
			);
			assert.deepEqual(
				app(teammate!.id).decide({
					id: first.id,
					version: first.version,
					status: "declined",
				}),
				{ error: "denied" },
			);
			await refresh(reviewApp);
			await review.getByText("If approved · 1", { exact: true }).waitFor();
			assert(
				await review
					.getByRole("button", { name: "Approve", exact: true })
					.isDisabled(),
			);

			const pmCompetitors = roster.slice(2).map((person) => {
				const other = app(person.id);
				assert.deepEqual(
					other.save({
						from: "2027-07-07",
						through: "2027-07-07",
						period: "pm",
						reason: "Private fixture",
					}),
					{ saved: true },
				);
				return { other, request: other.read().mine[0] };
			});
			await memberApp
				.getByRole("button", { name: "Change", exact: true })
				.click();
			await memberApp.getByLabel("Time away").selectOption("pm");
			await memberApp.getByRole("button", { name: "Save changes" }).click();
			await memberApp
				.getByText(/2027-07-05 – 2027-07-07 · Afternoon/)
				.first()
				.waitFor();
			assert.deepEqual(
				managerApp.decide({
					id: first.id,
					version: first.version,
					status: "approved",
				}),
				{ error: "stale" },
			);
			await refresh(reviewApp);
			await review
				.getByText("2027-07-05 · Afternoon (PM)", { exact: true })
				.waitFor();
			await review
				.getByText("If approved · 7", { exact: true })
				.first()
				.waitFor();
			const afternoon = review
				.locator(".coverage > div")
				.filter({ hasText: "2027-07-07 · Afternoon" });
			await afternoon
				.getByText("If all pending are approved · 1", { exact: true })
				.waitFor();
			assert.equal(
				await review
					.getByText("2027-07-05 · Morning (AM)", { exact: true })
					.count(),
				0,
			);
			for (const { other, request } of pmCompetitors) {
				assert.deepEqual(
					other.withdraw({ id: request.id, version: request.version }),
					{ saved: true },
				);
			}
			await review
				.getByRole("button", { name: "Approve", exact: true })
				.click();
			await reviewApp
				.getByText("No requests to review.", { exact: true })
				.waitFor();
			await refresh(memberApp);
			await memberApp
				.getByRole("article")
				.getByText("Approved", { exact: true })
				.waitFor();
			await memberApp.getByText("Request history").click();
			await memberApp.getByText(/^Changed · Alex/).waitFor();
			assert.deepEqual(
				requesterApp.read().mine[0].history.map(({ action }) => action),
				["requested", "changed", "approved"],
			);

			await request("2027-07-08", "2027-07-08", "full");
			const full = memberApp
				.getByRole("article")
				.filter({ hasText: "2027-07-08 · Full day" });
			await full.getByRole("button", { name: "Withdraw", exact: true }).click();
			await full.getByRole("button", { name: "Withdraw", exact: true }).click();
			await full.getByText("Withdrawn", { exact: true }).waitFor();
			assert(!managerApp.read().pending.length);
			await request("2027-07-09", "2027-07-09", "full");
			await memberApp
				.getByText("2027-07-09 · Full day", { exact: true })
				.first()
				.waitFor();
			await refresh(reviewApp);
			await review
				.getByRole("button", { name: "Decline", exact: true })
				.click();
			await queue
				.getByText("No requests to review.", { exact: true })
				.waitFor();
			await refresh(memberApp);
			await memberApp.getByText("Declined", { exact: true }).waitFor();

			await observer.goto(url);
			const teamPlan = observerApp.getByRole("region", { name: "Team plan" });
			await teamPlan.getByText("Company holiday", { exact: true }).waitFor();
			assert.equal(
				await observerApp.getByText(reason, { exact: true }).count(),
				0,
			);
			assert.equal(
				await teamPlan.getByText("Private fixture", { exact: true }).count(),
				0,
			);
			assert.equal(
				await teamPlan.getByText("Request history", { exact: true }).count(),
				0,
			);
			const plan = app(teammate!.id).teamPlan();
			assert.deepEqual(app("sample-tedi", "tedi").teamPlan(), plan);
			assert.deepEqual(app("sample-tedi", "tedi").read(), { error: "denied" });
			assert.deepEqual(
				plan.days!.filter(({ name }) => name === "Alex"),
				[
					{ day, period: "pm", name: "Alex" },
					{ day: "2027-07-07", period: "pm", name: "Alex" },
				],
			);
			assert(
				plan.days!.every(
					(row) => Object.keys(row).sort().join(",") === "day,name,period",
				),
			);
			await observer
				.getByRole("button", { name: "Export", exact: true })
				.click();
			const downloading = observer.waitForEvent("download");
			await observer.getByRole("menuitem", { name: "Team plan CSV" }).click();
			const csv = await Bun.file((await (await downloading).path())!).text();
			assert(csv.includes('"2027-07-05","Alex","Afternoon (PM)"'));
			assert(csv.includes('"2027-07-06","Company holiday","Closed"'));
			assert(
				!csv.includes("Private fixture") &&
					!csv.includes(reason) &&
					!csv.includes("2027-07-08"),
			);

			for (const screen of [memberApp, reviewApp, observerApp]) {
				assert(
					await screen
						.locator("body")
						.evaluate(
							() => document.documentElement.scrollWidth <= window.innerWidth,
						),
				);
			}
			await Promise.all([reviewer.close(), member.close(), observer.close()]);
			console.log(
				`PASS at ${width} px: requests, history, staffing floor, withdrawal, decline and reason-free team plan.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
