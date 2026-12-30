import assert from "node:assert/strict";
import type { WebPushPreferences } from "@tedix/api-contract/schemas/web-push";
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
			await page.goto(`${server.origin}/account/settings/notifications`);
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
				`${width}px: later-page mute/restore, project retry, focus, counts, overflow and no permission prompts passed`,
			);
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
