import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { runtimeApprovalReviewSemantics } from "@tedix/api-contract/utils/approval-policy";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: an approver opens Approvals in the real OS shell with 30 waiting
// requests; on a phone (WebKit) and a desktop (Chromium) every card's Approve
// can be scrolled to and tapped without the tab bar or chat button covering
// it, and one tap approves with a toast. On the phone they also pick an app
// and an account check in the Add a rule and Add account check sheets.
const PATH = "/work?tab=needs-you&type=approvals";
const WAITING = 30;
const server = await startFixtureServer(PATH);
const evidenceDir = process.env.APPROVALS_PAGE_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

const HOUR = 3_600_000;

function request(index: number, expiresInHours: number) {
	const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
	const row = {
		id,
		tediId: "00000000-0000-4000-8000-0000000000aa",
		orgId: "00000000-0000-4000-8000-0000000000bb",
		actionType: "home.tool_write",
		description: `Create 1 Work item in Example research: "Example task ${index}"`,
		payload: {
			kind: "home_tool_write",
			appSlug: "example",
			toolName: "work.create_work_items",
			riskTier: index % 3 === 0 ? "low" : "medium",
			riskLevel: "critical",
			conversationId: `home:os:example-${index}`,
			args: { title: `Example task ${index}` },
		},
		status: expiresInHours < 0 ? "expired" : "pending",
		createdAt: new Date(Date.now() - 2 * HOUR).toISOString(),
		expiresAt: new Date(Date.now() + expiresInHours * HOUR).toISOString(),
		resolvedAt: null,
		resolvedBy: null,
		resolution: null,
		workflowId: null,
	};
	return { ...row, review: runtimeApprovalReviewSemantics(row) };
}

async function seed(page: Page) {
	const decided = new Set<string>();
	// The shell badge counts the entire Decisions queue. Isolate the approval
	// contribution by clearing the demo's unrelated open interactions.
	await page.route("**/api/rpc/workInteractions/listInbox**", async (route) => {
		await route.fulfill({
			json: {
				json: {
					data: [],
					nextCursor: null,
					hasMore: false,
					observedAt: new Date().toISOString(),
				},
			},
		});
	});
	await page.route(
		"**/api/rpc/mcpGovernance/listProviderIdentityProfiles**",
		async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					json: {
						items: [
							{
								id: "example-profile",
								revokedAt: null,
								mount: {
									providerId: "example",
									mountedToolId: "edit_page",
									rootAppId: "example-app",
									connectionScope: "tenant",
								},
								profile: { operation: "identity", selectors: [["id"]] },
							},
						],
					},
				}),
			});
		},
	);
	const rows = [
		...Array.from({ length: WAITING }, (_, index) => request(index, 1 + index)),
		request(WAITING, -30),
	];
	await page.route("**/api/rpc/tediApprovals/list**", async (route) => {
		const request = route.request();
		const raw =
			request.method() === "GET"
				? new URL(request.url()).searchParams.get("data")
				: request.postData();
		const { json: input } = JSON.parse(raw ?? "{}") as {
			json?: { status?: string; clearableExpiredOnly?: boolean };
		};
		const status = input?.clearableExpiredOnly ? "expired" : input?.status;
		const data = rows.filter(
			(row) => row.status === status && !decided.has(row.id),
		);
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				json: {
					data,
					pagination: {
						limit: 100,
						offset: 0,
						total: data.length,
						hasMore: false,
					},
				},
			}),
		});
	});
	await page.route("**/api/rpc/tediApprovals/resolve", async (route) => {
		const input = JSON.parse(route.request().postData() ?? "{}") as {
			json?: { id?: string; status?: string };
		};
		const row = rows.find((entry) => entry.id === input.json?.id);
		if (row) decided.add(row.id);
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				json: { ...row, status: input.json?.status ?? "approved" },
			}),
		});
	});
}

async function settle(page: Page) {
	await page.evaluate(() => document.fonts.ready);
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
}

/** The Approve button's centre is on screen and nothing sits on top of it. */
async function reachable(page: Page, index: number) {
	const card = page.locator("[data-approval-card]").nth(index);
	const button = card.getByRole("button", { name: "Approve", exact: true });
	await button.scrollIntoViewIfNeeded();
	await settle(page);
	const hit = await button.evaluate((node) => {
		const box = node.getBoundingClientRect();
		const x = box.left + box.width / 2;
		const y = box.top + box.height / 2;
		const top = document.elementFromPoint(x, y);
		return {
			inside: y > 0 && y < window.innerHeight && x > 0 && x < window.innerWidth,
			covered: !(top && node.contains(top)),
			by:
				top && !node.contains(top)
					? `${top.tagName}.${String(top.className).slice(0, 80)}`
					: null,
		};
	});
	assert.equal(hit.inside, true, `Card ${index} Approve is on screen`);
	assert.equal(
		hit.covered,
		false,
		`Card ${index} Approve is not covered (covered by ${hit.by})`,
	);
}

