import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
	SAMPLE_MEMBER_HOST,
	SAMPLE_MEMBER_IDENTITY,
} from "../src/shared/sample-member";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer();
try {
	const memberUrl = new URL(server.origin);
	memberUrl.hostname = SAMPLE_MEMBER_HOST;
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 900 },
				hasTouch: width === 375,
			});
			const outsideRequests: string[] = [];
			await context.route("**/*", (route) => {
				const url = new URL(route.request().url());
				if (url.origin === memberUrl.origin) return route.continue();
				outsideRequests.push(url.origin);
				return route.abort();
			});
			try {
				const page = await context.newPage();
				await page.goto(memberUrl.href);
				await page.locator(".os-shell").waitFor();
				if (width === 375)
					await page.getByRole("button", { name: "Toggle navigation" }).click();
				await page.getByRole("button", { name: /Sam Rivera/ }).waitFor();
				assert.equal(
					await page
						.getByRole("link", { name: "Settings", exact: true })
						.getAttribute("href"),
					"/account/settings",
				);
				await page.getByRole("link", { name: "Team", exact: true }).click();
				await page
					.getByRole("heading", { name: "Team", exact: true })
					.waitFor();
				await page
					.getByText("To add a tedi, ask an organization owner or admin.")
					.waitFor();
				assert.equal(
					await page.getByText("Add a tedi", { exact: true }).count(),
					0,
				);
				await page.getByRole("tab", { name: "Members" }).click();
				const members = page.getByRole(width === 375 ? "list" : "table", {
					name: width === 375 ? "Organization members" : "Team members",
				});
				const self = members
					.getByRole(width === 375 ? "listitem" : "row")
					.filter({ hasText: SAMPLE_MEMBER_IDENTITY.name });
				await self.getByText("You", { exact: true }).waitFor();
				await self.getByText("Member", { exact: true }).waitFor();
				assert.equal(
					await page.getByRole("button", { name: "Invite member" }).count(),
					0,
				);
				await members
					.getByRole("button", { name: "Actions for alex@pricepilot.example" })
					.click();
				await page.getByRole("menuitem", { name: "View access" }).waitFor();
				assert.equal(
					await page
						.getByRole("menuitem", {
							name: /Change role|Edit identity|Remove member/,
						})
						.count(),
					0,
				);
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= window.innerWidth,
					),
					`Team overflows at ${width} px`,
				);
				assert.deepEqual(outsideRequests, []);
				console.log(
					`PASS at ${width} px: Sam’s shell and Team, member controls only, loopback requests only.`,
				);
			} finally {
				await context.close();
			}
		}

		const owner = await browser.newPage();
		await owner.goto(`${server.origin}/team?tab=members`);
		await owner.getByRole("button", { name: /Local Owner/ }).waitFor();
		await owner.getByRole("button", { name: "Invite member" }).waitFor();
		console.log("PASS: the default sample owner still sees member management.");
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
