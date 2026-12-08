import assert from "node:assert/strict";
import { runShellSpec } from "./shell-harness";
import { assertLeanTopbar } from "./topbar-checks";

// Journey: a person moves around the OS shell. Resource pages show a breadcrumb
// whose parent link navigates without a reload (phones keep the last two crumbs
// and a tooltip for a truncated title); the sidebar lists the nine sections and
// opens the Inbox; the account menu opens Billing and the settings rail walks
// each settings page with its title, then Leave settings returns to Team. Runs
// at 1280px and on a 390px phone (settings rail as a sheet, 44px rows), then
// checks the lean topbar in WebKit.

await runShellSpec(
	async ({
		origin,
		evidenceDir,
		newPage,
		rail,
		stateIs,
		capture,
		pageErrors,
	}) => {
		// Breadcrumbs: titles, parent links without reloads, phone truncation.
		for (const [width, theme] of [
			[1280, "light"],
			[390, "dark"],
		] as const) {
			const page = await newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
			});
			await page.addInitScript(
				(value) => localStorage.setItem("tedix-os-theme", value),
				theme,
			);
			const longTitle =
				"Booth video 1 script and storyboard — production notes and scene-by-scene direction";
			await page.route(
				"**/api/rpc/osWorkspaces/outputs/get**",
				async (route) => {
					const response = await route.fetch();
					const body = await response.json();
					body.json.output.title = longTitle;
					// An output in an active workspace opens in its gadget; outside
					// one it stays on this page with its breadcrumb.
					body.json.output.workspaceId = null;
					await route.fulfill({ response, json: body });
				},
			);
			for (const [name, path, parent, expected] of [
				[
					"outputs",
					"/outputs/00000040-0000-4000-8000-000000000001",
					"/outputs",
					longTitle,
				],
				[
					"skill",
					"/skills/00000020-0000-4000-8000-000000000001",
					"/skills",
					null,
				],
				["app", "/apps/00000080-0000-4000-8000-000000000001", "/apps", null],
				// Settings pages name their section as a label, not a link.
				["billing", "/admin/billing", null, "Billing"],
				[
					"workspace",
					"/workspace/00000030-0000-4000-8000-000000000001",
					"/workspaces",
					null,
				],
			] as const) {
				if (width === 390 && name !== "outputs" && name !== "workspace")
					continue;
				await page.goto(`${origin}${path}`);
				if (width === 390 && name === "workspace") {
					await page.locator(".canvas-workspace-title h1").waitFor();
					assert.equal(
						await page.evaluate(
							() => document.documentElement.scrollWidth > innerWidth,
						),
						false,
						"Workspace header overflows phone",
					);
					await capture(page, `workspace-header-${width}-${theme}`);
					await page.evaluate(() => {
						document.documentElement.dataset.navigationProof = "same-document";
					});
					await page
						.getByRole("button", { name: "All workspaces", exact: true })
						.click();
					await page.waitForURL((url) => url.pathname === parent);
					assert.equal(
						await page.evaluate(
							() => document.documentElement.dataset.navigationProof,
						),
						"same-document",
						"Workspace back button reloaded document",
					);
					continue;
				}
				const trail = page.getByRole("navigation", {
					name: "breadcrumb",
					exact: true,
				});
				await trail.waitFor();
				const current = trail.locator('[aria-current="page"]:visible');
				if (expected)
					await page.waitForFunction(
						(value) =>
							Array.from(
								document.querySelectorAll(
									'nav[aria-label="breadcrumb"] [aria-current="page"]',
								),
							).some((node) => node.textContent === value),
						expected,
					);
				else {
					await page.waitForFunction(() =>
						Array.from(
							document.querySelectorAll(
								'nav[aria-label="breadcrumb"] [aria-current="page"]',
							),
						).some(
							(node) =>
								node.textContent &&
								node.textContent !== "Skill" &&
								node.textContent !== "App",
						),
					);
					assert.equal(
						(await current.textContent())?.trim(),
						(
							await page
								.getByRole("heading", { level: 1 })
								.first()
								.textContent()
						)?.trim(),
					);
				}
				if (parent)
					assert.equal(
						await trail.locator(`a[href="${parent}"]:visible`).count(),
						1,
					);
				else {
					assert.equal(await trail.locator("a:visible").count(), 0);
					assert.equal(
						(
							await page
								.getByLabel("Current route", { exact: true })
								.innerText()
						).replace(/\s+/g, " "),
						`Settings › ${expected}`,
					);
				}
				assert.equal(await trail.locator('a[href="#"]').count(), 0);
				if (width === 390) {
					assert.equal(
						(await trail.locator('[aria-current="page"]:visible').count()) +
							(await trail.locator("a:visible").count()),
						2,
					);
					assert.equal(
						await page.evaluate(
							() => document.documentElement.scrollWidth > innerWidth,
						),
						false,
						`${name} overflows phone`,
					);
				}
				if (name === "outputs" && width === 390) {
					const title = current.locator("[tabindex='0']");
					assert(
						await title.evaluate((node) => node.scrollWidth > node.clientWidth),
						"Long title was not truncated",
					);
					await title.focus();
					await page.getByRole("tooltip").waitFor();
					assert.equal(
						await page.getByRole("tooltip").textContent(),
						longTitle,
					);
					await page.keyboard.press("Escape");
					await title.evaluate((node) => (node as HTMLElement).blur());
				}
				await capture(page, `breadcrumbs-${name}-${width}-${theme}`);
				if (!parent) continue;
				await page.evaluate(
					() =>
						(document.documentElement.dataset.navigationProof =
							"same-document"),
				);
				await trail.locator(`a[href="${parent}"]:visible`).click();
				await page.waitForURL((url) => url.pathname === parent);
				assert.equal(
					await page.evaluate(
						() => document.documentElement.dataset.navigationProof,
					),
					"same-document",
					"Breadcrumb reloaded document",
				);
			}
			await page.unrouteAll({ behavior: "wait" });
			await page.close();
		}
		console.log(
			"PASS: resource titles, linked list ancestors, billing/workspace trails, truncation tooltip, phone last-two crumbs and client navigation; desktop light and phone dark",
		);
		{
			// The Inbox has its own sidebar item and page; the sample data has
			// no unread workspace notices.
			const page = await newPage({ viewport: { width: 1280, height: 900 } });
			await page.goto(`${origin}/team`);
			await rail(page)
				.getByRole("link", { name: "Inbox", exact: true })
				.click();
			await page.waitForURL((url) => url.pathname === "/inbox");
			await page
				.getByRole("heading", { name: "Inbox", exact: true, level: 1 })
				.waitFor();
			await page.getByText("No unread notices", { exact: true }).waitFor();
			assert.equal(
				await rail(page)
					.locator('a[href="/inbox"]')
					.getAttribute("data-active"),
				"true",
			);
			await page.close();
			console.log("PASS: the sidebar opens the Inbox and its empty state");
		}
		for (const [width, theme] of [
			[1280, "light"],
			[390, "dark"],
		] as const) {
			const page = await newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
			});
			await page.addInitScript(
				(value) => localStorage.setItem("tedix-os-theme", value),
				theme,
			);
			// Sidebar sections, account menu and the settings rail.
			await page.goto(`${origin}/team`);
			if (width === 390)
				await capture(page, `sidebar-collapsed-${width}-${theme}`);
			if (width === 390)
				await page
					.getByRole("button", { name: "Toggle navigation", exact: true })
					.click();
			const sidebar = rail(page);
			await sidebar.waitFor();
			await sidebar.getByText("36", { exact: true }).waitFor();
			assert.deepEqual(await sidebar.locator("a").allTextContents(), [
				"Home",
				"Inbox",
				"Work36",
				"Chat",
				"Workspaces",
				"Files",
				"Team",
				"Skills",
				"Brain",
				"Apps",
				"Connections",
				"Sites",
				"Computers",
				"Usage",
				"Settings",
			]);
			const team = sidebar.getByRole("link", { name: "Team", exact: true });
			assert.equal(await team.getAttribute("aria-current"), "page");
			const teamBounds = await team.boundingBox();
			assert(teamBounds);
			assert(width === 390 ? teamBounds.height >= 44 : teamBounds.height < 44);
			const pinned = sidebar.locator(
				'[data-sidebar="menu-sub"][aria-label="Pinned workspaces"]',
			);
			await pinned
				.getByRole("button", { name: "Reddit opportunities", exact: true })
				.waitFor();
			assert.deepEqual(
				await sidebar.locator('[data-sidebar="group-label"]').allTextContents(),
				["Your work", "Team", "Connect", "Manage"],
			);
			await sidebar
				.getByRole("button", { name: "Recent workspaces", exact: true })
				.waitFor();
			assert.equal(
				await sidebar.locator('[data-sidebar="footer"] a').count(),
				0,
			);
			await capture(page, `sidebar-expanded-${width}-${theme}`);
			if (width === 1280) {
				await page
					.getByRole("button", { name: "Collapse sidebar", exact: true })
					.click();
				await stateIs(page, "collapsed");
				await capture(page, `sidebar-collapsed-${width}-${theme}`);
			}
			await page
				.getByRole("button", { name: "Account menu", exact: true })
				.click();
			const menu = page.getByRole("menu");
			await menu.waitFor();
			const labels = await menu.getByRole("menuitem").allTextContents();
			assert(labels[0]?.startsWith("Usage"));
			assert.deepEqual(labels.slice(1), [
				"Billing",
				"Settings",
				"Personal settings",
				"Set up this computer",
				"Sign out",
			]);
			await capture(page, `avatar-menu-${width}-${theme}`);
			await page.evaluate(
				() =>
					(document.documentElement.dataset.navigationProof = "same-document"),
			);
			await menu
				.getByRole("menuitem", { name: "Billing", exact: true })
				.click();
			await page.waitForURL((url) => url.pathname === "/admin/billing");
			assert.equal(
				await page.evaluate(
					() => document.documentElement.dataset.navigationProof,
				),
				"same-document",
			);
			assert.equal(await page.locator('[aria-label="Start"]').count(), 0);
			await page.getByRole("button", { name: "Leave settings" }).waitFor();
			const settings = page.getByRole("navigation", {
				name: "Settings sections",
				exact: true,
			});
			// At 390 the settings sidebar is a sheet behind one menu row.
			const openSettings = async () => {
				const menu = page.locator(
					'[data-settings-menu][aria-expanded="false"]',
				);
				if (width === 390 && (await menu.count())) await menu.click();
				await settings.waitFor();
			};
			await openSettings();
			for (const label of [
				"Templates",
				"Website chat",
				"Activity log",
				"Usage",
				"Billing",
			])
				assert.equal(
					await settings
						.getByRole("link", { name: label, exact: true })
						.count(),
					1,
				);
			await capture(page, `settings-rail-${width}-${theme}`);
			await capture(page, `breadcrumb-${width}-${theme}`);
			for (const [label, path, heading] of [
				["Usage", "/usage", "Usage"],
				["Billing", "/admin/billing", "Billing"],
				["Templates", "/blueprints", "Templates"],
				["Website chat", "/widget", "Website chat"],
				["Activity log", "/audit", "Activity log"],
			]) {
				if (width === 390 && label !== "Usage") continue;
				await openSettings();
				await settings.getByRole("link", { name: label, exact: true }).click();
				await page.waitForURL((url) => url.pathname === path);
				await page
					.getByRole("heading", { name: heading, exact: true, level: 1 })
					.waitFor();
				// A closed sheet is aria-hidden, so read the row by its address.
				assert.equal(
					await page
						.locator(`nav[aria-label="Settings sections"] a[href="${path}"]`)
						.last()
						.getAttribute("aria-current"),
					"page",
				);
				await page.waitForFunction(
					(label) => document.title.includes(label),
					label,
				);
			}
			await page.getByRole("button", { name: "Leave settings" }).click();
			await page.waitForURL(
				(url) =>
					url.pathname === "/team" && url.searchParams.get("tab") === "tedis",
			);
			assert.equal(
				await page.evaluate(
					() => document.documentElement.dataset.navigationProof,
				),
				"same-document",
			);
			await page.close();
		}
		assert.deepEqual(
			pageErrors,
			[],
			"Shell pages must not raise browser errors",
		);
		await assertLeanTopbar(origin, evidenceDir);
		console.log(
			"PASS: intent-grouped sidebar links, avatar-only footer, account menu, settings rail, retained URLs and titles; desktop light and phone dark",
		);
	},
);
