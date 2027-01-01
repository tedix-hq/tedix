import assert from "node:assert/strict";
import { WorkItemSchema } from "@tedix/api-contract/schemas/work-item-record";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

async function checkWorkspaceScope(page: Page, origin: string, width: number) {
	const work = page.getByRole("region", { name: "Workspace Work" });
	const workspaceDialog = page.getByRole("dialog", {
		name: "Create workspace",
	});
	const taskDialog = page.getByRole("dialog", { name: "New task" });
	const createTask = async (title: string) => {
		await work.getByRole("button", { name: "New task", exact: true }).click();
		await taskDialog.getByLabel("What needs doing?").fill(title);
		await taskDialog
			.getByRole("button", { name: "Create task", exact: true })
			.click();
		await work.getByRole("link", { name: title, exact: true }).waitFor();
	};
	const workspaces = [];
	for (const name of ["Merchandising", "Operations"]) {
		await page.goto(`${origin}/workspaces`);
		await page.getByRole("button", { name: "New workspace" }).click();
		await workspaceDialog.getByRole("radio", { name: /^Everyone in / }).check();
		await workspaceDialog
			.getByRole("textbox", { name: "Name" })
			.fill(`${name} ${width}`);
		const response = page.waitForResponse(
			"**/api/rpc/osWorkspaces/workspaces/create",
		);
		await workspaceDialog
			.getByRole("button", { name: "Create workspace" })
			.click();
		const saved = await response;
		assert(saved.ok(), await saved.text());
		const { workspace } = (await saved.json()).json;
		assert.equal(workspace.visibility, "org");
		await page.waitForURL(`**/workspace/${workspace.id}**`);
		const url = `${origin}/workspace/${workspace.id}?pane=work`;
		await page.goto(url);
		await work.getByText("No tasks here yet", { exact: true }).waitFor();
		const title = `Review ${name} handoff at ${width}px`;
		await createTask(title);
		workspaces.push({ url, title });
	}
	for (const { url, title } of workspaces) {
		await page.goto(url);
		await work.getByRole("link", { name: title, exact: true }).waitFor();
		assert.deepEqual(
			await work.locator('a[href^="/work/items/"]').allTextContents(),
			[title],
		);
		assert.equal(
			await work.getByText("This workspace", { exact: true }).count(),
			1,
		);
	}

	const [linked, unlinked] = workspaces;
	await page.goto(linked!.url);
	await work.getByRole("button", { name: "Manage projects" }).click();
	const manager = page.getByRole("dialog", { name: "Manage projects" });
	const attach = page.waitForResponse(
		"**/api/rpc/osWorkspaces/work/attachProject",
	);
	await manager
		.getByRole("button", { name: /^Link / })
		.first()
		.click();
	const saved = await attach;
	assert(saved.ok(), await saved.text());
	const { link } = (await saved.json()).json;
	await page.goto(`${linked!.url}&workProject=${link.projectId}`);
	const projectTitle = `Review linked project handoff at ${width}px`;
	await createTask(projectTitle);
	assert.equal(
		await work.getByRole("link", { name: linked!.title, exact: true }).count(),
		0,
	);
	await page.goto(linked!.url);
	await work.getByRole("link", { name: projectTitle, exact: true }).waitFor();
	await work.getByRole("link", { name: linked!.title, exact: true }).waitFor();
	await page.goto(unlinked!.url);
	await work
		.getByRole("link", { name: unlinked!.title, exact: true })
		.waitFor();
	assert.deepEqual(
		await work.locator('a[href^="/work/items/"]').allTextContents(),
		[unlinked!.title],
	);
	console.log(
		`PASS at ${width}px: each workspace shows only its own direct task, and linked project work stays in scope`,
	);
	return workspaces;
}

