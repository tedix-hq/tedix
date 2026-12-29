import assert from "node:assert/strict";
import { chromium, type Page, type Route } from "playwright";
import { TEAM_MEMBERS } from "../dev/local-fixtures/apps";
import { localCases } from "../dev/local-fixtures/policies";
import { PROJECTS, WORK_ITEMS } from "../dev/local-fixtures/work";
import { workMapFixture } from "../dev/work-map-fixture";
import { startFixtureServer } from "./fixture-server";

const id = (n: number) =>
	`12345678-1000-4000-8000-${String(n).padStart(12, "0")}`;
const launch = id(101);
const maintenance = id(102);
const sampleCase = localCases()[0]!;
const groups = [
	{ ...sampleCase, id: launch, title: "Launch delivery" },
	{ ...sampleCase, id: maintenance, title: "Maintenance" },
];
const now = new Date().toISOString();
const rows = [
	["Launch — booking moved", "accepted", launch],
	["Launch — inventory blocked", "accepted", launch],
	["Launch — checkout moved", "completed", launch],
	["Launch — billing moved", "completed", launch],
	["Launch — cancellation", "cancelled", launch],
	["Launch — proposed receipt", "proposed", launch],
	["Private moved work", "accepted", launch],
	["Private completed moved work", "completed", launch],
	["Maintenance moved", "accepted", maintenance],
	["Maintenance — clean logs", "completed", maintenance],
	["Maintenance — proposed", "proposed", maintenance],
	["Ungrouped moved", "accepted", null],
	["Ungrouped — finished", "completed", null],
	["Launch — mobile blocked", "accepted", launch],
	["Launch — accessibility", "completed", launch],
].map(([title, disposition, group], i) => ({
	...WORK_ITEMS[0]!,
	id: id(i + 1),
	title: title!,
	disposition: disposition!,
	group,
	dueDate: i === 0 || i === 5 ? "2020-01-01" : null,
	projectId: PROJECTS[i % 2]!.id,
	projectName: PROJECTS[i % 2]!.name,
	private: i === 6 || i === 7,
	latestAttempt:
		i === 2
			? {
					attemptId: id(90),
					runtimeState: "succeeded",
					outcome: "succeeded",
					finishedAt: now,
					workItemVersion: 1,
					delivery: { landedAt: now, verifiedAt: now, remaining: null },
				}
			: null,
}));

type Filters = {
	epicId?: string;
	withoutWorkGroup?: boolean;
	titleContains?: string;
	disposition?: string;
	excludeDisposition?: string;
	accountableOwnerId?: string;
	openOnly?: boolean;
	overdueBefore?: { day: string };
	limit?: number;
	offset?: number;
};
function filtered(input: Filters) {
	return rows.filter(
		(row) =>
			!row.private &&
			(!input.epicId || row.group === input.epicId) &&
			(!input.withoutWorkGroup || row.group === null) &&
			(!input.disposition || row.disposition === input.disposition) &&
			row.disposition !== input.excludeDisposition &&
			(!(input.openOnly || input.overdueBefore) ||
				row.disposition === "proposed" ||
				row.disposition === "accepted") &&
			(!input.overdueBefore ||
				(row.dueDate && row.dueDate < input.overdueBefore.day)) &&
			(!input.accountableOwnerId ||
				row.accountableOwnerId === input.accountableOwnerId) &&
			(!input.titleContains ||
				row.title.toLowerCase().includes(input.titleContains.toLowerCase())),
	);
}
function input(route: Route): Filters {
	return route.request().postDataJSON()?.json ?? {};
}
const rpc = (route: Route, json: unknown) => route.fulfill({ json: { json } });

async function useFixture(page: Page) {
	await page.route("**/api/rpc/workItems/listCases", (route) =>
		rpc(route, { data: groups, nextCursor: null }),
	);
	await page.route("**/api/rpc/workItems/list", (route) => {
		const filters = input(route);
		const result = filtered(filters);
		const limit = filters.limit ?? 100;
		const offset = filters.offset ?? 0;
		return rpc(route, {
			data: result
				.slice(offset, offset + limit)
				.map(({ group: _group, private: _private, ...row }) => row),
			pagination: {
				total: result.length,
				limit,
				offset,
				hasMore: offset + limit < result.length,
			},
		});
	});
	await page.route("**/api/rpc/workMap/read", (route) => {
		const map = workMapFixture();
		const items = filtered(input(route))
			.filter(
				(row) =>
					row.disposition === "accepted" || row.disposition === "proposed",
			)
			.map((row) => ({
				id: row.id,
				title: row.title,
				disposition: row.disposition,
				priority: row.priority,
				projectId: row.projectId,
				objectiveId: null,
				parentId: null,
				executor: "codex",
				attemptState: "running",
				lastEventAt: now,
				signals: row.title.endsWith("blocked")
					? [
							{
								kind: "held",
								reason: row.title.includes("inventory")
									? "Waiting for inventory access."
									: "Waiting for a test phone.",
								since: now,
								actor: { type: "unassigned" },
							},
						]
					: [],
			}));
		return rpc(route, { ...map, epics: [], notMoving: [], items });
	});
}

