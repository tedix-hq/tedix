import assert from "node:assert/strict";
import type { WebPushPreferences } from "@tedix/api-contract/schemas/web-push";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [375, 1280]) {
			const page = await browser.newPage({ viewport: { width, height: 820 } });
			let prompts = 0;
			await page.exposeFunction("recordPrompt", () => ++prompts);
			await page.addInitScript(() => {
				Notification.requestPermission = async () => {
					await Reflect.get(window, "recordPrompt")();
					return "default";
				};
			});
			let preferences: WebPushPreferences = {
				mutedProjectIds: [],
				mutedWorkspaceIds: [],
			};
			await page.route("**/api/rpc/webPush/getStatus", (route) =>
				route.fulfill({
					json: { json: { enabled: true, publicKey: "fixture", preferences } },
				}),
			);
			await page.route("**/api/rpc/webPush/setPreferences", (route) => {
				preferences = {
					...preferences,
					...route.request().postDataJSON().json,
				};
				return route.fulfill({ json: { json: preferences } });
			});
			let failMore = true;
			for (const [name, path] of [
				["projects", "projects/list"],
				["workspaces", "osWorkspaces/workspaces/list"],
			] as const) {
				const rows = Array.from({ length: 101 }, (_, index) => ({
					id: crypto.randomUUID(),
					name: `${name} ${index + 1}`,
				}));
				await page.route(`**/api/rpc/${path}`, (route) => {
					const { offset = 0, limit = 100 } = route
						.request()
						.postDataJSON().json;
					if (name === "projects" && offset === 100 && failMore)
						return route.abort("failed");
					const items = rows.slice(offset, offset + limit);
					const hasMore = offset + limit < rows.length;
					return route.fulfill({
						json: {
							json:
								name === "projects"
									? { data: items, pagination: { offset, limit, hasMore } }
									: { items, truncated: hasMore },
						},
					});
				});
			}
			let getsComments = true;
			await page.route(
				"**/api/rpc/workspaceUnread/setResourceNews",
				async (route) => {
					const response = await route.fetch();
					getsComments = (await response.json()).json.getsUpdates;
					await route.fulfill({ response });
				},
			);
			const notice = {
				occurredAt: new Date().toISOString(),
				actorId: "teammate",
				actorName: "Teammate",
				byAgent: false,
				workItemId: crypto.randomUUID(),
			};
			await page.route("**/api/rpc/workspaceUnread/list", (route) => {
				const taskNews: WorkspaceUnreadItem[] = [
					{
						...notice,
						id: "assigned",
						kind: "task_assigned",
						title: "Direct task request",
					},
					{
						...notice,
						id: "finished",
						kind: "task_completed",
						title: "Unrelated task update",
					},
				];
				if (getsComments)
					taskNews.push({
						...notice,
						id: "routine",
						kind: "task_comment",
						title: "A followed task",
					});
				return route.fulfill({
					json: {
						json: {
							total: taskNews.length + 1,
							groups: [],
							taskNews,
							workMentions: [
								{
									...notice,
									id: "mentioned",
									kind: "work_mention",
									title: "Direct mention",
								},
							],
						},
					},
				});
			});
			const reason = page
				.getByText("You follow this task.")
				.filter({ visible: true });
			const openSettings = async () => {
				await page.getByRole("link", { name: "Notification settings" }).click();
				await page.getByRole("region", { name: "Inbox updates" }).waitFor();
			};
			await page.goto(`${server.origin}/inbox`);
			await reason.waitFor();
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			await openSettings();
			const comments = page.getByRole("switch", {
				name: "Comments on followed tasks",
			});
			await comments
				.and(page.getByRole("switch", { checked: true }))
				.press("Space");
			await comments
				.and(page.getByRole("switch", { checked: false }))
				.waitFor();
			await page.goto(`${server.origin}/inbox`);
			for (const title of [
				"Direct task request",
				"Unrelated task update",
				"Direct mention",
			])
				await page
					.getByText(title, { exact: true })
					.filter({ visible: true })
					.waitFor();
			await reason.waitFor({ state: "detached" });
			await openSettings();
			await comments
				.and(page.getByRole("switch", { checked: false }))
				.press("Space");
			await comments.and(page.getByRole("switch", { checked: true })).waitFor();
			await page.goto(`${server.origin}/inbox`);
			await reason.waitFor();
			await openSettings();
			for (const name of ["projects", "workspaces"]) {
				const group = page.getByRole("region", {
					name: new RegExp(`^${name}$`, "i"),
				});
				await group.getByRole("switch").first().waitFor();
				assert.equal(await group.getByRole("switch").count(), 4);
				await group.getByRole("searchbox").fill("101");
				await group.getByText(/in the loaded list/).waitFor();
				await group.getByRole("button", { name: `Load more ${name}` }).click();
				if (name === "projects") {
					await group.getByText("More projects could not be loaded.").waitFor();
					failMore = false;
					await group.getByRole("button", { name: "Try again" }).click();
				}
				const toggle = group.getByRole("switch", { name: `Mute ${name} 101` });
				await toggle.focus();
				await toggle.press("Space");
				await group.getByRole("switch", { checked: true }).waitFor();
				assert(await toggle.evaluate((el) => el === document.activeElement));
				const filter = group.getByRole("button", { name: /Muted ·/ });
				await filter.click();
				await toggle.press("Space");
				await toggle.waitFor({ state: "detached" });
				await filter.and(page.locator(":focus")).waitFor();
				assert.equal(
					await filter.textContent().then((text) => text?.trim()),
					"Muted · 0",
				);
				assert(await group.evaluate((el) => el.scrollWidth <= el.clientWidth));
			}
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			assert.equal(prompts, 0);
			console.log(
				`${width}px: Inbox reason, kind off/on, preserved notices; project and workspace mutes, focus, overflow and no permission prompts passed`,
			);
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
