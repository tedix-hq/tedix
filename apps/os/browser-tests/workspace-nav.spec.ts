import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";
import {
	showWorkpieceView,
	workpieceViewMenu,
	workpieceViewNames,
	workpieceViewTabs,
} from "./workpiece-views";

// Journey: a person opens an app in a workspace on a phone, a tablet and a
// desktop while two collaborators are present; they see at most two rows above
// the canvas, each control once (chat, Files, presence, Share, every view), and
// can open who is here and Share. Each width is a distinct workbench layout:
// one pane with a view menu, one pane with view tabs, or panes side by side.
const appPath =
	"/workspace/00000030-0000-4000-8000-000000000001?workpiece=gadget%3A00000031-0000-4000-8000-00000000000a&pane=workpiece";

const server = await startFixtureServer("/");
const browser = await chromium.launch({ headless: true });

async function navigationRows(page: Page): Promise<number> {
	// Rows of chrome that stack above the canvas column's content.
	return page.evaluate(() => {
		const rows = [
			...document.querySelectorAll(
				".canvas-workspace-header, .canvas-pane-switcher, .canvas-workpiece-bar, .canvas-desktop-pane-switcher",
			),
		].filter((row) => {
			const box = row.getBoundingClientRect();
			return box.height > 0 && box.width > 0;
		});
		const canvas = document
			.querySelector(".canvas-stage-content")
			?.getBoundingClientRect();
		return rows.filter((row) => {
			const box = row.getBoundingClientRect();
			return !canvas || box.top < canvas.top;
		}).length;
	});
}

