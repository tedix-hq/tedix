// Run with bun run test:browser on a Mac. All pages and approvals are local fixtures.
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, screen, WebContentsView } from "electron";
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
			(request) =>
				new Response(
					`<title>${new URL(request.url).hostname}</title><body><button onclick="document.body.append(123)">Test</button><input type="text"><input type="password"></body>`,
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
	const agentSession = contents.session;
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
	state.settingsView.webContents.close();
	delete state.settingsView;
	await evaluate(`document.body.innerHTML = \`
		<button data-tedix-person-browser-action="default">Default</button>
		<button data-tedix-person-browser-action="private">Private</button>
		<div id="person-slot" style="position:absolute;left:300px;top:40px;width:280px;height:300px"></div>\`;
		const root = document.documentElement;
		const sync = () => {
			const {selected} = JSON.parse(root.getAttribute("data-tedix-person-browser"));
			document.querySelector("#person-slot").setAttribute("data-tedix-person-browser-slot", selected);
		};
		new MutationObserver(sync).observe(root, {attributeFilter: ["data-tedix-person-browser"]});
		sync();
	`);
	const metadata = () =>
		evaluate(
			'document.documentElement.getAttribute("data-tedix-person-browser")',
		);
	await evaluate('document.querySelector("button").click()');
	await delay(250);
	assert.equal(
		parent.getChildWindows().length,
		0,
		"A script click cannot open a person tab",
	);
	async function clickProfile(profile: string) {
		const { x, y } = await evaluate(`(() => {
			const rect = document.querySelector('[data-tedix-person-browser-action="${profile}"]').getBoundingClientRect();
			return { x: Math.round((rect.x + rect.width / 2) * 1.25), y: Math.round((rect.y + rect.height / 2) * 1.25) };
		})()`);
		parent.focus();
		os.webContents.focus();
		for (const type of ["mouseDown", "mouseUp"] as const)
			os.webContents.sendInputEvent({
				type,
				x,
				y,
				button: "left",
				clickCount: 1,
			});
	}
	async function enterAddress(window: BrowserWindow, url: string) {
		await window.webContents.executeJavaScript(`
			document.querySelector("#address").value = ${JSON.stringify(url)};
			document.querySelector("#navigation").requestSubmit();
		`);
	}
	const pageIn = (window: BrowserWindow) =>
		(window.contentView.children[0] as Electron.WebContentsView).webContents;
	await clickProfile("default");
	await waitFor(() =>
		parent.getChildWindows().some((window) => window.isVisible()),
	);
	const saved = parent.getChildWindows()[0]!;
	await enterAddress(
		saved,
		"https://first.fixture.invalid/private/path?fixture=secret",
	);
	await waitFor(async () =>
		(await metadata()).includes('"title":"first.fixture.invalid"'),
	);
	await pageIn(saved).executeJavaScript(
		"document.cookie='fixture=private-value'",
	);
	await enterAddress(saved, "file:///etc/hosts");
	await waitFor(() =>
		saved.webContents.executeJavaScript(
			'document.querySelector("#status").textContent === "Enter a valid HTTPS address."',
		),
	);
	assert.equal(
		pageIn(saved).getURL(),
		"https://first.fixture.invalid/private/path?fixture=secret",
	);
	await clickProfile("private");
	await waitFor(() =>
		parent
			.getChildWindows()
			.some((window) => window !== saved && window.isVisible()),
	);
	const privateWindow = parent
		.getChildWindows()
		.find((window) => window !== saved)!;
	await enterAddress(privateWindow, "https://first.fixture.invalid/");
	await waitFor(
		() => pageIn(privateWindow).getTitle() === "first.fixture.invalid",
	);
	assert.equal(
		await pageIn(privateWindow).executeJavaScript("document.cookie"),
		"",
	);
	await enterAddress(privateWindow, "https://second.fixture.invalid/");
	await waitFor(async () =>
		(await metadata()).includes('"title":"second.fixture.invalid"'),
	);
	const report = await metadata();
	assert.doesNotMatch(report, /secret|private-value|private\/path|Test/);
	assert.equal(JSON.parse(report).tabs.length, 2);
	assert.equal(await evaluate("typeof window.tedixShell"), "undefined");
	assert.notEqual(pageIn(saved).session, agentSession);
	assert(!saved.isVisible());
	for (const person of JSON.parse(report).tabs) {
		for (const action of ["snapshot", "close"])
			await assert.rejects(call({ action, tab: String(person.key) }));
	}
	assert(!privateWindow.isDestroyed());
	// A panel that runs past the window says so and still offers the page.
	await evaluate(`
		document.querySelector("#person-slot").style.width = "400px";
		document.body.insertAdjacentHTML("afterbegin", '<button data-tedix-person-browser-action="float:2">Open</button>');
	`);
	await waitFor(async () => JSON.parse(await metadata()).cramped === true);
	assert(!privateWindow.isVisible());
	parent.setBounds({ y: 0, height: 200 });
	await clickProfile("float:2");
	await waitFor(() => privateWindow.isVisible() && privateWindow.isResizable());
	assert(
		privateWindow.getBounds().y >=
			screen.getDisplayMatching(parent.getBounds()).workArea.y,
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
