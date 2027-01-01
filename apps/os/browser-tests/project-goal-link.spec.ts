import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";
import { fid } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const goal = "Customers trust every recommendation";
const goalId = fid("d5", 1);
const proofDir = process.env.TEDIX_PROJECT_GOAL_PROOF_DIR;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const projectName =
				width === 375 ? "Finance ops" : "Reddit opportunities";
			const projectId = fid("76", width === 375 ? 2 : 1);
			const existingTaskId = fid("70", width === 375 ? 3 : 1);
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				hasTouch: width === 375,
			});
			try {
				const readExistingTask = async () => {
					const response = await page.request.post(
						`${server.origin}/api/rpc/workItems/getById`,
						{ data: { json: { id: existingTaskId } } },
					);
					assert(response.ok(), await response.text());
					return (await response.json()).json.workItem;
				};
				const existingTask = await readExistingTask();
				assert.equal(existingTask.objectiveId, null);
				const linkGoal = async (scope: Locator) => {
					await scope
						.getByRole("button", { name: "Link project to a goal" })
						.click();
					await scope.getByLabel("Choose a goal", { exact: true }).click();
					await page.getByRole("option", { name: goal }).click();
					const save = scope.getByRole("button", { name: "Save project goal" });
					await save.scrollIntoViewIfNeeded();
					if (proofDir)
						await page.screenshot({ path: `${proofDir}/link-${width}.png` });
					const update = page.waitForResponse("**/api/rpc/projects/update");
					await save.click();
					const response = await update;
					assert(response.ok(), await response.text());
					assert.equal((await response.json()).json.objectiveId, goalId);
					await scope.getByText(`Project goal: ${goal}`).waitFor();
				};

				let taskName = existingTask.title;
				if (width === 375) {
					await page.goto(`${server.origin}/work/items/${existingTaskId}`);
					await page.getByRole("button", { name: "Edit task details" }).click();
					await linkGoal(page.locator("body"));
				} else {
					await page.goto(
						`${server.origin}/work?tab=planned&project=${projectId}`,
					);
					await page
						.getByRole("button", { name: "New task", exact: true })
						.click();
					const dialog = page.getByRole("dialog", { name: "New task" });
					taskName = "Review the recommendations with a customer";
					await dialog.getByLabel("What needs doing?").fill(taskName);
					await linkGoal(dialog);
					const creation = page.waitForResponse("**/api/rpc/workItems/create");
					await dialog.getByRole("button", { name: "Create task" }).click();
					const response = await creation;
					assert(response.ok(), await response.text());
					assert.equal((await response.json()).json.objectiveId, goalId);
				}

				assert.equal((await readExistingTask()).objectiveId, goalId);

				await page.goto(`${server.origin}/work?tab=planned&plan=goals`);
				const goals = page.getByRole("listitem").filter({
					has: page.getByRole("heading", { name: goal, exact: true }),
				});
				const projectLink = goals.getByRole("link", {
					name: projectName,
					exact: true,
				});
				await projectLink.waitFor();
				if (proofDir)
					await page.screenshot({ path: `${proofDir}/goal-${width}.png` });
				await projectLink.click();
				await page.waitForURL(`**/work/projects/${projectId}`);
				await page.getByText(`Project goal: ${goal}`).waitFor();
				assert.equal(
					await page
						.getByRole("button", { name: "Change project goal" })
						.count(),
					0,
				);
				const task = page.getByRole("link", { name: taskName }).first();
				await task.waitFor();
				await task.scrollIntoViewIfNeeded();
				if (proofDir)
					await page.screenshot({ path: `${proofDir}/project-${width}.png` });
				await task.click();
				await page
					.getByRole("heading", { name: taskName, exact: true })
					.waitFor();
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				);
				console.log(
					`PASS at ${width}px: set a project goal, inherit it on work, and open work from Goals`,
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
