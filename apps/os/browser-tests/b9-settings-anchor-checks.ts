import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

/*
 * Settings section rail checks against the real fixture app. They run as the
 * b9-settings-anchor-*.spec.ts files (part of `test:browser:settings`):
 * WebKit on a phone runs "routes" (account and tedi settings pages, the
 * settings sheet, history) and the phone "rail"; Chromium on a desktop runs
 * only the desktop table-of-contents "rail", whose markup and behaviour differ.
 */

export type Viewport = { width: number; height: number };
type Theme = "light" | "dark";

const SCENARIOS = {
	webkit: ["routes", "rail"],
	chromium: ["rail"],
} as const;
type Scenario = (typeof SCENARIOS)[keyof typeof SCENARIOS][number];

const railSelector = 'nav[aria-label="Organization settings sections"]';
const tocItemSelector = `${railSelector} a[data-kumo-component="TableOfContents"][data-kumo-part="item"]`;
async function geometry(page: Page) {
	return page.evaluate(
		({ selector, tocSelector }) => {
			const rail = document.querySelector<HTMLElement>(selector);
			const root =
				rail?.closest<HTMLElement>('[data-slot="page"]') ??
				document.querySelector<HTMLElement>(
					'.route-content [data-slot="page"]',
				);
			if (!root) throw new Error("Real app Page scroll root missing");
			const rect = (element: Element) => {
				const r = element.getBoundingClientRect();
				return {
					left: r.left,
					right: r.right,
					top: r.top,
					bottom: r.bottom,
					width: r.width,
					height: r.height,
				};
			};
			const viewport = rail?.firstElementChild as HTMLElement | undefined;
			const settings = document.querySelector(
				'nav[aria-label="Settings sections"]',
			);
			const activeSettings = settings?.querySelector("[data-settings-active]");
			return {
				path: location.pathname,
				hash: location.hash,
				width: innerWidth,
				height: innerHeight,
				theme: document.documentElement.dataset.mode,
				windowY: scrollY,
				documentWidth: document.documentElement.scrollWidth,
				root: {
					...rect(root),
					scrollTop: root.scrollTop,
					clientHeight: root.clientHeight,
					scrollHeight: root.scrollHeight,
					clientWidth: root.clientWidth,
					scrollWidth: root.scrollWidth,
				},
				rail: rail && rect(rail),
				viewport: viewport && {
					...rect(viewport),
					scrollLeft: viewport.scrollLeft,
					clientWidth: viewport.clientWidth,
					scrollWidth: viewport.scrollWidth,
				},
				links: Array.from(
					rail?.querySelectorAll<HTMLAnchorElement>("a[data-section-target]") ??
						[],
					(link) => ({
						...rect(link),
						href: link.getAttribute("href"),
						id: link.dataset.sectionTarget,
						current: link.getAttribute("aria-current"),
						target: !!document.getElementById(link.dataset.sectionTarget!),
					}),
				),
				tocItems: Array.from(
					document.querySelectorAll<HTMLAnchorElement>(tocSelector),
					(link) => {
						const href = link.getAttribute("href") ?? "";
						const id = href.startsWith("#") ? href.slice(1) : "";
						return {
							...rect(link),
							href,
							id,
							current: link.getAttribute("aria-current"),
							target: !!document.getElementById(id),
						};
					},
				),
				settings: settings && rect(settings),
				activeSettings: activeSettings && rect(activeSettings),
				sectionRails: document.querySelectorAll("a[data-section-target]")
					.length,
			};
		},
		{ selector: railSelector, tocSelector: tocItemSelector },
	);
}

async function currentIs(page: Page, id: string, phone: boolean) {
	await page.waitForFunction(
		({ selector, tocSelector, id, phone }) => {
			if (phone) {
				const current = document.querySelectorAll(
					`${selector} a[aria-current="location"]`,
				);
				return (
					current.length === 1 &&
					(current[0] as HTMLElement).dataset.sectionTarget === id
				);
			}
			const current = document.querySelectorAll(
				`${tocSelector}[aria-current="true"]`,
			);
			return (
				current.length === 1 &&
				(current[0] as HTMLAnchorElement).getAttribute("href") === `#${id}`
			);
		},
		{ selector: railSelector, tocSelector: tocItemSelector, id, phone },
	);
}

