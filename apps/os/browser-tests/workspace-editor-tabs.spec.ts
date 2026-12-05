import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, request, webkit } from "playwright";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

const files = [
	{
		kind: "document",
		title: "Browser test doc",
		content: {
			kind: "document",
			blocks: [{ type: "paragraph", text: "Open document" }],
		},
		ready: ".tiptap",
	},
	{
		kind: "sheet",
		title: "Browser test sheet",
		content: { kind: "sheet", columns: ["Name"], rows: [["Open sheet"]] },
		ready: "td[data-row]",
	},
	{
		kind: "presentation",
		title: "Browser test slides",
		content: {
			kind: "presentation",
			slides: [{ title: "Open slides", bullets: [] }],
		},
		ready: ".slides-stage .slides-element",
	},
] as const;

const server = await startFixtureServer();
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
				reducedMotion: "reduce",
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
			const tabs = editors.map(({ title, gadget, ready }) => {
				const iframe = page.locator(
					`iframe[title=${JSON.stringify(gadget.name)}]`,
				);
				const editor = iframe
					.contentFrame()
					.frameLocator("iframe")
					.locator(ready)
					.first();
				const readyFrame = page
					.locator('[data-app-runtime-frame][data-content-ready="true"]')
					.filter({ has: iframe });
				return { title, iframe, editor, readyFrame };
			});
			for (const [index, { title, editor, readyFrame }] of tabs.entries()) {
				await list
					.getByRole("button", { name: new RegExp(`^${title}`) })
					.click();
				await readyFrame.waitFor({ timeout: 60_000 });
				await editor.waitFor({ timeout: 60_000 });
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
			const closed = tabs[0]!;
			await page
				.getByRole("button", { name: new RegExp(`^Close ${closed.title}`) })
				.click();
			await closed.iframe.waitFor({ state: "detached" });
			console.log(
				`${engine.name()}: Doc, Sheet and Slides each read once and keep their frame on tab switch`,
			);
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.stop();
}
