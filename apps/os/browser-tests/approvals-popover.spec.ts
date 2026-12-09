import { startFixtureServer } from "./fixture-server";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { unreadFixture } from "./approvals-popover-unread";

// Journey: on a narrow phone, someone opens the topbar Activity and approvals
// panel and works through it: expands a request by keyboard, closes it with
// focus back on the trigger, reads empty, unread, review, rules and history
// tabs, turns off and deletes a rule. Every step fits the panel with no
// sideways scroll. A second pass opens the five-tab workspace panel at 375px.

// A disclosure mounts with data-starting-style and starts its transition a
// frame later, so "no running animation" alone can pass on the mount frame.
// Scroll-driven tab fades stay running at rest; only document-timed motion settles.
async function settle(page: Page) {
	await page.waitForFunction(
		() =>
			!document.querySelector("[data-starting-style], [data-ending-style]") &&
			document
				.getAnimations()
				.every(
					(a) => a.timeline !== document.timeline || a.playState !== "running",
				),
	);
}

async function capture(page: Page, name: string) {
	if (!evidenceDir) return;
	await settle(page);
	await page.screenshot({ path: `${evidenceDir}/${name}.png` });
}

async function fits(page: Page, width: number) {
	const panel = page.locator("[data-approvals-popover]");
	await settle(page);
	const box = await panel.boundingBox();
	assert(box && box.x >= 0 && box.x + box.width <= width, "Panel fits");
	const layout = await panel.evaluate((node) => ({
		width: node.clientWidth,
		scrollWidth: node.scrollWidth,
		tab: node.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
		overflow: Array.from(node.querySelectorAll<HTMLElement>("*"))
			.filter((child) => child.scrollWidth > child.clientWidth)
			.map((child) => ({
				tag: child.tagName,
				className: child.className,
				text: child.textContent?.slice(0, 120),
				width: child.clientWidth,
				scrollWidth: child.scrollWidth,
			})),
	}));
	assert.equal(
		layout.scrollWidth <= layout.width,
		true,
		`No horizontal overflow: ${JSON.stringify(layout)}`,
	);
}

async function assertStableTabOverflow(page: Page) {
	const state = await page.getByRole("tablist").evaluate((tablist) => ({
		clientWidth: tablist.clientWidth,
		scrollWidth: tablist.scrollWidth,
		scrollDrivenAnimations: tablist
			.getAnimations()
			.filter((animation) => animation.timeline !== document.timeline).length,
	}));
	assert(
		state.scrollWidth > state.clientWidth,
		"Phone tabs overflow horizontally",
	);
	assert.equal(
		state.scrollDrivenAnimations,
		0,
		"Overflowing tabs do not run Kumo's scroll-driven mask animation",
	);
}

