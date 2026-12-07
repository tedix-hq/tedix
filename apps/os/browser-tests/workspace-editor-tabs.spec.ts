import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, request, webkit } from "playwright";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

// Journey: someone opens a Doc, Sheet and Slides from Files. Each editor shows
// its loading state without flashing a read-only preview. Switching back to an
// open tab reveals the mounted editor without loading it again.

const files = [
	{
		kind: "document",
		title: "Browser test doc",
		content: {
			kind: "document",
			blocks: [{ type: "paragraph", text: "Open document" }],
		},
		ready: ".tiptap",
		background: "body",
	},
	{
		kind: "sheet",
		title: "Browser test sheet",
		content: { kind: "sheet", columns: ["Name"], rows: [["Open sheet"]] },
		ready: "td[data-row]",
		background: ".sheet-app",
	},
	{
		kind: "presentation",
		title: "Browser test slides",
		content: {
			kind: "presentation",
			slides: [{ title: "Open slides", bullets: [] }],
		},
		ready: ".slides-stage .slides-element",
		background: ".slides-app",
	},
] as const;

const server = await startFixtureServer("/", { productionReact: true });
try {
	const api = await request.newContext({ baseURL: server.origin });
	const rpc = async (method: string, input: unknown) => {
		const response = await api.post(`/api/rpc/${method}`, {
			data: { json: input },
		});
		assert(response.ok(), `${method}: ${await response.text()}`);
		return (await response.json()).json;
	};
	const { workspace } = await rpc("osWorkspaces/workspaces/create", {
		name: "Open editor tabs",
		visibility: "private",
	});
	const editors = [];
	for (const file of files) {
		const { output } = await rpc("osWorkspaces/outputs/create", {
			workspaceId: workspace.id,
			kind: file.kind,
			title: file.title,
			content: file.content,
		});
		const gadget = await installFixtureEditor(
			rpc,
			workspace.id,
			output.id,
			file.kind,
		);
		editors.push({ ...file, gadget });
	}
	await api.dispose();

	for (const engine of [chromium, webkit, firefox]) {
		// macOS denies Firefox creating ~/Library/Application Support/Firefox
		// ("System Policy ... file-write-create"), which makes its headless start
		// exit with "Could not find profile folder". CoreFoundation resolves that
		// directory from CFFIXED_USER_HOME, so give Firefox a home of its own.
		// macOS locks the Library and Downloads folders it creates there, so reuse
		// one directory instead of removing a new one per run.
		const firefoxHome =
			engine === firefox && process.platform === "darwin"
				? join(tmpdir(), "pw-firefox-home")
				: undefined;
		if (firefoxHome) await mkdir(firefoxHome, { recursive: true });
		const browser = await engine.launch({
			headless: true,
			env: firefoxHome
				? { ...process.env, CFFIXED_USER_HOME: firefoxHome }
				: undefined,
		});
		try {
			const page = await browser.newPage({
				viewport: { width: 1280, height: 800 },
				colorScheme: "dark",
			});
			await page.addInitScript(() => {
				if (window !== window.top) return;
				localStorage.setItem("tedix-os-theme", "dark");
				// Pause the reveal after the file has loaded. A saved preview
				// would be able to paint while the host still waits for readiness.
				window.addEventListener(
					"message",
					(event) => {
						if (
							!event.isTrusted ||
							event.data?.method !== "tedix/call" ||
							event.data?.params?.method !== "app.ready"
						)
							return;
						const stage = document.getElementById("canvas-workpiece-panel");
						if (
							!stage ||
							![...stage.querySelectorAll("iframe")].some(
								(frame) => frame.contentWindow === event.source,
							)
						)
							return;
						event.stopImmediatePropagation();
						stage.setAttribute("data-test-editor-ready-held", "");
						window.addEventListener(
							"test-release-editor",
							() => {
								stage.removeAttribute("data-test-editor-ready-held");
								const { data, source, origin } = event;
								window.dispatchEvent(
									new MessageEvent("message", { data, source, origin }),
								);
							},
							{ once: true },
						);
					},
					{ capture: true },
				);
			});
			let reads = 0;
			page.on("request", (request) => {
				if (
					new URL(request.url()).pathname.endsWith("/osWorkspaces/outputs/get")
				)
					reads++;
			});
			await page.goto(`${server.origin}/workspace/${workspace.id}?pane=chat`);
			const list = page.getByRole("list", { name: "Files", exact: true });
			const stage = page.locator("#canvas-workpiece-panel");
			const openingEditor = stage.getByRole("status", {
				name: "Opening editor",
			});
			await stage.evaluate((node) => {
				// Check at paint time so a read-only view that disappears before
				// the editor is ready still counts as a flash.
				const sample = () => {
					const readViews = node.querySelectorAll(
						'.document-read-page, .sheet-read-page, .deck-read, [aria-label="Saved version while editor opens"]',
					);
					for (const view of readViews) {
						if (
							view.getClientRects().length > 0 &&
							getComputedStyle(view).visibility === "visible"
						) {
							node.setAttribute("data-test-read-only-flash", view.className);
							return;
						}
					}
					requestAnimationFrame(sample);
				};
				requestAnimationFrame(sample);
				document.addEventListener(
					"click",
					(event) => {
						const button = (event.target as Element).closest("button");
						if (!button?.closest('[aria-label="Files"]')) return;
						const selectedAt = event.timeStamp;
						node.removeAttribute("data-test-opening-ms");
						node.removeAttribute("data-test-opening-background");
						const recordFeedback = () => {
							const status = [
								...node.querySelectorAll(
									'[role="status"][aria-label="Opening editor"]',
								),
							].find((status) => {
								const rect = status
									.querySelector("svg")
									?.getBoundingClientRect();
								if (!rect?.width || !rect.height) return false;
								const hit = document.elementFromPoint(
									rect.x + rect.width / 2,
									rect.y + rect.height / 2,
								);
								if (!hit || !status.contains(hit)) return false;
								for (let at: Element | null = status; at; at = at.parentElement)
									if (Number(getComputedStyle(at).opacity) < 0.25) return false;
								return true;
							});
							if (status) {
								const feedbackMs = performance.now() - selectedAt;
								node.setAttribute(
									"data-test-opening-background",
									getComputedStyle(status.parentElement!).backgroundColor,
								);
								node.setAttribute("data-test-opening-ms", String(feedbackMs));
							} else if (performance.now() - selectedAt < 1_000) {
								requestAnimationFrame(recordFeedback);
							}
						};
						requestAnimationFrame(recordFeedback);
					},
					{ capture: true },
				);
			});
			const tabs = editors.map(({ title, gadget, ready, background }) => {
				const iframe = page.locator(
					`iframe[title=${JSON.stringify(gadget.name)}]`,
				);
				const frame = iframe.contentFrame().frameLocator("iframe");
				const host = stage
					.locator("[data-app-runtime-frame]")
					.filter({ has: iframe });
				return {
					title,
					iframe,
					editor: frame.locator(ready).first(),
					editorBackground: frame.locator(background),
					host,
				};
			});
			for (const [
				index,
				{ title, iframe, editor, editorBackground, host },
			] of tabs.entries()) {
				const loading = host.getByRole("status", { name: "Opening editor" });
				// Hold the code request so the renderer cannot mount an editor frame.
				const codePath = "**/api/rpc/osWorkspaces/gadgets/getCode";
				const codeGate = Promise.withResolvers<void>();
				await page.route(codePath, async (route) => {
					await codeGate.promise;
					await route.continue();
				});
				let feedbackMs: number;
				let earlyColor: string | null;
				try {
					await Promise.all([
						page.waitForRequest(codePath),
						list.getByRole("button", { name: new RegExp(`^${title}`) }).click(),
					]);
					await stage.locator("xpath=self::*[@data-test-opening-ms]").waitFor({
						timeout: 2_000,
					});
					feedbackMs = Number(await stage.getAttribute("data-test-opening-ms"));
					assert(
						feedbackMs <= 150,
						`${title}: feedback painted after ${feedbackMs.toFixed(1)} ms`,
					);
					assert.equal(await iframe.count(), 0, `${title}: no frame yet`);
					earlyColor = await stage.getAttribute("data-test-opening-background");
				} finally {
					codeGate.resolve();
					await page.unrouteAll({ behavior: "wait" });
				}
				await page
					.locator("#canvas-workpiece-panel[data-test-editor-ready-held]")
					.waitFor();
				await loading.waitFor();
				assert.equal(
					await iframe.isVisible(),
					false,
					`${title}: editor is hidden while loading`,
				);
				const previous = tabs[index - 1];
				if (previous)
					assert.equal(
						await previous.iframe.isVisible(),
						false,
						`${previous.title}: hidden while ${title} loads`,
					);
				const placeholderColor = await loading.evaluate(
					(node) => getComputedStyle(node.parentElement!).backgroundColor,
				);
				await page.evaluate(() =>
					window.dispatchEvent(new Event("test-release-editor")),
				);
				await editor.waitFor({ timeout: 60_000 });
				await loading.waitFor({ state: "detached" });
				assert.equal(await host.getAttribute("data-content-ready"), "true");
				assert.notEqual(
					placeholderColor,
					"rgba(0, 0, 0, 0)",
					`${title}: placeholder paints a background`,
				);
				assert.equal(
					placeholderColor,
					await editorBackground.evaluate(
						(node) => getComputedStyle(node).backgroundColor,
					),
					`${title}: placeholder matches the editor background`,
				);
				assert.equal(
					earlyColor,
					placeholderColor,
					`${title}: same background before the frame`,
				);
				console.log(
					`${engine.name()}: ${title} showed pre-frame feedback in ${feedbackMs.toFixed(1)} ms`,
				);
				assert.equal(
					reads,
					index + 1,
					`${title}: exactly one file read on open`,
				);
				await editor.evaluate((node, name) => {
					node.ownerDocument.documentElement.dataset.openEditor = name;
				}, title);
			}
			for (const { title, iframe, editor } of tabs) {
				const tab = page.getByRole("tab", { name: new RegExp(`^${title}`) });
				assert.equal(
					await iframe.isVisible(),
					false,
					`${title}: hidden before selection`,
				);
				await tab.click();
				assert.equal(await tab.getAttribute("aria-selected"), "true");
				assert(await editor.isVisible(), `${title}: editor is already visible`);
				assert.equal(
					await openingEditor.count(),
					0,
					`${title}: no loader on tab switch`,
				);
				assert.equal(
					await editor.evaluate(
						(node) => node.ownerDocument.documentElement.dataset.openEditor,
					),
					title,
					`${title}: the original iframe document survived`,
				);
			}
			assert.equal(
				reads,
				tabs.length,
				"Switching tabs did not reread any file",
			);
			assert.equal(
				await stage.getAttribute("data-test-read-only-flash"),
				null,
				"No read-only view appeared while opening or switching files",
			);
			const closed = tabs[0]!;
			await page
				.getByRole("button", { name: new RegExp(`^Close ${closed.title}`) })
				.click();
			await closed.iframe.waitFor({ state: "detached" });
			console.log(
				`${engine.name()}: Doc, Sheet and Slides open on matching backgrounds without a read-only flash and keep their frame on tab switch`,
			);
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.stop();
}