const startPath = "/work?tab=planned";
const server = await startFixtureServer(startPath);
try {
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext({
			viewport: { width: 1440, height: 1000 },
			permissions: ["clipboard-read", "clipboard-write"],
		});
		const page = await context.newPage();
		page.on("pageerror", (error) => console.error("Browser error:", error));
		page.on("requestfailed", (request) => {
			if (request.failure()?.errorText !== "net::ERR_ABORTED")
				console.error(
					"Browser request failed:",
					request.url(),
					request.failure()?.errorText,
				);
		});
		await useFixture(page);
		const readPreferences = "**/api/rpc/userSettings/getPreferences*";
		await page.route(readPreferences, (route) =>
			route.fulfill({
				status: 503,
				json: {
					json: {
						defined: false,
						code: "SERVICE_UNAVAILABLE",
						message: "Preferences are temporarily unavailable.",
					},
				},
			}),
		);
		const tab = (name: RegExp) =>
			page
				.getByRole("tablist", { name: "Show Work" })
				.getByRole("tab", { name });
		const rendered = (text: string) =>
			page.getByText(text, { exact: true }).filter({ visible: true });
		const visible = (text: string) => rendered(text).waitFor();
		const absent = (text: string) =>
			rendered(text).waitFor({ state: "hidden" });
		const selectGroup = () =>
			page.getByRole("combobox", { name: "Work group" });
		const open = async (url: string) => {
			await page.goto(url, { waitUntil: "commit" });
			// Match the fixture server's cold-boot budget before timing UI actions.
			await page.locator(".os-shell").waitFor({ timeout: 240_000 });
		};
		try {
			await open(`${server.origin}${startPath}`);
			await selectGroup().click();
		} catch (error) {
			console.error(
				"Work page at",
				page.url(),
				await page
					.locator("body")
					.innerText()
					.catch(() => ""),
			);
			throw error;
		}
		await page.getByRole("option", { name: "Launch delivery" }).click();
		await visible("3 tasks");
		await absent("Launch — billing moved");
		await visible("Launch — booking moved");
		await absent("Private moved work");
		await absent("Maintenance moved");
		console.log("Planned group and count verified");
		await tab(/^Accepted 3$/).click();
		await visible("Waiting for inventory access.");
		await visible("Launch — booking moved");
		await absent("Launch — checkout moved");
		await tab(/^Needs you/).click();
		await rendered("Launch — proposed receipt").first().waitFor();
		await absent("Maintenance — proposed");
		console.log("In progress and Needs you verified");
		await tab(/^Done/).click();
		await visible("3 tasks");
		await visible("Launch — accessibility");
		await absent("Private completed moved work");
		await page.getByRole("searchbox", { name: "Title contains" }).fill("moved");
		await visible("2 tasks");
		await absent("Launch — accessibility");
		await page
			.getByText(/^Checked /)
			.filter({ visible: true })
			.waitFor();
		const delivered = page
			.getByRole("row")
			.filter({ hasText: "Launch — checkout moved" });
		assert.equal(
			await delivered
				.getByRole("link", { name: "View evidence" })
				.getAttribute("href"),
			`/work/items/${id(3)}?tab=evidence`,
		);
		await page.getByRole("button", { name: "Views", exact: true }).click();
		await page.getByRole("button", { name: "Copy view link" }).click();
		await visible("View link copied");
		const sharedUrl = await page.evaluate(() => navigator.clipboard.readText());
		const query = new URL(sharedUrl).searchParams;
		assert.equal(query.get("tab"), "done");
		assert.equal(query.get("group"), launch);
		assert.equal(query.get("q"), "moved");
		console.log("Done evidence and copied URL verified");

		await page.getByRole("button", { name: "Views", exact: true }).click();
		const viewName = `Launch receipts ${crypto.randomUUID().slice(-6)}`;
		const savedView = page.getByRole("button", { name: viewName, exact: true });
		await page.getByLabel("View name").fill(viewName);
		const saveView = page.getByRole("button", { name: "Save current view" });
		const loadError = "Saved views could not be loaded.";
		await visible(loadError);
		assert.ok(await saveView.isDisabled());
		await page.unroute(readPreferences);
		await page.getByRole("button", { name: "Try again", exact: true }).click();
		await absent(loadError);
		assert.ok(await saveView.isEnabled());

		const saveError = "View preferences could not be written.";
		await page.route(
			"**/api/rpc/userSettings/updatePreferences",
			(route) =>
				route.fulfill({
					status: 503,
					json: {
						json: {
							defined: false,
							code: "SERVICE_UNAVAILABLE",
							message: saveError,
						},
					},
				}),
			{ times: 1 },
		);
		await saveView.click();
		await visible(saveError);
		await saveView.click();
		await savedView.waitFor();
		await absent(saveError);
		await open(`${server.origin}${startPath}`);
		await page.getByRole("button", { name: "Views", exact: true }).click();
		await savedView.click();
		await visible("2 tasks");
		await tab(/^Accepted 1$/).click();
		await visible("Launch — booking moved");
		await absent("Launch — mobile blocked");
		await open(sharedUrl);
		await visible("2 tasks");
		await absent("Private completed moved work");
		if (process.env.WORK_VIEW_PROOF_PATH)
			await page.screenshot({ path: process.env.WORK_VIEW_PROOF_PATH });
		await page.getByRole("button", { name: "Views", exact: true }).click();
		await page
			.getByRole("button", {
				name: `Remove saved view ${viewName}`,
				exact: true,
			})
			.click();
		await savedView.waitFor({ state: "hidden" });
		console.log(
			"PASS desktop Chromium: 15 items across two projects, 3 accepted grouped items in Planned, 3 in progress, 1 proposal, 3 done reduced to 2 by title, private rows omitted, blocker and evidence shown, saved view restored/removed, copied link reopened",
		);

		const owner = TEAM_MEMBERS[0]!;
		const proposalTitle = "Prepare the proposed receipt handover";
		const titleFilter = "proposed receipt";
		const proposal = {
			...rows[5]!,
			id: id(91),
			title: proposalTitle,
			group: null,
			accountableOwnerType: "user" as const,
			accountableOwnerId: owner.userId,
		};
		await page.route("**/api/rpc/members/listMembers", (route) =>
			rpc(route, {
				data: TEAM_MEMBERS,
				pagination: {
					total: TEAM_MEMBERS.length,
					limit: 100,
					offset: 0,
					hasMore: false,
				},
			}),
		);
		await page.route("**/api/rpc/workItems/create", (route) => {
			assert.equal(route.request().postDataJSON()?.json.title, proposalTitle);
			rows.push(proposal);
			return rpc(route, proposal);
		});
		await page.route("**/api/rpc/workItems/getById", (route) =>
			route.request().postDataJSON()?.json.id === proposal.id
				? rpc(route, {
						workItem: proposal,
						project: PROJECTS.find(
							(project) => project.id === proposal.projectId,
						),
						epics: [],
						comments: [],
						commentCount: 0,
						commentsNextCursor: null,
						evidence: [],
						evidenceNextCursor: null,
					})
				: route.fallback(),
		);
		await open(`${server.origin}${startPath}`);
		await page.getByRole("button", { name: "New task", exact: true }).click();
		await page.getByLabel("What needs doing?").fill(proposalTitle);
		await page
			.getByRole("button", { name: "Create task", exact: true })
			.click();
		await page.waitForURL(`**/work/items/${proposal.id}`);
		await visible(proposalTitle);
		await open(`${server.origin}${startPath}`);
		const title = page.getByRole("searchbox", { name: "Title contains" });
		const setOwner = async () => {
			await page.getByRole("button", { name: /^Filters/ }).click();
			await page.getByRole("combobox", { name: "Owner", exact: true }).click();
			await page
				.getByRole("option", { name: owner.name!, exact: true })
				.click();
			await page.keyboard.press("Escape");
		};
		for (const ownerFirst of [false, true]) {
			if (ownerFirst) await setOwner();
			await title.fill(titleFilter);
			await page.waitForURL((url) => url.searchParams.get("q") === titleFilter);
			await visible("No tasks match");
			await visible(
				ownerFirst
					? "1 matching proposed task is hidden."
					: "2 matching proposed tasks are hidden.",
			);
			await absent(proposalTitle);
			if (!ownerFirst) await setOwner();
			await page.getByRole("button", { name: "Show proposed tasks" }).click();
			await visible(proposalTitle);
			await absent("Launch — proposed receipt");
			const filters = new URL(page.url()).searchParams;
			assert.equal(filters.get("owner"), owner.userId);
			assert.equal(filters.get("q"), titleFilter);
			assert.equal(filters.get("status"), "proposed");
			if (!ownerFirst) await open(`${server.origin}${startPath}`);
		}
		const proposalViewName = `Launch proposals ${crypto.randomUUID().slice(-6)}`;
		const proposalView = page.getByRole("button", {
			name: proposalViewName,
			exact: true,
		});
		const viewsButton = page.getByRole("button", {
			name: "Views",
			exact: true,
		});
		await viewsButton.click();
		await page.getByLabel("View name").fill(proposalViewName);
		await saveView.click();
		await proposalView.waitFor();
		await open(`${server.origin}${startPath}`);
		await viewsButton.click();
		await proposalView.click();
		await visible(proposalTitle);
		assert.equal(new URL(page.url()).searchParams.get("owner"), owner.userId);
		assert.equal(await title.inputValue(), titleFilter);
		await page.getByRole("button", { name: "Hide proposed tasks" }).click();
		await visible("No tasks match");
		await absent(proposalTitle);
		await viewsButton.click();
		await page
			.getByRole("button", { name: `Remove saved view ${proposalViewName}` })
			.click();
		await proposalView.waitFor({ state: "hidden" });
		console.log(
			"PASS desktop Chromium: New task stays separate in Planned, owner and title work in either order, and saved proposal filters restore",
		);

		const overdue = `${server.origin}${startPath}&due=overdue`;
		await open(overdue);
		await visible("Launch — proposed receipt");
		await visible("Launch — booking moved");
		await absent("Maintenance — proposed");
		await open(`${overdue}&status=proposed`);
		await visible("Launch — proposed receipt");
		await page.getByRole("button", { name: "Hide proposed tasks" }).click();
		await visible("Launch — booking moved");
		await absent("Launch — proposed receipt");
		assert.equal(new URL(page.url()).searchParams.get("due"), "overdue");
		console.log(
			"PASS desktop Chromium: the overdue filter still starts with open tasks and stays active when hiding proposals",
		);

		const [project, otherProject] = PROJECTS;
		const projectGroups = [project, otherProject].flatMap((scope, index) =>
			Array.from({ length: index === 0 ? 101 : 100 }, (_, position) => ({
				...sampleCase,
				id: id(1000 + index * 200 + position),
				projectId: scope.id,
				title: `Project ${index + 1} group ${position + 1}`,
				stage: "executing",
			})),
		);
		await page.route("**/api/rpc/workItems/listCases", (route) => {
			const filters = route.request().postDataJSON()?.json ?? {};
			const matches = projectGroups.filter(
				(group) =>
					(!filters.projectId || group.projectId === filters.projectId) &&
					(!filters.stages || filters.stages.includes(group.stage)),
			);
			const start = filters.cursor
				? matches.findIndex((group) => group.id === filters.cursor.id) + 1
				: 0;
			const end = start + filters.limit;
			return rpc(route, {
				data: matches.slice(start, end),
				total: matches.length,
				nextCursor:
					end < matches.length ? { at: now, id: matches[end - 1]!.id } : null,
			});
		});
		const openProject = (projectId: string) =>
			open(`${server.origin}/work/projects/${projectId}`);
		const fullList = page.getByRole("link", {
			name: "View all work groups in this project",
		});
		await openProject(otherProject.id);
		await visible("Project 2 group 100");
		assert.equal(await fullList.count(), 0);
		await openProject(project.id);
		await visible("Project 1 group 100");
		await absent("Project 1 group 101");
		await page.getByText("Showing 100 of 101 open work groups.").waitFor();
		await fullList.click();
		await visible("Project 1 group 50");
		assert.equal(new URL(page.url()).searchParams.get("project"), project.id);
		const next = page.getByRole("button", { name: "Next page" });
		await next.click();
		await visible("Project 1 group 100");
		await next.click();
		await visible("Project 1 group 101");
		await absent("Project 2 group 1");
		assert.ok(await next.isDisabled());
		console.log(
			"PASS desktop Chromium: exact-100 and truncated project work groups, scoped link, and 101st group accessible",
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