const fixturePath = "/browser-tests/approvals-popover.html";
const server = await startFixtureServer(fixturePath);
const evidenceDir = process.env.APPROVALS_POPOVER_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
// The full journey runs in WebKit, where a menu once raced its disclosure;
// the workspace pass below runs in Chromium.
const browsers: Browser[] = [];
let activePage: Page | undefined;
let scenario = "browser startup";
let crashed = false;
try {
	{
		const [engine, width, height, theme] = [webkit, 320, 812, "dark"] as const;
		const browser = await engine.launch();
		browsers.push(browser);
		const page = await browser.newPage({
			viewport: { width, height },
			colorScheme: theme,
			hasTouch: true,
		});
		activePage = page;
		scenario = `${engine.name()} ${width}x${height} ${theme}`;
		crashed = false;
		page.on("crash", () => {
			crashed = true;
		});
		await page.goto(`${server.origin}${fixturePath}?theme=${theme}`);
		// The shared dev server can still be re-bundling fixture
		// dependencies when the first page connects, and Vite then
		// reloads every connected page mid-run. Load once so the whole
		// module graph is discovered, then restart from a settled
		// navigation: no optimizer reload can land inside an open menu.
		await page
			.getByRole("button", { name: /^Activity and approvals: / })
			.waitFor();
		await page.reload();
		const trigger = page.getByRole("button", {
			name: "Activity and approvals: 3 need you",
			exact: true,
		});
		await trigger.click();
		const panel = page.locator("[data-approvals-popover]");
		await panel.waitFor();
		await page.evaluate(() => document.fonts.ready);
		const box = await panel.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width, "Panel fits");
		assert.equal(
			await panel.evaluate((node) => node.scrollWidth <= node.clientWidth),
			true,
			"No horizontal overflow",
		);
		// Grouped by tedi with counts, largest first.
		const groups = await panel
			.locator("section")
			.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("aria-label")));
		assert.deepEqual(groups, ["CTO: 2 waiting", "CFO: 1 waiting"]);
		assert.equal(
			await panel.getByRole("button", { name: "Approve", exact: true }).count(),
			3,
		);
		assert.equal(await panel.getByText(/^Suggested:/).isVisible(), false);
		await panel
			.getByText(/^expires in /)
			.first()
			.waitFor();
		await capture(page, `approvals-list-${width}-${theme}`);
		// The recommendation is a hint inside the expanded details only.
		const firstTitle = panel
			.getByRole("button", { name: /Show details$/ })
			.first();
		await firstTitle.focus();
		await page.keyboard.press("Enter");
		await panel.getByText("Suggested: Reject", { exact: true }).waitFor();
		assert.equal(
			await panel.getByRole("button", { name: /Hide details$/ }).count(),
			1,
		);
		// Row action hierarchy matches /work?tab=needs-you&type=approvals: no per-row DotsThree menu.
		assert.equal(
			await panel.getByRole("button", { name: /^More actions for / }).count(),
			0,
		);
		await capture(page, `approvals-details-${width}-${theme}`);
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		assert.equal(
			await page.evaluate(() =>
				document.activeElement?.getAttribute("aria-label"),
			),
			"Activity and approvals: 3 need you",
			"Focus returns to the trigger",
		);

		await page.goto(`${server.origin}${fixturePath}?theme=${theme}&empty`);
		await page
			.getByRole("button", {
				name: "Activity and approvals: none need you",
				exact: true,
			})
			.click();
		await page.getByText("No approvals waiting", { exact: true }).waitFor();
		await capture(page, `approvals-empty-${width}-${theme}`);
		const emptyPanel = page.locator("[data-approvals-popover]");
		await emptyPanel.getByRole("tab", { name: "Automatic rules" }).click();
		await emptyPanel.getByText("No saved rules", { exact: true }).waitFor();
		await emptyPanel
			.getByRole("button", { name: "How approvals work" })
			.click();
		await emptyPanel
			.getByText("Reading information", { exact: true })
			.waitFor();
		await fits(page, width);
		await capture(page, `activity-auto-empty-${width}-${theme}`);
		await emptyPanel.getByRole("tab", { name: "History" }).click();
		await emptyPanel.getByText("No activity yet", { exact: true }).waitFor();
		await capture(page, `activity-history-empty-${width}-${theme}`);

		await page.goto(
			`${server.origin}${fixturePath}?theme=${theme}&empty&work-start`,
		);
		await page
			.getByRole("button", {
				name: "Activity and approvals: 1 need you",
				exact: true,
			})
			.click();
		const workStart = page.getByRole("link", {
			name: "Review requests to start Work (1)",
		});
		await workStart.waitFor();
		assert.equal(
			await workStart.getAttribute("href"),
			"/work?tab=needs-you&type=approvals",
		);
		assert.equal(
			await page.getByText("No approvals waiting", { exact: true }).count(),
			0,
		);
		await fits(page, width);

		// Unread: thirty rows under long unbroken workspace names and file
		// titles stay inside the panel; titles truncate, headings wrap.
		await page.route("**/api/rpc/workspaceUnread/list**", (route) =>
			route.fulfill({ json: { json: unreadFixture(Date.now()) } }),
		);
		await page.goto(
			`${server.origin}${fixturePath}?theme=${theme}&empty&unread`,
		);
		await page
			.getByRole("button", {
				name: "Activity and approvals: none need you, 30 unread notices",
				exact: true,
			})
			.click();
		const unreadPanel = page.locator("[data-approvals-popover]");
		await unreadPanel.getByText("30 unread", { exact: true }).waitFor();
		await unreadPanel
			.getByRole("button", { name: "Mark all as read", exact: true })
			.waitFor();
		await unreadPanel
			.getByText("Conversation · 2 new", { exact: true })
			.waitFor();
		await unreadPanel
			.getByRole("region", {
				name: /^Quarterly_planning_workspace_.*: 10 unread$/,
			})
			.waitFor();
		// Each workspace folds its agent file changes behind a disclosure whose
		// rows mount only when open (c436fcd443); open them so they are measured.
		const agentFiles = unreadPanel.getByRole("button", {
			name: "1 file change by agents",
			exact: true,
		});
		assert.equal(await agentFiles.count(), 3);
		for (const disclosure of await agentFiles.all()) await disclosure.click();
		await fits(page, width);
		const rows = await unreadPanel
			.locator("section li a")
			.evaluateAll((links) =>
				links.map((link) => {
					const panel = link.closest("[data-approvals-popover]")!;
					return (
						link.getBoundingClientRect().right <=
						panel.getBoundingClientRect().right + 0.5
					);
				}),
			);
		assert.equal(rows.length, 29);
		assert.equal(rows.every(Boolean), true, "Every unread row fits");
		await capture(page, `activity-unread-${width}-${theme}`);
		await page.unroute("**/api/rpc/workspaceUnread/list**");

		// Needs review: raw tool slugs read as plain titles, and identical
		// requests from one tedi are one row decided together.
		await page.goto(`${server.origin}${fixturePath}?theme=${theme}&activity`);
		await page
			.getByRole("button", {
				name: "Activity and approvals: 6 need you",
				exact: true,
			})
			.click();
		const activity = page.locator("[data-approvals-popover]");
		await activity
			.getByText("Run skill: Weekly sales report in Example", {
				exact: true,
			})
			.waitFor();
		assert.equal(
			await activity
				.getByRole("button", { name: "Approve all 2", exact: true })
				.count(),
			1,
		);
		assert.equal(
			await activity
				.getByRole("link", { name: "Ask the tedi", exact: true })
				.count(),
			2,
		);
		await activity
			.getByText("Create draft in Google Gmail", { exact: true })
			.waitFor();
		await activity
			.getByRole("region", { name: "Ops: 3 waiting" })
			.getByText("High risk", { exact: true })
			.waitFor();
		assert.equal(
			await activity.getByText(/tedi_146194|google_gmail/).count(),
			0,
			"No raw tool slug is shown",
		);
		await fits(page, width);
		await capture(page, `activity-review-${width}-${theme}`);
		await assertStableTabOverflow(page);

		// Automatic rules and their explanation are separate from history.
		await activity.getByRole("tab", { name: "Automatic rules" }).click();
		await activity.getByRole("button", { name: "How approvals work" }).click();
		await activity.getByText("Reading information", { exact: true }).waitFor();
		await activity.getByText("Deleting data", { exact: true }).waitFor();
		await activity
			.getByText("Always approve: Add note in Example Crm", { exact: true })
			.waitFor();
		await fits(page, width);
		await capture(page, `activity-auto-${width}-${theme}`);

		// A rule turns off with its switch, then deletes after one confirm.
		const rule = {
			id: "00000000-0000-4000-8000-0000000000e1",
			organizationId: "org",
			actionKind: "home.tool_write",
			toolSlug: "example-crm.crm.add_note",
			verb: "add",
			decision: "approve",
			enabled: true,
			createdByKind: "user",
			createdById: "person",
			createdAt: new Date().toISOString(),
			disabledAt: null as string | null,
		};
		let rules = [rule];
		const ruleCalls: string[] = [];
		await page.route("**/api/rpc/osApprovalRules/**", (route) => {
			const call = new URL(route.request().url()).pathname.split("/").pop()!;
			ruleCalls.push(call);
			if (call === "setEnabled") {
				rule.enabled = false;
				rule.disabledAt = new Date().toISOString();
				return route.fulfill({ json: { json: { rule } } });
			}
			if (call === "delete") {
				rules = [];
				return route.fulfill({ json: { json: { deleted: true } } });
			}
			return route.fulfill({ json: { json: { items: rules } } });
		});
		await activity
			.getByRole("switch", {
				name: "Always approve Add note in Example Crm",
			})
			.click();
		await activity
			.getByText("Off: this rule won't approve requests.", {
				exact: false,
			})
			.waitFor();
		await activity.getByRole("button", { name: "Delete rule" }).click();
		await activity
			.getByText("Delete this rule? Past approvals keep a record of it.")
			.waitFor();
		await fits(page, width);
		await capture(page, `activity-rule-delete-${width}-${theme}`);
		await activity.getByRole("button", { name: "Delete", exact: true }).click();
		await activity.getByText("No saved rules", { exact: true }).waitFor();
		assert.deepEqual(
			ruleCalls.filter((call) => call !== "list"),
			["setEnabled", "delete"],
		);

		// History: decisions and tool calls, newest first, with filters.
		await activity.getByRole("tab", { name: "History" }).click();
		const history = activity.getByRole("list", {
			name: "Activity and approvals history",
		});
		await history.waitFor();
		assert.equal(await history.locator(":scope > li").count(), 4);
		for (const label of ["Auto-approved", "Rejected", "Expired", "Failed"])
			await history.getByText(label, { exact: true }).waitFor();
		await fits(page, width);
		await capture(page, `activity-history-${width}-${theme}`);
		await activity
			.getByRole("button", { name: "Automatic", exact: true })
			.click();
		await activity.getByText("1 shown", { exact: true }).waitFor();
		assert.equal(await history.locator(":scope > li").count(), 1);
		await activity
			.getByRole("button", { name: "Actions", exact: true })
			.click();
		await history.getByText("Add note", { exact: true }).waitFor();
		await page.close();
	}

	// Spot-check the 5-tab workspace-scoped popover at 375px: the trigger count
	// badge stays visible inside .canvas-workspace-actions below the sm
	// breakpoint, no horizontal clipping on the popover or tablist, and every
	// tab is reachable.
	{
		const browser = await chromium.launch();
		browsers.push(browser);
		const page = await browser.newPage({
			viewport: { width: 375, height: 812 },
			colorScheme: "dark",
			hasTouch: true,
		});
		activePage = page;
		scenario = "chromium 375x812 dark workspace-5-tabs";
		await page.goto(
			`${server.origin}${fixturePath}?theme=dark&activity&workspace`,
		);
		const trigger = page.getByRole("button", {
			name: "Activity and approvals: 6 need you",
			exact: true,
		});
		const triggerBadge = trigger.locator('[data-kumo-component="Badge"]');
		await triggerBadge.waitFor({ state: "visible" });
		assert.equal(await triggerBadge.textContent(), "6");
		const badgeBox = await triggerBadge.boundingBox();
		assert(
			badgeBox && badgeBox.width > 0 && badgeBox.height > 0,
			"Workspace header trigger count badge is visible at 375px",
		);
		await trigger.click();
		const panel = page.locator("[data-approvals-popover]");
		await panel.waitFor();
		await page.evaluate(() => document.fonts.ready);
		await fits(page, 375);
		const tablist = panel.getByRole("tablist");
		const tabs = tablist.getByRole("tab");
		assert.equal(await tabs.count(), 5, "Workspace popover renders all 5 tabs");
		const tablistBox = await tablist.boundingBox();
		const panelBox = await panel.boundingBox();
		assert(
			tablistBox &&
				panelBox &&
				tablistBox.x >= panelBox.x &&
				tablistBox.x + tablistBox.width <= panelBox.x + panelBox.width + 0.5,
			"Tablist stays within popover bounds at 375px",
		);
		// Reach the rightmost tab via overflow scroll control or direct scroll.
		const scrollRight = panel.getByRole("button", {
			name: "Scroll Activity and approvals sections right",
		});
		if (await scrollRight.isVisible()) {
			await scrollRight.click();
			await settle(page);
		}
		const workspaceTab = panel.getByRole("tab", {
			name: "Workspace",
			exact: true,
		});
		await workspaceTab.scrollIntoViewIfNeeded();
		await workspaceTab.click();
		await panel
			.getByText("What applies without asking", { exact: true })
			.waitFor();
		await fits(page, 375);
		await capture(page, "activity-workspace-5tabs-375-dark");
		await page.close();
	}
	console.log(
		"PASS: Approvals panel review groups, plain titles, identical-request rows, unread rows within the panel width, auto-approval policy, history filters, overflow, focus return and empty states; WebKit 320px and Chromium 375px workspace panel",
	);
} catch (error) {
	// The preload sees an uncaught error only after finally has closed the page.
	// Sample a failing page here; keep the passing path free of frame probes.
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const frames = await Promise.race([
			(async () => {
				const state = await activePage?.evaluate(() => ({
					url: location.href,
					readyState: document.readyState,
					visibility: document.visibilityState,
					focused: document.hasFocus(),
					selectedTab: document.querySelector(
						'[role="tab"][aria-selected="true"]',
					)?.textContent,
					buttons: Array.from(
						document.querySelectorAll("[data-approvals-popover] button"),
						(button) => ({
							text: button.textContent?.slice(0, 120),
							checked: button.getAttribute("aria-checked"),
							disabled: button.hasAttribute("disabled"),
						}),
					),
					animations: document.getAnimations().map((animation) => ({
						playState: animation.playState,
						pending: animation.pending,
						currentTime: String(animation.currentTime),
						startTime: String(animation.startTime),
						documentTimeline: animation.timeline === document.timeline,
					})),
				}));
				// Retain the state before a frame probe can wake a stalled clock.
				console.error(
					"[approvals-failure]",
					JSON.stringify({ scenario, crashed, state }),
				);
				return activePage?.evaluate(async () => {
					let frames = 0;
					let frameId = 0;
					const tick = () => {
						frames++;
						frameId = requestAnimationFrame(tick);
					};
					const started = performance.now();
					frameId = requestAnimationFrame(tick);
					await new Promise((resolve) => setTimeout(resolve, 500));
					cancelAnimationFrame(frameId);
					return { frames, elapsedMs: performance.now() - started };
				});
			})(),
			new Promise((resolve) => {
				timer = setTimeout(
					() => resolve({ unavailable: "Page evaluation exceeded 2000ms" }),
					2_000,
				);
			}),
		]);
		console.error(
			"[approvals-frames]",
			JSON.stringify({ scenario, crashed, frames }),
		);
	} catch (captureError) {
		console.error(
			"[approvals-failure]",
			JSON.stringify({ scenario, crashed, unavailable: String(captureError) }),
		);
	} finally {
		clearTimeout(timer);
	}
	throw error;
} finally {
	await Promise.all(browsers.map((browser) => browser.close()));
	await server.stop();
}