async function setHash(page: Page, id: string, phone: boolean) {
	await page.evaluate((id) => {
		location.hash = id;
	}, id);
	await page.waitForURL((url) => url.hash === `#${id}`);
	await currentIs(page, id, phone);
}

async function atTarget(page: Page, id: string) {
	await page.waitForFunction(
		({ selector, id }) => {
			const rail = document.querySelector(selector)!;
			const root = rail.closest<HTMLElement>('[data-slot="page"]')!;
			const target = document.getElementById(id)!;
			const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
			const remaining = root.scrollHeight - root.clientHeight - root.scrollTop;
			const delta =
				target.getBoundingClientRect().top - root.getBoundingClientRect().top;
			return (
				root.scrollTop > 0 && (Math.abs(delta - margin) <= 3 || remaining <= 12)
			);
		},
		{ selector: railSelector, id },
	);
}

async function assertRail(page: Page, phone: boolean) {
	const state = await geometry(page);
	if (phone) {
		assert.equal(
			state.links.filter((link) => link.current === "location").length,
			1,
			JSON.stringify(state),
		);
		assert(state.links.length >= 4);
		for (const link of state.links) {
			assert.equal(link.href, `#${link.id}`);
			assert(link.target, `Missing anchor target ${link.id}`);
			assert(link.height >= 44, `Phone anchor target: ${JSON.stringify(link)}`);
		}
		assert(state.viewport && state.rail);
		assert(
			state.viewport.left >= -1 && state.viewport.right <= state.width + 1,
			JSON.stringify(state),
		);
		assert(
			state.viewport.scrollWidth > state.viewport.clientWidth,
			"Phone rail must exercise overflow",
		);
	} else {
		assert.equal(
			state.tocItems.filter((item) => item.current === "true").length,
			1,
			JSON.stringify(state),
		);
		assert(state.tocItems.length >= 4);
		for (const item of state.tocItems) {
			assert.equal(item.href, `#${item.id}`);
			assert(item.target, `Missing anchor target ${item.id}`);
			assert(
				item.height > 0,
				`Desktop ToC item must be visible: ${JSON.stringify(item)}`,
			);
		}
	}
	assert(state.documentWidth <= state.width + 1, JSON.stringify(state));
	assert(
		state.root.scrollWidth <= state.root.clientWidth + 1,
		JSON.stringify(state),
	);
	assert(
		state.settings && state.activeSettings,
		"Active settings navigation missing",
	);
	assert(
		state.activeSettings.left >= state.settings.left - 1 &&
			state.activeSettings.right <= state.settings.right + 1,
		JSON.stringify(state),
	);
	assert(
		state.activeSettings.top >= state.settings.top - 1 &&
			state.activeSettings.bottom <= state.settings.bottom + 1,
		JSON.stringify(state),
	);
	return state;
}

async function keyboardRail(page: Page) {
	const links = page.locator(`${railSelector} a[data-section-target]`);
	await links.first().focus();
	for (let index = 1; index < (await links.count()); index++) {
		// WebKit's default keyboard mode includes links with Option+Tab.
		await page.keyboard.press("Alt+Tab");
		assert(
			await links
				.nth(index)
				.evaluate((link) => link === document.activeElement),
			`Tab skipped anchor ${index}`,
		);
		const focus = await links.nth(index).evaluate((link) => {
			const r = link.getBoundingClientRect();
			const viewport =
				link.parentElement!.parentElement!.getBoundingClientRect();
			const style = getComputedStyle(link);
			return {
				visible: r.left >= viewport.left - 1 && r.right <= viewport.right + 1,
				focusVisible: link.matches(":focus-visible"),
				ring: style.boxShadow,
				outline: style.outlineStyle,
			};
		});
		assert(focus.visible && focus.focusVisible, JSON.stringify(focus));
		assert(
			focus.ring !== "none" || focus.outline !== "none",
			JSON.stringify(focus),
		);
	}
	const lastId = await links.last().getAttribute("data-section-target");
	await page.keyboard.press("Enter");
	await page.waitForURL((url) => url.hash === `#${lastId}`);
	await currentIs(page, lastId!, true);
	await atTarget(page, lastId!);
}

