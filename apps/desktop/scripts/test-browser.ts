// Run with bun run test:browser on a Mac. All pages and approvals are local fixtures.
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, WebContentsView } from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { startDesktopBrowser } from "../src/desktop-browser";
import { machineGrantCovers } from "@tedix/api-contract/schemas/machine-grants";

async function test() {
	assert(resolve(homedir()).startsWith(resolve(tmpdir()) + "/browser-test."));
	assert(
		!machineGrantCovers(
			{ tool: "write_tools", folder: null, command: null },
			"browser_tab",
			{},
		),
	);
	const parent = new BrowserWindow({ width: 800, height: 600 });
	app.on("session-created", (session) => {
		session.protocol.handle(
			"https",
			() =>
				new Response(
					'<body><button onclick="document.body.append(123)">Test</button><input type="text"><input type="password"></body>',
					{ headers: { "Content-Type": "text/html" } },
				),
		);
	});
	let allow = false;
	dialog.showMessageBox = async () => ({
		response: allow ? 1 : 0,
		checkboxChecked: false,
	});
	const os = new WebContentsView({
		webPreferences: { partition: "fixture-os" },
	});
	parent.contentView.addChildView(os);
	os.setBounds({ x: 10, y: 30, width: 780, height: 500 });
	await os.webContents.loadURL("https://fixture.os.tedix.dev/chat");
	os.webContents.setZoomFactor(1.25);
	const evaluate = (code: string) => os.webContents.executeJavaScript(code);
	await evaluate(
		`document.body.innerHTML='<div data-tedix-desktop-browser-slot style="position:absolute;left:300px;top:40px;width:280px;height:300px"></div>'`,
	);
	const state: Parameters<typeof startDesktopBrowser>[0] = {
		mainWindow: parent,
		os,
	};
	startDesktopBrowser(state, console.log);
	for (let i = 0; i < 100 && !desktopBrowserAvailable(); i++) await delay(20);
	const call = (
		request: Record<string, string>,
		id = "tester",
		org = "studio",
		chat = "a".repeat(64),
	) =>
		desktopBrowser(org)(request, {
			requestedBy: { type: "tedi", id },
			callId: "test",
			commandSession: chat,
		});
	const open = { action: "open", url: "https://fixture.invalid/" };
	assert.match(await call(open), /declined/);
	await assert.rejects(call({ ...open, url: "file:///etc/hosts" }));
	allow = true;
	const { tab } = JSON.parse(await call(open));
	const first = parent.getChildWindows()[0]!;
	async function waitFor(check: () => boolean | Promise<boolean>) {
		for (let i = 0; i < 100; i++) {
			if (await check()) return;
			await delay(20);
		}
		assert.fail(
			"Browser layout did not settle: " +
				JSON.stringify(first.isDestroyed() ? null : first.getBounds()),
		);
	}
	await waitFor(() => first.getBounds().width === 350);
	const area = parent.getContentBounds();
	assert.deepEqual(first.getBounds(), {
		x: area.x + 385,
		y: area.y + 80,
		width: 350,
		height: 375,
	});
	assert(!first.isResizable());
	assert(
		await evaluate(
			'document.documentElement.hasAttribute("data-tedix-desktop-browser")',
		),
	);
	await evaluate('document.querySelector("div").style.width="250px"');
	await waitFor(() => first.getBounds().width === 313);
	await evaluate('document.querySelector("div").hidden=true');
	await waitFor(() => first.isResizable() && first.getBounds().width === 560);
	const guest = first.contentView.children[0] as Electron.WebContentsView;
	assert.notEqual(guest.webContents.session, parent.webContents.session);
	await guest.webContents.executeJavaScript(
		"document.cookie='fixture=1';localStorage.fixture='one'",
	);
	const second = JSON.parse(await call(open));
	const other = parent.getChildWindows().find((w) => w !== first)!.contentView
		.children[0] as Electron.WebContentsView;
	assert.equal(
		await other.webContents.executeJavaScript(
			"document.cookie+String(localStorage.fixture)",
		),
		"undefined",
	);
	const snapshot = { action: "snapshot", tab };
	await assert.rejects(call(snapshot, "someone"));
	await assert.rejects(call(snapshot, "tester", "studio", "b".repeat(64)));
	await assert.rejects(call(snapshot, "tester", "other"));
	const controls = JSON.parse(await call(snapshot)).controls;
	assert.equal(controls.length, 2);
	assert.equal(
		await call({
			action: "type",
			tab,
			target: controls[1].target,
			text: "hello",
		}),
		"Typed",
	);
	assert.equal(
		await guest.webContents.executeJavaScript(
			"document.querySelector('input').value",
		),
		"hello",
	);
	const click = {
		action: "click",
		tab,
		target: JSON.parse(await call(snapshot)).controls[0].target,
	};
	await call({ action: "handoff", tab });
	assert.match(await call(click), /Paused/);
	assert.match(await call(snapshot), /Paused/);
	await first.webContents.executeJavaScript(
		"document.querySelector('#control').click()",
	);
	await delay(100);
	assert.match(await call(click), /fresh snapshot/);
	assert.equal(
		await call({
			...click,
			target: JSON.parse(await call(snapshot)).controls[0].target,
		}),
		"Clicked",
	);
	assert.match(await call(snapshot), /123/);
	const contents = guest.webContents;
	await call({ action: "close", tab });
	await assert.rejects(call(snapshot));
	assert(contents.isDestroyed());
	state.settingsView = new WebContentsView();
	await call({ action: "close", tab: second.tab });
	await waitFor(() =>
		evaluate(
			'!document.documentElement.hasAttribute("data-tedix-desktop-browser")',
		),
	);
	console.log("Browser integration passed");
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