const browsers: Browser[] = [];
try {
	for (const [engine, width, height, theme] of [
		[webkit, 375, 812, "dark"],
		[chromium, 1280, 900, "light"],
	] as const) {
		const browser = await engine.launch();
		browsers.push(browser);
		const page = await browser.newPage({
			viewport: { width, height },
			colorScheme: theme,
			hasTouch: width < 820,
		});
		page.setDefaultTimeout(20_000);
		await seed(page);
		await page.goto(`${server.origin}${PATH}`);
		const cards = page.locator("[data-approval-card]");
		await cards.first().waitFor();
		await page.getByText(`${WAITING} waiting`).first().waitFor();
		await page
			.locator("header.topbar")
			.getByRole("button", {
				name: `Activity and approvals: ${WAITING} need you`,
				exact: true,
			})
			.waitFor();
		assert.equal(await cards.count(), WAITING, "Every request has a card");
		const sideways = await page.evaluate(
			() =>
				document.documentElement.scrollWidth >
				document.documentElement.clientWidth,
		);
		assert.equal(sideways, false, "No horizontal scroll");
		for (let index = 0; index < WAITING; index += 1)
			await reachable(page, index);
		// The last card can sit fully above the bottom chrome.
		await page
			.getByRole("button", { name: "Clear expired" })
			.scrollIntoViewIfNeeded();
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/${engine.name()}-${width}-${theme}-end.png`,
			});
		await page.evaluate(() => window.scrollTo(0, 0));
		await page
			.locator("main")
			.evaluate((node) => node.scrollTo?.(0, 0))
			.catch(() => undefined);
		const first = cards.first();
		const title = (await first.locator("h3").textContent()) ?? "";
		assert.match(
			(await first.locator('[data-slot="badge"]').first().textContent()) ?? "",
			/^Waiting for approval$/,
		);
		const details = first.getByRole("button", { name: "Details", exact: true });
		await details.click();
		await first.getByText("What it does", { exact: true }).waitFor();
		await details.click();
		await first
			.getByText("What it does", { exact: true })
			.waitFor({ state: "hidden" });
		await first.getByRole("button", { name: "Approve", exact: true }).click();
		// The card leaves the list, so the result is a toast shown wherever
		// the person scrolled to.
		await page
			.locator("[data-os-toast-outlet]")
			.getByText(/^Approved: Create 1 Work item in Example research/)
			.waitFor();
		await page
			.getByText(`${WAITING - 1} waiting`)
			.first()
			.waitFor();
		assert.equal(
			await page.getByRole("heading", { name: title, exact: true }).count(),
			0,
			"The approved card leaves the list",
		);
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/${engine.name()}-${width}-${theme}-approved.png`,
			});
		if (width !== 375) {
			await page.close();
			continue;
		}
		// Phone sheets: their Select popups open and pick inside the drawer.
		await page.getByRole("tab", { name: "Automatic rules" }).click();
		await page.getByRole("button", { name: "Add rule", exact: true }).click();
		const ruleSheet = page.getByRole("dialog", { name: "Add a rule" });
		const ruleApp = ruleSheet.getByRole("combobox", {
			name: "App",
			exact: true,
		});
		await ruleApp.click();
		await page.getByRole("option", { name: "Storefront", exact: true }).click();
		assert.match(await ruleApp.innerText(), /Storefront/);
		await ruleSheet.getByRole("button", { name: "Add field" }).click();
		await ruleSheet
			.getByRole("textbox", { name: "Field 1 name" })
			.fill("page_id");
		await ruleSheet
			.getByRole("textbox", { name: "Field 1 value" })
			.fill("example");
		assert.equal(
			await ruleSheet
				.getByRole("button", { name: "Review action" })
				.isDisabled(),
			true,
		);
		const check = ruleSheet.getByRole("combobox", {
			name: "Account check",
		});
		await check.click();
		await page
			.getByRole("option", { name: "example: edit_page", exact: true })
			.click();
		assert.match(await check.innerText(), /example: edit_page/);
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/${engine.name()}-${width}-${theme}-rule.png`,
			});
		await page.keyboard.press("Escape");
		await ruleSheet.waitFor({ state: "hidden" });
		await page.getByRole("button", { name: "Add account check" }).click();
		const accountSheet = page.getByRole("dialog", {
			name: "Add account check",
		});
		const accountApp = accountSheet.getByRole("combobox", {
			name: "Profile app",
		});
		await accountApp.click();
		await page.getByRole("option", { name: "Storefront", exact: true }).click();
		assert.match(await accountApp.innerText(), /Storefront/);
		await accountSheet
			.getByRole("textbox", { name: "Fields that identify the account" })
			.waitFor();
		await page.keyboard.press("Escape");
		await accountSheet.waitFor({ state: "hidden" });
		await page.close();
	}
	console.log(
		"approvals page: every card reachable, one-tap approve confirmed",
	);
} finally {
	await Promise.all(browsers.map((browser) => browser.close()));
	await server.stop();
}