const server = await startFixtureServer("/", { shared: false });
try {
	const health = await fetch(`${server.origin}/health`);
	assert.equal((await health.json()).runtime, "fixtures");
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const title = `Review the sample brief at ${width}px`;
			const details = "Read the brief and write down any open questions.";
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
				locale: "en-US",
				timezoneId: "UTC",
			});
			try {
				await page.route(/^https?:\/\//, (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				const [firstWorkspace, secondWorkspace] = await checkWorkspaceScope(
					page,
					server.origin,
					width,
				);
				await page.clock.setFixedTime(new Date("2027-01-01T12:00:00Z"));
				const board = `${server.origin}/work?tab=planned&status=proposed`;
				await page.goto(board);
				await page
					.getByRole("button", { name: "New task", exact: true })
					.click();
				const dialog = page.getByRole("dialog", { name: "New task" });
				await dialog.getByLabel("What needs doing?").fill(title);
				await dialog.getByLabel("Details (optional)").fill(details);
				await dialog.getByLabel("Choose a person or agent").click();
				await page.getByRole("option", { name: "Alex", exact: true }).click();
				await dialog.getByLabel("Project", { exact: true }).click();
				await page.getByRole("listbox").getByRole("option").first().click();
				await dialog
					.getByRole("button", { name: "Due date", exact: true })
					.click();
				await page
					.getByRole("gridcell")
					.getByRole("button", { name: /January 15/ })
					.click();
				const [response] = await Promise.all([
					page.waitForResponse("**/api/rpc/workItems/create"),
					dialog
						.getByRole("button", { name: "Create task", exact: true })
						.click(),
				]);
				const result = await response.json();
				assert(response.ok(), JSON.stringify(result));
				const task = WorkItemSchema.parse(result.json);
				assert.equal(task.disposition, "proposed");
				assert.equal(task.acceptedAt, null);
				assert.equal(task.startAt, null);
				assert.equal(task.dueDate, "2027-01-15");
				assert.equal(task.executorType, "human");
				assert(task.accountableOwnerId);
				assert(task.projectId);
				const createRequest = response.request().postDataJSON();
				const retry = await page.request.post(response.url(), {
					data: createRequest,
				});
				assert(retry.ok(), await retry.text());
				assert.equal((await retry.json()).json.id, task.id);
				const repeat = await page.request.post(response.url(), {
					data: {
						json: {
							...createRequest.json,
							idempotencyKey: crypto.randomUUID(),
							repeats: { afterDoneDays: 1, timeZone: "UTC" },
						},
					},
				});
				assert.equal(repeat.status(), 403, await repeat.text());
				await page.waitForURL(`**/work/items/${task.id}`);
				const heading = page.getByRole("heading", { name: title, exact: true });
				await heading.waitFor();

				const reopen = async () => {
					await page.goto(board);
					await page.getByRole("link").filter({ hasText: title }).click();
					await heading.waitFor();
				};
				await reopen();
				await page.getByText(details, { exact: true }).waitFor();
				await page.locator('time[datetime="2027-01-15"]').waitFor();

				await page.getByRole("button", { name: "Edit task details" }).click();
				await page
					.getByRole("button", { name: "Due date", exact: true })
					.click();
				await page
					.getByRole("gridcell")
					.getByRole("button", { name: /January 16/ })
					.click();
				const [editResponse] = await Promise.all([
					page.waitForResponse("**/api/rpc/workItems/updateSpecification"),
					page.getByRole("button", { name: "Save task details" }).click(),
				]);
				const editResult = await editResponse.json();
				assert(editResponse.ok(), JSON.stringify(editResult));
				const edited = WorkItemSchema.parse(editResult.json);
				assert.equal(edited.dueDate, "2027-01-16");
				assert.equal(edited.disposition, "proposed");
				assert.equal(edited.acceptedAt, null);
				assert.equal(edited.startAt, null);
				await page.getByText("Task details saved.", { exact: true }).waitFor();
				await reopen();
				await page.locator('time[datetime="2027-01-16"]').waitFor();
				console.log(
					`PASS at ${width}px: created, edited, and reopened a dated sample proposal`,
				);

				const workspaceField = page.getByLabel("Workspace", { exact: true });
				const fileIn = async (name: string, previous: string) => {
					await page.getByRole("button", { name: "Edit task details" }).click();
					await workspaceField.getByText(previous, { exact: true }).waitFor();
					await workspaceField.click();
					await page
						.getByLabel("Search workspaces", { exact: true })
						.fill(name);
					await page.getByRole("option", { name, exact: true }).click();
					const [saved] = await Promise.all([
						page.waitForResponse("**/api/rpc/workItems/updateSpecification"),
						page.getByRole("button", { name: "Save task details" }).click(),
					]);
					assert(saved.ok(), await saved.text());
					await page
						.getByText("Task details saved.", { exact: true })
						.waitFor();
				};
				const openTask = () =>
					page.goto(`${server.origin}/work/items/${task.id}`);
				const workspaceWork = page.getByRole("region", {
					name: "Workspace Work",
				});
				const taskLink = workspaceWork.getByRole("link", {
					name: title,
					exact: true,
				});
				const firstName = `Operations ${width}`;
				const secondName = `Merchandising ${width}`;
				await fileIn(firstName, "No workspace");
				await page.goto(secondWorkspace!.url);
				await taskLink.waitFor();
				await openTask();
				await fileIn(secondName, firstName);
				await page.goto(firstWorkspace!.url);
				await taskLink.waitFor();
				await page.goto(secondWorkspace!.url);
				await workspaceWork
					.getByRole("link", { name: secondWorkspace!.title, exact: true })
					.waitFor();
				assert.equal(await taskLink.count(), 0);
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				);
				console.log(
					`PASS at ${width}px: filed an existing task, moved it again, and checked both workspace Work tabs`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