try {
	for (const [width, theme] of [
		[390, "dark"],
		[768, "light"],
		[1280, "light"],
	] as const) {
		const label = `${width}/${theme}`;
		const phone = width < 700;
		// Below 960px the workbench shows one pane at a time.
		const narrow = width < 960;
		const context = await browser.newContext({
			viewport: { width, height: phone ? 812 : 900 },
			colorScheme: theme,
			reducedMotion: "reduce",
			isMobile: phone,
			hasTouch: phone,
		});
		const page = await context.newPage();
		// Two collaborators, so the roster renders and its stack can shrink.
		await page.routeWebSocket("**/collab/*/workspace%3A*", (socket) => {
			socket.onMessage((data) => {
				const frame = JSON.parse(String(data));
				if (frame.t !== "base") return;
				socket.send(JSON.stringify({ t: "hello", peerId: 1 }));
				socket.send(
					JSON.stringify({
						t: "base",
						id: frame.id,
						generation: 0,
						revision: 0,
						files: [["document", ""]],
						canonical: { revision: 0, revisionId: null },
					}),
				);
				socket.send(
					JSON.stringify({
						t: "presence",
						peers: [
							[
								2,
								{
									user: {
										key: "p_ada",
										displayName: "Ada Lovelace",
										kind: "human",
										role: "build",
										verified: true,
									},
									location: {
										surface: "canvas",
										artifactKind: "gadget",
										artifactLabel: "Activity",
									},
								},
							],
							[
								3,
								{
									user: {
										key: "p_grace",
										displayName: "Grace Hopper",
										kind: "human",
										role: "use",
										verified: true,
									},
									location: { surface: "canvas" },
								},
							],
						],
					}),
				);
			});
		});
		await page.route("**/userSettings/getPreferences", async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			body.json.preferences.theme = theme;
			return route.fulfill({ response, json: body });
		});
		await page.goto(`${server.origin}${appPath}`, {
			waitUntil: "domcontentloaded",
		});
		await page.getByRole("tab").first().waitFor();
		assert.equal(
			await page.locator("html").getAttribute("data-mode"),
			theme,
			`${label}: theme applied`,
		);

		assert(
			(await navigationRows(page)) <= 2,
			`${label}: at most two navigation rows above the canvas`,
		);
		const switcher = page.locator(".canvas-pane-switcher");
		assert.equal(
			await switcher.count(),
			1,
			`${label}: one pane switcher in the tree`,
		);
		assert.equal(
			await switcher.isVisible(),
			narrow,
			`${label}: the pane switcher is for narrow screens only`,
		);
		assert.deepEqual(
			await workpieceViewNames(page),
			["App", "Code", "History", "Connections"],
			`${label}: four plain views for the open app`,
		);
		assert.equal(
			await workpieceViewTabs(page).isVisible(),
			!phone,
			`${label}: view tabs on wide screens, a view menu on a phone`,
		);

		// One control per job: a single chat toggle and a single Files toggle,
		// both in the top bar, and nothing named Resources or Outputs.
		for (const name of [/^(Hide|Show) files$/, /^(Hide|Show) chat$/]) {
			const toggles = page.getByRole("button", { name });
			assert.equal(
				await toggles.count(),
				narrow ? 0 : 1,
				`${label}: one ${name} toggle on wide screens, none on narrow ones`,
			);
			if (!narrow)
				assert(
					await toggles.evaluate(
						(button) => !!button.closest(".canvas-workspace-header"),
					),
					`${label}: ${name} sits in the top bar`,
				);
		}

		// Who is here shows once, in the top bar, as tall as its icon buttons;
		// a phone shows one avatar of the stack so the bar fits.
		const roster = page.getByRole("button", {
			name: "2 collaborators here now. Open collaborator details.",
		});
		await roster.waitFor();
		assert.equal(
			await page.locator(".canvas-presence-trigger").count(),
			1,
			`${label}: exactly one presence stack on the page`,
		);
		assert(
			await roster.evaluate(
				(button) => !!button.closest(".canvas-workspace-header"),
			),
			`${label}: the presence stack sits in the top bar`,
		);
		assert.equal(
			await roster.locator(".canvas-presence-pop:visible").count(),
			phone ? 1 : 2,
			`${label}: the avatar stack fits the top bar`,
		);
		const share = page.getByRole("button", { name: "Share", exact: true });
		assert.equal(
			(await roster.boundingBox())?.height,
			(await share.boundingBox())?.height,
			`${label}: presence stack is as tall as the icon buttons`,
		);
		await roster.click();
		await page.getByText("In this app", { exact: true }).waitFor();
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth + 1,
			),
			`${label}: collaborator details fit the screen`,
		);
		await page.keyboard.press("Escape");

		// The title never collapses to an empty segment.
		const emptySegments = await page.evaluate(
			() =>
				[
					...document.querySelectorAll(
						".canvas-workspace-title :is(h1, [data-kumo-part=link], [aria-current=page])",
					),
				].filter((segment) => {
					const box = segment.getBoundingClientRect();
					// Hidden, or kept for assistive technology only.
					if (box.width <= 1 || box.height <= 1) return false;
					return box.width < 24 || !segment.textContent?.trim();
				}).length,
		);
		assert.equal(emptySegments, 0, `${label}: no empty title segment`);

		// The view control keeps its place whichever view is open: the tabs
		// by their left edge, the phone's menu (named after the view, so its
		// width changes) by its right edge beside Close.
		if (phone || !narrow) {
			const viewControl = phone
				? workpieceViewMenu(page)
				: workpieceViewTabs(page);
			const tabX: number[] = [];
			for (const view of ["App", "Code", "History", "Connections"]) {
				await showWorkpieceView(page, view);
				const active = phone
					? page.getByRole("button", {
							name: new RegExp(`^View: ${view}(?:,|$)`),
						})
					: viewControl.getByRole("button", {
							name: view,
							exact: true,
							pressed: true,
						});
				await active.waitFor();
				const box = await viewControl.boundingBox();
				assert(box, `${label}: ${view} control is visible`);
				tabX.push(Math.round(box.x + (phone ? box.width : 0)));
			}
			assert.equal(
				new Set(tabX).size,
				1,
				`${label}: the view control stays put across App, Code, History and Connections (${tabX})`,
			);
			await showWorkpieceView(page, "App");
		}

		// The open item's bar is at most two rows, on one left edge.
		const barRows = await page.evaluate(() => {
			const boxes = [
				...document.querySelectorAll(
					".canvas-workpiece-tabs, .canvas-workpiece-controls > *",
				),
			]
				.map((child) => child.getBoundingClientRect())
				.filter((box) => box.width > 0 && box.height > 0)
				.sort((a, b) => a.top - b.top);
			// A row starts where a control begins below the previous row.
			const rows: { bottom: number; left: number }[] = [];
			for (const box of boxes) {
				const row = rows.at(-1);
				if (row && box.top < row.bottom - 1) {
					row.bottom = Math.max(row.bottom, box.bottom);
					row.left = Math.min(row.left, box.left);
				} else rows.push({ bottom: box.bottom, left: box.left });
			}
			return rows.map((row) => Math.round(row.left));
		});
		assert(
			barRows.length <= (phone ? 1 : 2),
			`${label}: item bar is ${phone ? "one row" : "at most two rows"} (${barRows.length})`,
		);
		assert.equal(
			new Set(barRows).size,
			1,
			`${label}: item bar rows share one left edge (${barRows})`,
		);
		for (const stale of ["Resources", "Outputs", "Editor"]) {
			assert.equal(
				await page.getByRole("button", { name: stale, exact: true }).count(),
				0,
				`${label}: no "${stale}" control`,
			);
		}
		// Focus sits with the pane toggles, which only a wide workbench shows.
		assert.equal(
			await page.getByRole("button", { name: "Focus", exact: true }).count(),
			narrow ? 0 : 1,
			`${label}: one Focus control on a wide screen, none when one pane shows`,
		);
		// The top bar shares the workspace; the open app's own header shares
		// that app. Both open the same dialog, on what was clicked.
		assert.equal(
			await share.count(),
			1,
			`${label}: one workspace Share control`,
		);
		assert(
			await share.evaluate(
				(button) => !!button.closest(".canvas-workspace-header"),
			),
			`${label}: Share sits in the top bar`,
		);
		const dialog = page.getByRole("dialog");
		if (phone) {
			await share.click();
			await dialog.getByText("People with access").waitFor();
			// Sharing the open app alone is a scope inside the same dialog, never
			// a popover stacked on top of it.
			await dialog
				.getByRole("button", { name: "This app", exact: true })
				.click();
			await dialog
				.getByRole("radiogroup", { name: "Who can open it" })
				.waitFor();
			assert.equal(await page.getByRole("dialog").count(), 1);
			assert.equal(await page.locator(".kumo-popover-popup").count(), 0);
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth + 1,
				),
				`${label}: no sideways page scroll with Share open`,
			);
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth + 1,
				),
				`${label}: no sideways page scroll`,
			);
		}
		// The open app's Share starts the dialog on that app.
		const itemShare = page.getByRole("button", {
			name: "Share this app",
			exact: true,
		});
		await itemShare.waitFor();
		assert.equal(await itemShare.count(), 1, `${label}: one app Share`);
		assert(
			await itemShare.evaluate(
				(button) => !button.closest(".canvas-workspace-header"),
			),
			`${label}: the app's Share sits in the app's header`,
		);
		if (phone) {
			// Closing the dialog returns focus to the top bar's Share, whose
			// tooltip can sit over the app's header on a phone.
			await page.evaluate(() =>
				(document.activeElement as HTMLElement | null)?.blur(),
			);
			await itemShare.click();
			await dialog
				.getByRole("radiogroup", { name: "Who can open it" })
				.waitFor();
			assert.equal(await dialog.getByText("People with access").count(), 0);
			assert.equal(await page.getByRole("dialog").count(), 1);
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth + 1,
				),
				`${label}: no sideways page scroll with the app's Share`,
			);
		}
		// Focus mode (wide screens only) hides the top bar; Share stays
		// reachable from the panel.
		if (!narrow) {
			await page.getByRole("button", { name: "Focus", exact: true }).click();
			const focusShare = page.getByRole("button", { name: /^Share\b/ });
			await focusShare.waitFor();
			assert.equal(await focusShare.count(), 1, `${label}: one Share in focus`);
			await focusShare.click();
			await page
				.getByRole("dialog")
				.getByRole("radiogroup", { name: "Who can open it" })
				.waitFor();
			assert.equal(await page.getByRole("dialog").count(), 1);
			await page.keyboard.press("Escape");
			await page.getByRole("dialog").waitFor({ state: "hidden" });
			await page
				.getByRole("button", { name: "Exit focus", exact: true })
				.click();
		}
		if (narrow) {
			const navigation = page.getByRole("button", { name: "Open navigation" });
			const drawer = page.getByRole("dialog", { name: "Navigation" });
			const panes = page.getByRole("group", { name: "Workspace pane" });
			const checkWidth = async (where: string) => {
				assert.deepEqual(
					await page.evaluate(() => [
						document.documentElement.scrollWidth,
						document.body.scrollWidth,
					]),
					[width, width],
					`${label}: no horizontal page scroll in ${where}`,
				);
			};
			const checkDrawer = async () => {
				await navigation.click();
				await drawer.waitFor();
				const box = await drawer.boundingBox();
				assert(
					box &&
						Math.abs(box.x) <= 1 &&
						box.width < width &&
						box.height === page.viewportSize()!.height,
					`${label}: navigation is a left drawer`,
				);
				await checkWidth("the open drawer");
			};
			const stage = page.locator(".canvas-stage");
			await stage.waitFor();
			assert.equal((await stage.boundingBox())?.width, width);
			await checkWidth("the open app");
			await checkDrawer();
			await page.keyboard.press("Escape");
			await drawer.waitFor({ state: "hidden" });
			await page.waitForFunction(
				() =>
					document.activeElement?.getAttribute("aria-label") ===
					"Open navigation",
			);

			await panes.getByRole("button", { name: "Chat" }).click();
			const chat = page.locator(".workspace-chat:visible");
			await chat.waitFor();
			assert.equal((await chat.boundingBox())?.width, width);
			assert.equal(await stage.isVisible(), false);
			await checkWidth("chat");
			await panes.getByRole("button", { name: "Files" }).click();
			await stage.waitFor();
			assert.equal(await chat.isVisible(), false);

			await page.goto(`${server.origin}${appPath.split("?")[0]}?pane=chat`);
			await page.locator(".workspace-chat-composer textarea").waitFor();
			await checkWidth("direct chat");
			await checkDrawer();
			await drawer
				.getByRole("link", { name: "Workspaces", exact: true })
				.click();
			await page.waitForURL((url) => url.pathname === "/workspaces");
			await drawer.waitFor({ state: "hidden" });
		}
		// Drop route handlers first: a request still in flight must not
		// reach route.fetch() after the context is gone.
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await context.close();
		console.log(`workspace nav ${label}: ok`);
	}
} finally {
	await browser.close();
	await server.stop();
}
