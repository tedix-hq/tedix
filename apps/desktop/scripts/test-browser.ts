// Run with bun run test:browser on a Mac. All pages and approvals are local fixtures.
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog } from "electron";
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
	startDesktopBrowser(() => parent, console.log);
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
	await call({ action: "close", tab: second.tab });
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