/**
 * Runs every rail scenario for one engine, viewport and theme. Screenshots and
 * `results.json` go under `SETTINGS_ANCHOR_EVIDENCE_DIR` (default
 * /tmp/tedix-settings-anchor-webkit) in a folder named after the run.
 */
export async function runSettingsAnchor(
	engineName: keyof typeof SCENARIOS,
	viewport: Viewport,
	theme: Theme,
) {
	const engine = engineName === "webkit" ? webkit : chromium;
	const scenarios: readonly Scenario[] = SCENARIOS[engineName];
	const evidence = `${
		process.env.SETTINGS_ANCHOR_EVIDENCE_DIR ??
		"/tmp/tedix-settings-anchor-webkit"
	}/${engineName}-${viewport.width}x${viewport.height}-${theme}`;
	await mkdir(evidence, { recursive: true });
	const server = await startFixtureServer("/admin/organization");
	const { origin } = server;
	const results: Array<Record<string, unknown>> = [];
	let browser: Browser | undefined;
	let failures = 0;
	try {
		browser = await engine.launch({ headless: true });
		for (const scenario of scenarios) {
			const phone = viewport.width < 600;
			const name = `${engine.name()}-${viewport.width}x${viewport.height}-${theme}-${scenario}`;
			const page = await browser.newPage({
				viewport,
				colorScheme: theme,
				isMobile: phone,
				hasTouch: phone,
				reducedMotion: "reduce",
			});
			const pageTimeoutMs = 12_000;
			page.setDefaultTimeout(pageTimeoutMs);
			const consoleEntries: string[] = [];
			const requests: string[] = [];
			page.on("console", (entry) =>
				consoleEntries.push(`${entry.type()}: ${entry.text()}`),
			);
			page.on("pageerror", (error) =>
				consoleEntries.push(`pageerror: ${error.message}`),
			);
			let release = () => {};
			const delayed = new Promise<void>((resolve) => {
				release = resolve;
			});
			let readStarted = false;
			let readFinished = false;
			const heldRead = Promise.withResolvers<{ error: unknown } | undefined>();
			const waitForHeldRead = async () => {
				let readinessDeadline: ReturnType<typeof setTimeout> | undefined;
				try {
					const heldReadError = await Promise.race([
						heldRead.promise,
						new Promise<never>((_, reject) => {
							readinessDeadline = setTimeout(
								() =>
									reject(new Error("Held settings chunk read did not start")),
								pageTimeoutMs,
							);
						}),
					]);
					if (heldReadError) throw heldReadError.error;
				} finally {
					clearTimeout(readinessDeadline);
				}
			};
			// Loader-prefetched API reads block the rail mount. Delay the real
			// lazy section's local GET instead, preserving its Suspense boundary.
			await page.route("**/*", async (route) => {
				const url = new URL(route.request().url());
				if (url.origin !== origin) return route.abort("blockedbyclient");
				requests.push(url.pathname);
				if (url.pathname.endsWith("/userSettings/getPreferences")) {
					const response = await route.fetch();
					const body = await response.json();
					body.json.preferences.theme = theme;
					return route.fulfill({ response, json: body });
				}
				if (
					(scenario === "rail" &&
						url.pathname.endsWith("/organization-danger-zone.tsx")) ||
					(scenario === "routes" &&
						url.pathname.endsWith("/team_.$tediId.settings.tsx") &&
						url.searchParams.get("tsr-split") === "component")
				) {
					const response = await route.fetch().catch((error: unknown) => {
						heldRead.resolve({ error });
						return null;
					});
					if (!response) return route.abort("failed");
					readStarted = true;
					heldRead.resolve(undefined);
					await delayed;
					await route.fulfill({ response });
					readFinished = true;
					return;
				}
				return route.continue();
			});
			try {
				if (scenario === "routes") {
					for (const path of [
						"/account/settings",
						"/team/00000010-0000-4000-8000-000000000001/settings",
					]) {
						const account = path.startsWith("/account");
						if (account)
							await page.setViewportSize({
								...viewport,
								height: Math.min(viewport.height, 700),
							});
						await page.goto(
							`${origin}${account ? path : path.replace(/\/settings$/, "")}`,
							{
								waitUntil: "domcontentloaded",
							},
						);
						if (!account) {
							await page
								.locator('.route-content [data-slot="page"]')
								.getByRole("tablist", { name: "Tedi sections", exact: true })
								.getByRole("tab", { name: "Settings", exact: true })
								.click();
							await page
								.locator('.route-content [data-slot="page"] [aria-busy="true"]')
								.waitFor();
							await waitForHeldRead();
							assert(readStarted && !readFinished);
							assert.equal(
								await page.locator('.route-content [data-slot="page"]').count(),
								1,
								"Tedi settings must keep one page while its chunk is pending",
							);
							await page.screenshot({
								path: `${evidence}/${name}-tedi-pending.png`,
							});
							release();
						}
						const heading = page.getByRole("heading", {
							name: account ? "Preferences" : "Identity & personality",
							exact: true,
						});
						await heading.waitFor();
						if (!account) {
							assert(
								await page
									.getByLabel("Display name", { exact: true })
									.inputValue(),
							);
							assert(
								await page
									.getByLabel("Personality", { exact: true })
									.inputValue(),
							);
						}
						await page.waitForFunction(() => {
							const pages = document.querySelectorAll(
								'.route-content [data-slot="page"]',
							);
							return (
								pages.length === 1 &&
								!pages[0].matches('[aria-busy="true"]') &&
								!pages[0].querySelector('[aria-busy="true"]')
							);
						});
						await page.evaluate(() => document.fonts.ready);
						await heading.evaluate((element) =>
							element.scrollIntoView({
								block: "nearest",
								inline: "nearest",
							}),
						);
						const state = await geometry(page);
						assert.equal(state.theme, theme);
						assert(
							state.root.scrollHeight > state.root.clientHeight,
							JSON.stringify(state),
						);
						assert(
							state.documentWidth <= state.width + 1,
							JSON.stringify(state),
						);
						assert(
							state.root.scrollWidth <= state.root.clientWidth + 1,
							JSON.stringify(state),
						);
						results.push({ name, ...state });
						await page.screenshot({
							path: `${evidence}/${name}-${path.startsWith("/account") ? "account" : "tedi"}.png`,
						});
						if (account) await page.setViewportSize(viewport);
					}
					await page.goto(`${origin}/admin/organization`);
					const settings = page.getByRole("navigation", {
						name: "Settings sections",
						exact: true,
					});
					// Below md the settings sidebar is a sheet behind one menu row.
					const openSettings = async () => {
						if (viewport.width < 768)
							await page.locator("[data-settings-menu]").click();
						await settings.waitFor();
					};
					await openSettings();
					const accounts = settings.getByRole("link", {
						name: "My accounts",
						exact: true,
					});
					assert(await accounts.isVisible(), "My accounts must stay visible");
					await accounts.click();
					await page.waitForURL(
						(url) => url.pathname === "/account/connections",
					);
					await page
						.getByRole("heading", {
							name: "Accounts",
							level: 1,
							exact: true,
						})
						.waitFor();
					await page
						.getByRole("navigation", {
							name: "Account owners",
							exact: true,
						})
						.getByRole("link", { name: "Only you", exact: true })
						.and(page.locator('[aria-current="page"]'))
						.waitFor();
					await page.screenshot({
						path: `${evidence}/${name}-my-accounts.png`,
					});
					await page.goBack();
					await page.waitForURL(
						(url) => url.pathname === "/admin/organization",
					);
					await openSettings();
					await settings
						.getByRole("link", { name: "Activity log", exact: true })
						.click();
					await page.waitForURL((url) => url.pathname === "/audit");
					await page.goBack();
					await page.waitForURL(
						(url) => url.pathname === "/admin/organization",
					);
					await page
						.locator('nav[aria-label="Settings sections"]')
						.evaluate((nav) => {
							nav.closest('[data-sidebar="viewport"]')!.scrollTop = 0;
						});
					await page.goForward();
					await page.waitForURL((url) => url.pathname === "/audit");
					await page.waitForFunction(() => {
						const nav = document.querySelector(
							'nav[aria-label="Settings sections"]',
						)!;
						const link = nav.querySelector<HTMLAnchorElement>(
							"[data-settings-active]",
						)!;
						const r = link.getBoundingClientRect();
						const bounds = nav
							.closest('[data-sidebar="viewport"]')!
							.getBoundingClientRect();
						return (
							link.getAttribute("href") === "/audit" &&
							r.left >= bounds.left - 1 &&
							r.right <= bounds.right + 1 &&
							r.top >= bounds.top - 1 &&
							r.bottom <= bounds.bottom + 1
						);
					});
					results.push({ name, pathnameNavigation: await geometry(page) });
				} else {
					await page.goto(`${origin}/admin/organization`);
					await page.locator(railSelector).waitFor();
					await page
						.getByRole("heading", {
							name: "Organization profile",
							level: 2,
							exact: true,
						})
						.waitFor();
					await page.getByText("Plan features", { exact: true }).waitFor();
					await waitForHeldRead();
					assert(readStarted && !readFinished);
					await page.evaluate(() => document.fonts.ready);
					// Every rail link must have a mounted anchor target even while a lazy
					// section chunk (such as DangerZone) is still suspended.
					const pending = await assertRail(page, phone);
					release();
					await page.getByText("Danger zone", { exact: true }).waitFor();
					const state = await assertRail(page, phone);
					assert.equal(state.theme, theme);
					assert.equal(state.windowY, 0, JSON.stringify(state));
					results.push({ name, pending, initial: state });
					await setHash(page, "organization-appearance", phone);
					await atTarget(page, "organization-appearance");
					await setHash(page, "organization-billing", phone);
					await atTarget(page, "organization-billing");
					await page.goBack();
					await currentIs(page, "organization-appearance", phone);
					await atTarget(page, "organization-appearance");
					await page.goForward();
					await currentIs(page, "organization-billing", phone);
					await atTarget(page, "organization-billing");
					if (phone) {
						await keyboardRail(page);
					} else {
						await page
							.locator(
								`${tocItemSelector}[href="#organization-authentication"]`,
							)
							.click();
						await currentIs(page, "organization-authentication", false);
						await atTarget(page, "organization-authentication");
						await page
							.locator(`${tocItemSelector}[href="#organization-danger"]`)
							.click();
						await currentIs(page, "organization-danger", false);
						await atTarget(page, "organization-danger");
					}
					// Wait for Kumo's 150ms click-pin settle window before scrolling back to top.
					await page.waitForTimeout(250);
					await page.locator(railSelector).evaluate((rail) => {
						rail.closest<HTMLElement>('[data-slot="page"]')!.scrollTop = 0;
					});
					await currentIs(page, "organization-profile", phone);
					const top = await geometry(page);
					assert.equal(top.windowY, 0);
					results.push({ name, top });
				}
				console.log(`PASS ${name}`);
			} catch (error) {
				failures++;
				results.push({
					name,
					error: error instanceof Error ? error.stack : String(error),
					geometry: await geometry(page).catch(String),
				});
				console.error(`FAIL ${name}: ${error}`);
			} finally {
				release();
				const screenshot = await page.screenshot({
					path: `${evidence}/${name}.png`,
				});
				assert.equal(screenshot.toString("ascii", 1, 4), "PNG");
				assert.equal(screenshot.readUInt32BE(16), viewport.width);
				assert.equal(screenshot.readUInt32BE(20), viewport.height);
				results.push({
					name,
					consoleEntries,
					requests,
					readStarted,
					readFinished,
					isMobile: viewport.width < 600,
					hasTouch: viewport.width < 600,
					screenshot: {
						width: screenshot.readUInt32BE(16),
						height: screenshot.readUInt32BE(20),
					},
				});
				await writeFile(
					`${evidence}/results.json`,
					JSON.stringify(results, null, 2),
				);
				await page.close();
			}
		}
	} finally {
		await browser?.close();
		await server.stop();
	}
	assert.equal(
		failures,
		0,
		`${failures} settings checks failed; see ${evidence}/results.json`,
	);
}
