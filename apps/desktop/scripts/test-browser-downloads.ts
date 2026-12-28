// Run with bun run test:browser on a Mac or on Linux. Every page, file and Tedix reply is a local fixture.
import { type TestTab, tabsOf } from "./browser-test-tabs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, WebContentsView } from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { startDesktopBrowser } from "../src/desktop-browser";

const SITE = "https://site.fixture.invalid";
const OS = "https://studio.os.tedix.dev";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const FILE = "22222222-2222-4222-8222-222222222222";
const links = {
	Report: "/files/report.pdf?token=secret",
	Installer: "/files/setup.dmg",
	Disguised: "/files/disguised.pdf",
	Huge: "/files/huge.zip",
	Slow: "/files/slow.csv",
	Moved: "/moved",
	Elsewhere: "https://other.fixture.invalid/files/report.pdf",
};
const site = `<!doctype html><title>Site</title><style>a{display:block}</style>${Object.entries(
	links,
)
	.map(([label, href]) => `<a id="${label}" href="${href}">${label}</a>`)
	.join(
		"",
	)}<button id="Made" onclick="const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['a,b']));a.download='made.csv';a.click()">Made</button>`;

async function test() {
	assert(resolve(homedir()).startsWith(resolve(tmpdir()) + "/browser-test."));
	const folder = join(homedir(), "Downloads");
	mkdirSync(folder, { recursive: true });
	app.setPath("downloads", folder);
	// Chromium starts every download in a hidden file here, for a moment.
	/** The app removes a refused download's folder just after it answers. */
	const savedBecomes = async (files: string[]) => {
		for (let i = 0; i < 20 && saved().length !== files.length; i++)
			await new Promise((resolve) => setTimeout(resolve, 250));
		assert.deepEqual(saved(), files);
	};
	const saved = () =>
		readdirSync(folder).filter((name) => !name.startsWith("."));
	const temp = join(homedir(), "temp");
	mkdirSync(temp);
	app.setPath("temp", temp);

	type Asked = { path: string; body: string };
	const asked: Asked[] = [];
	let refuseUpload = false;
	const reply = (json: unknown, status = 200) =>
		Response.json({ json }, { status });
	async function tedix(request: Request) {
		const { pathname } = new URL(request.url);
		asked.push({ path: pathname, body: await request.text() });
		if (pathname.endsWith("/requestFileUpload")) {
			if (refuseUpload)
				return reply({ code: "FORBIDDEN", message: "No access here" }, 403);
			const { size } = JSON.parse(asked.at(-1)!.body).json;
			return reply({
				resourceId: FILE,
				partSize: 8,
				parts: Array.from({ length: Math.ceil(size / 8) }, (_, index) => ({
					partNumber: index + 1,
					url: `https://api.fixture.invalid/workspace-file-uploads/${index + 1}?sig=s`,
					size: Math.min(8, size - index * 8),
				})),
			});
		}
		if (pathname.endsWith("/confirmFileUpload"))
			return reply({ outputId: FILE });
		return Response.json({
			partNumber: Number(pathname.split("/").at(-1)),
			etag: "e",
		});
	}
	const file = (body: BodyInit, headers = {}) =>
		new Response(body, {
			headers: { "Content-Disposition": "attachment", ...headers },
		});
	app.on("session-created", (session) => {
		session.protocol.handle("https", async (request) => {
			const { origin, pathname } = new URL(request.url);
			if (origin === OS && pathname.startsWith("/api/")) return tedix(request);
			switch (pathname) {
				case "/files/report.pdf":
					return file("%PDF-1.7 fixture", {
						"Content-Type": "application/pdf",
					});
				case "/files/setup.dmg":
					return file("fixture");
				case "/files/disguised.pdf":
					return file(Buffer.from("cffaedfe0c000001", "hex"));
				case "/files/huge.zip":
					return file("x", { "Content-Length": String(300 * 1024 * 1024) });
				case "/files/slow.csv":
					return file(
						new ReadableStream({
							start: (stream) => stream.enqueue(new TextEncoder().encode("a,")),
						}),
					);
				case "/moved":
					return Response.redirect(links.Elsewhere, 302);
			}
			return new Response(site, { headers: { "Content-Type": "text/html" } });
		});
	});
	const questions: string[] = [];
	dialog.showMessageBox = async (...args: unknown[]) => {
		questions.push((args.at(-1) as Electron.MessageBoxOptions).detail!);
		return { response: 1, checkboxChecked: false };
	};
	const parent = new BrowserWindow({ width: 1100, height: 700, show: false });
	parent.showInactive();
	const os = new WebContentsView({ webPreferences: { partition: "test-os" } });
	parent.contentView.addChildView(os);
	os.setBounds({ x: 0, y: 0, width: 1100, height: 700 });
	await os.webContents.loadURL(`${OS}/chat`);
	const inOs = (code: string) => os.webContents.executeJavaScript(code);
	/** The marks the open chat leaves in the OS page. */
	const openChat = (chat: string | null, workspace: string | null) =>
		inOs(`{
			document.querySelectorAll(".mark").forEach((node) => node.remove());
			const mark = (name, value) => {
				const node = document.createElement("span");
				node.className = "mark";
				node.setAttribute("data-tedix-person-browser-" + name, value);
				document.body.append(node);
			};
			${workspace ? `mark("workspace", ${JSON.stringify(workspace)});` : ""}
			${chat ? `mark("chat", JSON.stringify({organization: "studio", chat: ${JSON.stringify(chat.repeat(64))}, tedi: {id: "tester", name: "Iris"}}));` : ""}
		}`);
	await inOs(`document.body.innerHTML = '<button data-tedix-person-browser-action="default" style="position:absolute;left:0;top:0;width:80px;height:30px">Open</button><div id="slot" style="position:absolute;left:400px;top:40px;width:640px;height:600px"></div>';
		new MutationObserver(() => {
			const {selected} = JSON.parse(document.documentElement.getAttribute("data-tedix-person-browser"));
			document.querySelector("#slot").setAttribute("data-tedix-person-browser-slot", selected);
		}).observe(document.documentElement, {attributeFilter: ["data-tedix-person-browser"]});`);
	startDesktopBrowser({ mainWindow: parent, os }, console.log);
	for (let i = 0; i < 100 && !desktopBrowserAvailable(); i++) await delay(20);
	const call = async (request: Record<string, string>, chat = "a") =>
		desktopBrowser("studio")(request, {
			requestedBy: { type: "tedi", id: "tester" },
			callId: "test",
			commandSession: chat.repeat(64),
		});
	async function until<T>(read: () => T | Promise<T>, what: string) {
		for (let i = 0; i < 150; i++) {
			const value = await read();
			if (value) return value;
			await delay(20);
		}
		assert.fail(`Did not happen: ${what}`);
	}

	/** A tab and its download row. */
	function tabOf(window: TestTab) {
		const chrome = window.webContents;
		const page = (window.contentView.children[0] as WebContentsView)
			.webContents;
		const read = (id: string) =>
			chrome.executeJavaScript(`(() => {
				const node = document.querySelector("#${id}");
				return node.checkVisibility() ? node.textContent : "";
			})()`) as Promise<string>;
		return {
			page,
			read,
			click: (id: string) =>
				chrome.executeJavaScript(`document.querySelector("#${id}").click()`),
			start: (label: string) =>
				page.executeJavaScript(`document.querySelector("#${label}").click()`),
			async says(pattern: RegExp) {
				let text = "";
				for (let i = 0; i < 150; i++) {
					text = await read("download-text");
					if (pattern.test(text)) return;
					await delay(20);
				}
				assert.fail(`The row says “${text}”, not ${pattern}`);
			},
		};
	}
	const waiting = () =>
		readdirSync(temp).filter((name) => /download/.test(name));

	await until(
		() =>
			inOs(
				'document.documentElement.hasAttribute("data-tedix-person-browser")',
			),
		"the OS page is read",
	);
	os.webContents.focus();
	// Chromium drops a click until the page has painted.
	for (let tries = 0; tries < 20 && !tabsOf(parent).length; tries++) {
		for (const type of ["mouseDown", "mouseUp"] as const)
			os.webContents.sendInputEvent({
				type,
				x: 20,
				y: 15,
				button: "left",
				clickCount: 1,
			});
		await delay(400);
	}
	const window = await until(() => tabsOf(parent)[0], "a tab opens");
	const tab = tabOf(window);
	await until(() => window.isVisible(), "the tab shows");
	await window.webContents.executeJavaScript(
		`document.querySelector("#address").value = "${SITE}/"; document.querySelector("#navigation").requestSubmit()`,
	);
	await until(() => tab.page.getTitle() === "Site", "the site loads");

	async function personSaves() {
		// Without an open workspace there is only Downloads.
		await tab.start("Report");
		await tab.says(/^report\.pdf · 1 KB$/);
		assert.equal(await tab.read("download-workspace"), "");
		assert.equal(asked.length, 0, "Nothing is saved before the person chooses");
		assert.deepEqual(saved(), []);
		assert.equal(waiting().length, 1);
		assert.equal(statSync(join(temp, waiting()[0]!)).mode & 0o077, 0);
		await tab.click("download-local");
		await tab.says(/^Saved report\.pdf in Downloads\.$/);
		const path = join(folder, "report.pdf");
		assert.equal(readFileSync(path, "utf8"), "%PDF-1.7 fixture");
		assert.equal(statSync(path).mode & 0o111, 0, "It cannot be run");
		if (process.platform === "darwin")
			assert.match(
				execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", path], {
					encoding: "utf8",
				}),
				/;Tedix;/,
			);
		await until(() => !waiting().length, "the temporary folder is removed");

		await openChat("a", WORKSPACE);
		await tab.start("Report");
		await until(
			() => tab.read("download-workspace"),
			"workspace Files is offered",
		);
		// The first choice does not work out, and the file is still there.
		refuseUpload = true;
		await tab.click("download-workspace");
		await tab.says(/^report\.pdf was not saved: No access here$/);
		refuseUpload = false;
		asked.length = 0;
		await tab.click("download-workspace");
		await tab.says(/^Saved report\.pdf in workspace Files\.$/);
		assert.deepEqual(JSON.parse(asked[0]!.body).json, {
			workspaceId: WORKSPACE,
			filename: "report.pdf",
			mimeType: "application/pdf",
			size: 16,
			source: { url: `${SITE}/files/report.pdf` },
		});
		assert.deepEqual(
			asked.slice(1, 3).map(({ path, body }) => [path, body]),
			[
				["/api/workspace-file-uploads/1", "%PDF-1.7"],
				["/api/workspace-file-uploads/2", " fixture"],
			],
		);
		assert.equal(JSON.parse(asked[3]!.body).json.document, true);
		await until(() => !waiting().length, "the temporary folder is removed");

		await tab.start("Report");
		await tab.says(/^report\.pdf · 1 KB$/);
		await tab.click("download-local");
		await tab.says(/^Saved report \(2\)\.pdf in Downloads\.$/);
		await tab.start("Made");
		await tab.says(/^made\.csv · 1 KB$/);
		await tab.click("download-cancel");
		await until(async () => !(await tab.read("download")), "the row goes");
		await tab.start("Slow");
		await tab.says(/^slow\.csv/);
		await tab.click("download-cancel");
		await until(() => !waiting().length, "a cancelled file is removed");
	}
	async function refusals() {
		const before = saved();
		asked.length = 0;
		await tab.start("Installer");
		await tab.says(/^setup\.dmg was not downloaded\. .*installers/);
		assert.equal(await tab.read("download-local"), "", "It cannot be saved");
		// It also shows while another file waits for a choice.
		await tab.start("Report");
		await tab.says(/^report\.pdf · 1 KB$/);
		await tab.start("Installer");
		await tab.says(/^setup\.dmg was not downloaded/);
		await tab.click("download-cancel");
		await tab.says(/^report\.pdf · 1 KB$/);
		await tab.click("download-cancel");
		await tab.start("Disguised");
		await tab.says(/^disguised\.pdf was not downloaded\. .*apps/);
		await tab.start("Huge");
		await tab.says(/^huge\.zip was not downloaded\. .*200 MB/);
		await savedBecomes(before);
		assert.equal(asked.length, 0);
		await until(() => !waiting().length, "the temporary folder is removed");
	}
	async function tediSaves() {
		await tab.click("offer");
		const id = await until(async () => {
			const { tabs } = JSON.parse(await call({ action: "list" }));
			return tabs[0]?.tab as string | undefined;
		}, "the tab is shared");
		assert.match(questions.at(-1)!, /Files of this chat's workspace/);
		const act = async (action: string, label: string) => {
			const { controls } = JSON.parse(
				await call({ action: "snapshot", tab: id }),
			);
			const { target } = controls.find(
				(control: { label: string }) => control.label === label,
			);
			return call({ action, tab: id, target });
		};
		const files = saved();
		asked.length = 0;
		assert.equal(
			await act("download", "Report"),
			`Saved report.pdf (1 KB) in this workspace's Files as ${FILE}. It came from ${SITE}/files/report.pdf.`,
		);
		assert.deepEqual(JSON.parse(asked[0]!.body).json.source, {
			url: `${SITE}/files/report.pdf`,
			tedi: "Iris",
		});
		assert.equal(JSON.parse(asked[0]!.body).json.workspaceId, WORKSPACE);
		assert.match(await act("download", "Made"), /^Saved made\.csv/);
		asked.length = 0;
		assert.match(await act("download", "Installer"), /installers or scripts/);
		assert.match(await act("download", "Disguised"), /installers or scripts/);
		assert.match(await act("download", "Huge"), /200 MB/);
		// A plain click saves nothing and says how to do it.
		// On a busy Mac the click can be answered before the download starts.
		const howTo = /use download with the target/;
		let told = await act("click", "Report");
		for (let i = 0; i < 20 && !howTo.test(told); i++) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			told = await call({ action: "snapshot", tab: id });
		}
		assert.match(told, howTo);
		assert.equal(asked.length, 0);
		await savedBecomes(files);
		for (const label of ["Elsewhere", "Moved"])
			assert.match(await act("download", label), /another site|outside/);
		assert.equal(asked.length, 0);
		// Stop ends a download on its way.
		const stopped = act("download", "Slow");
		await tab.says(/^Iris is saving slow\.csv in workspace Files/);
		assert.equal(waiting().length, 1);
		assert.equal(await tab.read("download-local"), "");
		await tab.click("stop");
		assert.match(await stopped, /ended your access/);
		await until(() => !waiting().length, "the temporary folder is removed");
		assert.equal(asked.length, 0);
	}
	/** In a tab a tedi opened, the chat must have been open here once. */
	async function tediTab() {
		const opened = async (chat: string) => {
			const { tab: id } = JSON.parse(
				await call({ action: "open", url: `${SITE}/` }, chat),
			);
			const { controls } = JSON.parse(
				await call({ action: "snapshot", tab: id }, chat),
			);
			const { target } = controls[0];
			const result = await call({ action: "download", tab: id, target }, chat);
			return { id, result };
		};
		asked.length = 0;
		const unknown = await opened("c");
		assert.match(unknown.result, /open this chat there/);
		assert.equal(asked.length, 0);
		await call({ action: "close", tab: unknown.id }, "c");
		assert.match((await opened("a")).result, /^Saved report\.pdf/);
		assert.equal(JSON.parse(asked[0]!.body).json.source.tedi, "The Tedi");
	}
	await personSaves();
	await refusals();
	await tediSaves();
	await tediTab();
	await until(() => readdirSync(folder).length === 2, "nothing else is left");
	assert.deepEqual(saved().sort(), ["report (2).pdf", "report.pdf"]);
	console.log("Browser downloads passed");
}
app
	.whenReady()
	.then(test)
	.then(
		() => app.quit(),
		(error) => {
			console.error(error);
			app.exit(1);
		},
	);
