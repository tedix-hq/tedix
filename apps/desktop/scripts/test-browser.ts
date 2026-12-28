// Run with bun run test:browser on a Mac or on Linux. All pages and approvals are local fixtures.
import { type TestTab, tabsOf } from "./browser-test-tabs";
import { captureDockSlot, dockColors } from "./browser-test-wayland";
import {
	browserPermissions,
	browserPerson,
} from "../src/desktop-browser-permissions";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	app,
	BaseWindow,
	BrowserWindow,
	clipboard,
	dialog,
	Menu,
	nativeImage,
	nativeTheme,
	screen,
	WebContentsView,
} from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { browserTabViews } from "../src/browser-surface";
import { computer } from "../src/computer";
import { startDesktopBrowser } from "../src/desktop-browser";
import { registerDesktopIpc } from "../src/desktop-ipc";
import {
	fromLocalPage,
	localPagePreferences,
} from "../src/desktop-window-preload";
import { windowState } from "../src/desktop-window-state";
import { createDesktopWindows } from "../src/desktop-windows";
import { holdDebugger, releaseDebugger } from "../src/page-debugger";
import { machineGrantCovers } from "@tedix/api-contract/schemas/machine-grants";
import { takeStill } from "@tedix/api-contract/utils/browser-ask";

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
		session.protocol.handle("https", (request) => {
			const to = new URL(request.url).searchParams.get("to");
			if (new URL(request.url).pathname === "/broken")
				return new Response("private-body", { status: 503 });
			if (to && request.url.includes("/redirect"))
				return new Response(null, { status: 302, headers: { Location: to } });
			if (request.url.endsWith("/icon.png"))
				return new Response(
					new Uint8Array(
						nativeImage
							.createFromBitmap(Buffer.alloc(16 * 16 * 4, 200), {
								width: 16,
								height: 16,
							})
							.toPNG(),
					),
					{ headers: { "Content-Type": "image/png" } },
				);
			return new Response(
				`<title>${new URL(request.url).hostname}</title><link rel="icon" href="/icon.png"><meta name="viewport" content="width=device-width"><body><button onclick="document.body.append(123)">Test</button><input type="text"><input type="password">${to ? `<script>location.href=${JSON.stringify(to)}</script>` : ""}</body>`,
				{ headers: { "Content-Type": "text/html" } },
			);
		});
	});
	let allow = false;
	let remember = false;
	const asked: string[] = [];
	dialog.showMessageBox = async (...args: unknown[]) => {
		const { message, detail } = args.at(-1) as Electron.MessageBoxOptions;
		asked.push(`${message}\n${detail}`);
		if (remember)
			assert.match(
				(args.at(-1) as Electron.MessageBoxOptions).buttons?.[2] ?? "",
				/Always allow Iris on https:\/\/first.fixture.invalid/,
			);
		return { response: remember ? 2 : allow ? 1 : 0, checkboxChecked: false };
	};
	const os = new WebContentsView({
		webPreferences: { partition: "fixture-os" },
	});
	parent.contentView.addChildView(os);
	os.setBounds({ x: 10, y: 30, width: 780, height: 500 });
	await os.webContents.loadURL("https://fixture.os.tedix.dev/chat");
	os.webContents.setZoomFactor(1.25);
	const evaluate = (code: string) => os.webContents.executeJavaScript(code);
	await evaluate(
		`document.body.innerHTML='<div data-tedix-desktop-browser-slot style="position:absolute;left:300px;top:40px;width:280px;height:300px;background:${dockColors.slot}"></div>';
		document.documentElement.style.background = "${dockColors.surround}";`,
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
	assert.match(asked.at(-1)!, /“tester” in “studio”.*cannot verify that name/);
	await assert.rejects(call({ ...open, url: "file:///etc/hosts" }));
	allow = true;
	// In Tedix itself a tedi could approve its own requests.
	const refused = /^Tedix pages cannot be opened/;
	const questionsBefore = asked.length;
	const tedixPages = [
		"https://os.tedix.dev/work",
		"https://studio.os.tedix.dev/work",
		"https://STUDIO.os.tedix.dev.:8443/work",
		"https://auth.tedix.dev/login",
	];
	for (const url of tedixPages)
		assert.match(await call({ ...open, url }), refused);
	assert.equal(asked.length, questionsBefore, "A Tedix page asks nobody");
	const leadingTo = (path: string, url: string) =>
		call({
			...open,
			url: `https://fixture.invalid/${path}?to=${encodeURIComponent(url)}`,
		});
	for (const url of tedixPages)
		assert.match(await leadingTo("redirect", url), refused);
	// A page's own script can redirect just after the tab opened.
	const scripted = await leadingTo("script", tedixPages[1]!);
	if (!refused.test(scripted)) {
		const { tab } = JSON.parse(scripted);
		await delay(200);
		assert.match(await call({ action: "snapshot", tab }), refused);
		assert.match(await call({ action: "snapshot", tab }), /"controls"/);
		await call({ action: "close", tab });
	}
	assert.equal(tabsOf(parent).length, 0);
	assert.deepEqual(JSON.parse(await call({ action: "list" })).tabs, []);
	const assertGuestPlacement =
		process.platform === "linux" &&
		app.commandLine.getSwitchValue("ozone-platform") === "wayland"
			? await captureDockSlot()
			: undefined;
	const { tab } = JSON.parse(await call(open));
	const first = tabsOf(parent)[0]!;
	/** Ends as soon as the check holds, so only a failing run uses the limit. */
	async function waitFor(
		check: () => boolean | Promise<boolean>,
		seconds = 10,
	) {
		// Time, not a count of looks: a busy Mac can make one look slow.
		const until = performance.now() + seconds * 1000;
		while (!(await check())) {
			// The check names the step that failed; the first tab closes early on.
			if (performance.now() > until)
				assert.fail(
					`Not true after ${seconds} s: ${check}` +
						(first.isDestroyed()
							? ""
							: `\nFirst tab: ${JSON.stringify(first.getBounds())}`),
				);
			await delay(20);
		}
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
	assert(first.docked(), "A docked tab is a view of the Tedix window");
	assert(
		BaseWindow.getAllWindows().every(
			(window) => window === parent || !window.isVisible(),
		),
		"No other window is on screen while the tab is docked",
	);
	assert(
		await evaluate(
			'document.documentElement.hasAttribute("data-tedix-desktop-browser")',
		),
	);
	const guest = first.contentView.children[0] as Electron.WebContentsView;
	if (assertGuestPlacement) {
		await guest.webContents.insertCSS(
			`html { background: ${dockColors.guest}; }`,
		);
		await assertGuestPlacement();
	}
	await evaluate('document.querySelector("div").style.width="250px"');
	await waitFor(() => first.getBounds().width === 313);
	await evaluate('document.querySelector("div").hidden=true');
	await waitFor(() => first.isResizable() && first.getBounds().width === 560);
	assert.notEqual(guest.webContents.session, parent.webContents.session);
	await guest.webContents.executeJavaScript(
		"document.cookie='fixture=1';localStorage.fixture='one'",
	);
	await guest.webContents.executeJavaScript(
		'console.warn("agent tab warning")',
	);
	assert.match(await call({ action: "console", tab }), /agent tab warning/);
	guest.webContents.openDevTools({ mode: "detach" });
	await delay(400);
	assert(
		!guest.webContents.isDevToolsOpened(),
		"A tab a tedi opened has no DevTools",
	);
	await assert.rejects(call({ ...open, url: "http://localhost:3000/" }));
	const second = JSON.parse(await call(open));
	const other = tabsOf(parent).find((w) => w !== first)!.contentView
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
	await guest.webContents.executeJavaScript(
		`location.href = ${JSON.stringify(tedixPages[0])}`,
	);
	await delay(100);
	assert.equal(guest.webContents.getURL(), open.url);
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
		tabsOf(parent).length,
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
	async function enterAddress(window: TestTab, url: string) {
		await window.webContents.executeJavaScript(`
			document.querySelector("#address").value = ${JSON.stringify(url)};
			document.querySelector("#navigation").requestSubmit();
		`);
	}
	const pageIn = (window: TestTab) =>
		(window.contentView.children[0] as Electron.WebContentsView).webContents;
	const press = (id: string) =>
		privateWindow.webContents.executeJavaScript(
			`document.querySelector("#${id}").click()`,
		);
	const label = (id: string) =>
		privateWindow.webContents.executeJavaScript(`(() => {
			const element = document.querySelector("#${id}");
			return element.checkVisibility() ? element.textContent : "";
		})()`);
	const list = async (...who: string[]) =>
		JSON.parse(await call({ action: "list" }, ...who)).tabs;
	const openChat = (chat: string) =>
		evaluate(`{
			document.querySelector("#chat")?.remove();
			const marker = document.createElement("span");
			marker.id = "chat";
			marker.dataset.tedixPersonBrowserChat = JSON.stringify({
				organization: "studio", chat: ${JSON.stringify(chat.repeat(64))}, tedi: { id: "tester", name: "Iris" },
			});
			document.body.append(marker);
		}`);
	/** The person hands the private tab to one chat, and takes it back. */
	async function testSharing() {
		const site = "https://second.fixture.invalid";
		const page = pageIn(privateWindow);
		const strangers = [
			["someone"],
			["tester", "other"],
			["tester", "studio", "b".repeat(64)],
		];
		assert.equal(await label("offer"), "");
		await openChat("a");
		await waitFor(
			async () => (await label("offer")) === "Let Iris use this tab",
		);
		assert.deepEqual(await list(), []);
		allow = false;
		const unasked = asked.length;
		await press("offer");
		await waitFor(() => asked.length > unasked);
		assert.match(asked.at(-1)!, /Iris.*second\.fixture\.invalid/);
		assert.deepEqual(await list(), [], "Declining shares nothing");
		allow = true;
		await page.executeJavaScript('console.warn("before grant")');
		const questions = asked.length;
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		const [shared] = await list();
		assert.deepEqual(shared, {
			tab: shared.tab,
			origin: site,
			sharedByPerson: true,
			paused: false,
		});
		// A detached tab stays on the same live document, with the same grant.
		await page.executeJavaScript(
			"document.cookie='session=still-here'; window.tabMarker=42",
		);
		const move = (path: string) =>
			privateWindow.webContents.executeJavaScript(
				`document.querySelector('a[href$="/${path}"]').click()`,
			);
		await move("float");
		await waitFor(
			() => !privateWindow.getParentWindow() && privateWindow.isVisible(),
		);
		assert.match(await label("share-text"), /Iris is using/);
		assert.equal(await label("control"), "Take control");
		assert.deepEqual(await list(), [shared]);
		await move("dock");
		await waitFor(
			() =>
				privateWindow.getParentWindow() === parent && privateWindow.isVisible(),
		);
		assert.equal(pageIn(privateWindow), page);
		assert.equal(await page.executeJavaScript("window.tabMarker"), 42);
		assert.match(
			await page.executeJavaScript("document.cookie"),
			/session=still-here/,
		);
		assert.deepEqual(await list(), [shared]);
		const snapshot = { action: "snapshot", tab: shared.tab };
		const logs = { action: "console", tab: shared.tab };
		const network = { action: "network", tab: shared.tab, failedOnly: true };
		await page.executeJavaScript(`
			(async () => { console.warn("Widget missing");
			console.error("Authorization: Bearer private-key");
			console.log("Cookie: private-cookie");
			console.log("another line");
			console.log("ghp_123456789012345");
			await fetch("https://elsewhere.fixture.invalid/broken",{mode:"no-cors"});
			await fetch("/broken?token=private-query", {method:"POST",headers:{Authorization:"Bearer private-auth"},body:"private-input"}).then(r=>r.text()); })()
		`);
		assert.deepEqual(
			JSON.parse(await call({ ...logs, text: "WIDGET" })).messages,
			[{ level: "warning", message: "Widget missing" }],
		);
		assert.doesNotMatch(await call(logs), /private-|before grant|ghp_/);
		await waitFor(async () => (await call(network)).includes("503"));
		const summary = await call(network);
		assert.doesNotMatch(summary, /private-|token|elsewhere/);
		const [failure] = JSON.parse(summary).requests;
		assert.equal(failure.address, site + "/broken");
		assert.equal(failure.method, "POST");
		assert(failure.durationMs >= 0);
		await page.executeJavaScript(
			'for(let i=0;i<60;i++) console.log("bounded "+i)',
		);
		const bounded = JSON.parse(
			await call({ ...logs, text: "bounded" }),
		).messages;
		assert.equal(bounded.length, 50);
		assert.equal(bounded[0].message, "bounded 10");
		for (const who of strangers) {
			assert.deepEqual(await list(...who), []);
			for (const action of [
				"snapshot",
				"take_picture",
				"console",
				"network",
				"handoff",
				"close",
			])
				await assert.rejects(call({ action, tab: shared.tab }, ...who));
		}
		await page.executeJavaScript(`
			document.body.append("Shared page text");
			document.querySelector("[type=password]").value = "fixture-password";
		`);
		const seen = await call(snapshot);
		assert.match(seen, /Shared page text/);
		assert.doesNotMatch(seen, /fixture-password/);
		// Sites often leave out the hint that a field takes a code or password.
		await page.executeJavaScript(`
			document.querySelector("[type=password]").type = "text";
			document.body.insertAdjacentHTML("beforeend", '<label>Enter the 6-digit code<input name="q1"></label>');
		`);
		for (const index of [2, 3]) {
			const { controls } = JSON.parse(await call(snapshot));
			assert.equal(controls.length, 4);
			assert.match(
				await call({
					action: "type",
					tab: shared.tab,
					target: controls[index].target,
					text: "123456",
				}),
				/Request human control/,
			);
		}
		assert.match(
			await call({ action: "take_picture", tab: shared.tab }),
			/^data:image\/jpeg/,
		);
		// The tedi's own pointer pauses nothing; the person's click does, at once.
		assert.match(
			await call({ action: "hover", tab: shared.tab, text: "Test" }),
			/Hovering/,
		);
		assert.equal((await list())[0].paused, false);
		const waiting = call({
			action: "wait_for",
			tab: shared.tab,
			text: "Never",
		});
		await delay(100);
		page.sendInputEvent({
			type: "mouseDown",
			x: 5,
			y: 5,
			button: "left",
			clickCount: 1,
		});
		assert.match(await waiting, /Paused/);
		await waitFor(async () => (await label("control")) === "Hand back");
		await press("control");
		await waitFor(async () => !(await list())[0].paused);
		const target = JSON.parse(await call(snapshot)).controls[0].target;
		// The tedi stays on the site; the person's own input pauses it.
		await page.executeJavaScript(
			'location.href = "https://elsewhere.fixture.invalid/"',
		);
		await delay(100);
		assert.equal(new URL(page.getURL()).origin, site);
		privateWindow.show();
		page.focus();
		page.sendInputEvent({ type: "keyDown", keyCode: "a" });
		await waitFor(async () => (await label("control")) === "Hand back");
		assert.match(await call(snapshot), /Paused/);
		assert.match(await call({ action: "close", tab: shared.tab }), /Paused/);
		assert.match(await call(network), /Paused/);
		await page.executeJavaScript('console.error("during pause")');
		await enterAddress(privateWindow, "https://elsewhere.fixture.invalid/");
		await waitFor(
			async () => (await label("control")) === "Return to site first",
		);
		await press("control");
		assert.match(await call(snapshot), /Paused/);
		await enterAddress(privateWindow, `${site}/`);
		await waitFor(async () => (await label("control")) === "Hand back");
		await press("control");
		await waitFor(async () => !(await list())[0].paused);
		assert.match(
			await call({ action: "click", tab: shared.tab, target }),
			/fresh snapshot/,
		);
		assert.match(await call(snapshot), /second/);
		assert.doesNotMatch(await call(logs), /Widget missing|during pause/);
		assert.doesNotMatch(await call(network), /broken/);
		await press("stop");
		await waitFor(async () => (await label("offer")) !== "");
		await assert.rejects(call(snapshot));
		await assert.rejects(call(logs));
		await assert.rejects(call(network));
		assert.deepEqual(await list(), []);
		assert(!privateWindow.isDestroyed());
		// A one-time share ends when the person stops it.
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		assert.equal(asked.length, questions + 2);
		const [again] = await list();
		assert.notEqual(again.tab, shared.tab);
		await assert.rejects(call(snapshot));
		assert.match(await call({ action: "close", tab: again.tab }), /stays open/);
		assert(!privateWindow.isDestroyed());
		await assert.rejects(call({ action: "snapshot", tab: again.tab }));
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		// The offer in the tab can be older than the chat on screen.
		await press("stop");
		await waitFor(async () => (await label("offer")) !== "");
		void evaluate(`{
			document.querySelector("#chat").remove();
			for (const start = Date.now(); Date.now() - start < 1000; );
		}`);
		await delay(20);
		await press("offer");
		await delay(1200);
		assert.deepEqual(await list(), [], "An old offer shares nothing");
		await openChat("a");
		await waitFor(async () => (await label("offer")) !== "");
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		await openChat("b");
		await waitFor(async () => (await list()).length === 0);
		assert.deepEqual(await list(...strangers[2]!), []);
		// In Tedix itself a tedi could approve its own requests.
		await enterAddress(privateWindow, "https://studio.os.tedix.dev/work");
		await waitFor(async () => (await label("offer")) === "");
	}
	let menu: Electron.MenuItemConstructorOptions[] = [];
	const build = Menu.buildFromTemplate;
	Menu.buildFromTemplate = (template) => {
		menu = template as typeof menu;
		const built = build(template);
		built.popup = () => {};
		return built;
	};
	async function openMenu(button = 'a[href$="/menu"]') {
		menu = [];
		await privateWindow.webContents.executeJavaScript(
			`document.querySelector(${JSON.stringify(button)}).click()`,
		);
		await waitFor(() => menu.length > 0);
		return (label: string) => {
			const items = menu.flatMap((item) => [
				item,
				...((item.submenu as typeof menu) ?? []),
			]);
			const found = items.find((item) => item.label?.startsWith(label));
			assert(found, `The menu has ${label}`);
			return found;
		};
	}
	const choose = async (label: string, button?: string) => {
		const item = (await openMenu(button))(label);
		assert.notEqual(item.enabled, false, `${label} is offered`);
		(item.click as () => void)();
	};
	/** The cloud browser's still answers for what it shows, not the page now. */
	async function testStill(page: Electron.WebContents) {
		const user = {};
		holdDebugger(page, user);
		const read = (code: string) => page.executeJavaScript(code);
		const place =
			"position:absolute;left:10px;top:10px;width:100px;height:30px";
		await read(
			`document.body.innerHTML = '<div id="both"><button id="back" style="${place}">Back</button><button id="front" style="${place}">Front</button></div>'`,
		);
		const pick = async (meanwhile?: string) => {
			const still = await takeStill(
				(method, params) => page.debugger.sendCommand(method, params),
				async () => {
					await delay(100);
					return "";
				},
				async () => undefined,
			);
			if (meanwhile) await read(meanwhile);
			const files = await still.pick({
				x: 50 / still.width,
				y: 25 / still.width,
			});
			assert(typeof files !== "string" && files[0]?.type === "text/markdown");
			return files[0].text;
		};
		assert.match(
			await pick(`both.append(back); front.textContent = "New"`),
			/button “Front”[^]*Selector: #front\n/,
		);
		// No telling which one a picture shows, so it is what holds both.
		await read(
			"swapping = setInterval(() => both.append(both.firstElementChild), 5); null",
		);
		assert.match(await pick(), /Selector: #both\n/);
		await read("clearInterval(swapping)");
		releaseDebugger(page, user);
	}
	/** The person takes a page, a selection or an element into their message. */
	async function testAsking() {
		const page = pageIn(privateWindow);
		const site = "https://ask.fixture.invalid/";
		const read = (code: string) => page.executeJavaScript(code);
		const ask = (label: string) => choose(label, "#ask");
		await enterAddress(privateWindow, `${site}?token=fixture-key&item=7`);
		await waitFor(
			() => page.getURL().startsWith(site) && !page.isLoadingMainFrame(),
		);
		await testStill(page);
		await read(`document.body.innerHTML = \`
			<style>body{margin:0;font:14px system-ui}body>*{position:absolute;margin:0}</style>
			<h1 style="left:10px;top:10px">Blue kettle</h1>
			<p id="price" style="left:10px;top:60px">Costs 40 euros<span style="display:none">hidden words</span></p>
			<button id="buy" style="left:10px;top:100px;width:100px;height:30px">Buy now</button>
			<div style="left:0;top:140px;width:300px;height:80px"><input id="code" aria-label="One-time code" value="445566" style="position:absolute;left:10px;top:10px;width:120px;height:24px;border:0;background:#f00;color:#f00">
			<input id="note" aria-label="Note" value="typed note" style="position:absolute;left:150px;top:10px;width:100px;height:24px"></div>\`;
			clicks = 0; for (const type of ["pointerdown", "mousedown", "click"]) addEventListener(type, () => clicks++, true);`);
		// Without an open message box nothing is handed over.
		await ask("Ask about this page");
		await waitFor(async () =>
			(await label("status")).startsWith("Open a chat"),
		);
		await evaluate(`asked = []; document.addEventListener("tedix-browser-ask", (event) => {
			asked.push(...JSON.parse(event.detail));
			document.documentElement.setAttribute("data-tedix-browser-ask", "added");
		});`);
		const taken = async (count: number) => {
			await waitFor(async () => (await evaluate("asked.length")) === count);
			assert.match(await label("status"), /^Added to your message/);
			return evaluate("asked.splice(0)");
		};
		await ask("Ask about this page");
		const [whole] = await taken(1);
		assert.equal(whole.name, "Page - ask.fixture.invalid.md");
		assert.match(whole.text, /Blue kettle\n+Costs 40 euros/);
		assert.match(whole.text, /item=7/);
		assert.doesNotMatch(
			whole.text,
			/fixture-key|445566|typed note|hidden words/,
		);
		await ask("Ask about selection");
		await waitFor(async () =>
			(await label("status")).startsWith("Select some"),
		);
		await read(
			"getSelection().setBaseAndExtent(price.firstChild, 6, price.firstChild, 14)",
		);
		await ask("Ask about selection");
		const [part] = await taken(1);
		assert.match(part.text, /\n40 euros$/);
		assert.doesNotMatch(part.text, /Costs|kettle/);
		await read("code.focus(); code.select()");
		await ask("Ask about selection");
		await waitFor(async () => (await label("status")).startsWith("Password"));
		assert.equal(await evaluate("asked.length"), 0);

		const mouse = (
			type: "mouseMove" | "mouseDown" | "mouseUp",
			x: number,
			y: number,
		) => page.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
		async function click(x: number, y: number) {
			await ask("Click an element");
			await waitFor(async () => (await label("pick")) !== "");
			await delay(100);
			mouse("mouseMove", x, y);
			await delay(150);
			mouse("mouseDown", x, y);
			mouse("mouseUp", x, y);
			const files = await taken(2);
			assert.equal(await label("pick"), "");
			return files;
		}
		for (const zoom of [1, 1.5]) {
			page.setZoomFactor(zoom);
			await delay(200);
			const [about, picture] = await click(50 * zoom, 115 * zoom);
			assert.equal(about.name, "Element - button Buy now.md");
			assert.match(about.text, /Selector: #buy/);
			assert.equal(picture.type, "image/jpeg");
			const { width, height } = nativeImage
				.createFromBuffer(Buffer.from(picture.base64, "base64"))
				.getSize();
			// The button with 16 points around it, less what lies off the page.
			assert(
				Math.abs(width / height - 126 / 62) < 0.05,
				`${width} × ${height}`,
			);
		}
		page.setZoomFactor(1);
		await delay(200);
		const [about, picture] = await click(280, 210);
		assert.doesNotMatch(about.text, /445566|typed note/);
		const image = nativeImage.createFromBuffer(
			Buffer.from(picture.base64, "base64"),
		);
		const { width, height } = image.getSize();
		const pixels = image.toBitmap();
		let red = 0;
		for (let at = 0; at < pixels.length; at += 4)
			if (pixels[at + 2]! > 150 && pixels[at + 1]! < 90) red++;
		assert.equal(red, 0, `A code field is black in ${width} × ${height}`);
		assert.equal(await read("clicks"), 0, "Choosing never clicks in the page");
		await ask("Click an element");
		await waitFor(async () => (await label("pick")) !== "");
		page.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
		await waitFor(async () => (await label("pick")) === "");
		mouse("mouseDown", 50, 115);
		mouse("mouseUp", 50, 115);
		await waitFor(async () => (await read("clicks")) === 3);
		assert.equal(await evaluate("asked.length"), 0);
		const address = page.getURL();
		await read(
			`document.body.insertAdjacentHTML("beforeend", '<a id="copy-test" style="position:fixed;inset:0 auto auto 0;width:180px;height:40px;z-index:100" href="/guide?q=hello#intro">Guide</a>')`,
		);
		async function linkMenu() {
			menu = [];
			page.focus();
			for (const type of ["mouseDown", "mouseUp"] as const)
				page.sendInputEvent({
					type,
					button: "right",
					x: 20,
					y: 15,
					clickCount: 1,
				});
			await waitFor(() => menu.length > 0);
			return menu.find((item) => item.label === "Copy Link Address");
		}
		const writeText = clipboard.writeText;
		const links: string[] = [];
		clipboard.writeText = (text) => {
			links.push(text);
		};
		try {
			const copy = (await linkMenu())?.click as () => void;
			assert(copy);
			copy();
			assert.deepEqual(links, [site + "guide?q=hello#intro"]);
			assert.equal(page.getURL(), address);
			await read(
				`document.getElementById("copy-test").href = "javascript:void(0)"`,
			);
			assert.equal(await linkMenu(), undefined);
			await read(`document.getElementById("copy-test").remove()`);
			// While a tedi uses the tab, choosing pauses it like any other input.
			await openChat("a");
			// The tab hears of the other chat a moment later.
			await delay(400);
			await press("offer");
			await waitFor(async () => (await list()).length === 1);
			copy();
			assert.equal(links.length, 1, "A stale menu cannot copy while sharing");
		} finally {
			clipboard.writeText = writeText;
		}
		await click(50, 115);
		assert.equal((await list())[0].paused, true);
		await evaluate(
			'document.querySelector("#person-slot").style.width = "235px"',
		);
		await waitFor(() => privateWindow.getContentSize()[0]! < 340);
		assert.equal((await openMenu())("Copy screenshot").enabled, false);
		assert.equal((await openMenu())("Annotate screenshot").enabled, false);
		await press("stop");
		await waitFor(async () => (await list()).length === 0);

		await read(`document.body.insertAdjacentHTML("beforeend", \`
			<input type="password" value="secret" style="left:150px;top:150px;width:50px;height:24px;border:0;background:#f00">
			<input autocomplete="cc-number" value="4111111111111111" style="left:215px;top:150px;width:50px;height:24px;border:0;background:#f00">
		\`)`);
		let copied: Blob | undefined;
		const writeClipboard = clipboard.write;
		clipboard.write = async ([item]) => {
			copied = await item!.getType("image/png");
		};
		try {
			await choose("Copy screenshot");
			await waitFor(() => Boolean(copied?.size));
		} finally {
			clipboard.write = writeClipboard;
		}
		assert.equal(
			await evaluate("asked.length"),
			0,
			"Clipboard copy sends nothing to OS",
		);
		await choose("Annotate screenshot");
		const editor = privateWindow.webContents;
		const editing = () =>
			editor.executeJavaScript('!document.querySelector("#annotation").hidden');
		await waitFor(editing);
		await press("annotation-cancel");
		await waitFor(async () => !(await editing()));
		assert.equal(
			await evaluate("asked.length"),
			0,
			"Cancel sends nothing to OS",
		);
		await evaluate(
			'document.querySelector("#person-slot").style.width = "300px"',
		);
		await waitFor(() => privateWindow.getContentSize()[0]! >= 340);
		privateWindow.show();
		editor.focus();
		async function editorMouse(selector: string, draw = false) {
			const { x, y } = await editor.executeJavaScript(`(() => {
				const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
				return {x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height * ${draw ? 0.25 : 0.5})};
			})()`);
			editor.sendInputEvent({
				type: "mouseDown",
				x,
				y,
				button: "left",
				clickCount: 1,
			});
			if (draw)
				editor.sendInputEvent({
					type: "mouseMove",
					x: x + 20,
					y,
					button: "left",
				});
			editor.sendInputEvent({
				type: "mouseUp",
				x: x + (draw ? 20 : 0),
				y,
				button: "left",
				clickCount: 1,
			});
		}
		const [pageWidth, pageHeight] = await read("[innerWidth, innerHeight]");
		await editorMouse("#annotate");
		await waitFor(editing);
		assert.equal(
			await evaluate("asked.length"),
			0,
			"Opening the editor sends nothing to OS",
		);
		await editorMouse("#annotation-paper canvas", true);
		await waitFor(() =>
			editor.executeJavaScript(
				'!document.querySelector("#annotation-undo").disabled',
			),
		);
		await editorMouse("#annotation-add");
		const [annotation] = await taken(1);
		assert.equal(annotation.name, "Annotated screenshot.jpg");
		const annotated = nativeImage.createFromBuffer(
			Buffer.from(annotation.base64, "base64"),
		);
		const { width: annotatedWidth, height: annotatedHeight } =
			annotated.getSize();
		const annotationPixels = annotated.toBitmap();
		const pixel = (x: number, y: number) => {
			const at =
				(Math.floor((y * annotatedHeight) / pageHeight) * annotatedWidth +
					Math.floor((x * annotatedWidth) / pageWidth)) *
				4;
			return annotationPixels.subarray(at, at + 3);
		};
		for (const x of [70, 175, 240])
			assert(
				pixel(x, 160).every((channel) => channel < 32),
				`Field at x=${x} is black`,
			);
		let hasInk = false;
		for (let at = 0; at < annotationPixels.length; at += 4)
			if (
				annotationPixels[at + 2]! > 160 &&
				annotationPixels[at + 1]! < 115 &&
				annotationPixels[at]! < 115
			)
				hasInk = true;
		assert(hasInk, "The image contains the person's mark");
		await waitFor(async () => !(await editing()));
		await evaluate(
			'document.querySelector("#person-slot").style.width = "280px"',
		);
	}
	/** Small players over a chat stay in its area and go away with it. */
	async function testMiniPlayer() {
		const screenOf = () => {
			const { x, y } = parent.getContentBounds();
			const at = os.getBounds();
			return { x: x + at.x, y: y + at.y };
		};
		await evaluate(`
			document.querySelector("#person-slot").style.display = "none";
			document.body.insertAdjacentHTML("beforeend", \`
				<div id="area" data-tedix-browser-area style="position:absolute;left:200px;top:48px;width:300px;height:280px">
					<div data-tedix-browser-mini="person" style="position:absolute;left:-80px;top:8px;width:240px;height:100px"></div>
					<div data-tedix-browser-mini="agent" style="position:absolute;left:8px;top:160px;width:240px;height:100px"></div>
				</div>\`);
		`);
		await waitFor(
			() => privateWindow.isVisible() && privateWindow.getBounds().width < 300,
		);
		const { x, y } = screenOf();
		assert.deepEqual(
			privateWindow.getBounds(),
			{ x: x + 250, y: y + 70, width: 200, height: 125 },
			"The page is cut to the chat's area",
		);
		await openChat("a");
		allow = true;
		const before = tabsOf(parent);
		const { tab } = JSON.parse(
			await call({ action: "open", url: "https://mini.fixture.invalid/" }),
		);
		const agent = tabsOf(parent).find((window) => !before.includes(window))!;
		await waitFor(
			() => agent.isVisible() && agent.getBounds().width === 240 * 1.25,
		);
		// The page is drawn smaller, and the tedi's pointer still finds its place.
		await pageIn(agent).executeJavaScript(
			'addEventListener("mousemove", (event) => { over = event.target.localName; })',
		);
		assert.match(
			await call({ action: "hover", tab, text: "Test" }),
			/Hovering/,
		);
		const drawn = await pageIn(agent).executeJavaScript(
			"({ width: innerWidth, over })",
		);
		assert(drawn.width > 300);
		assert.equal(drawn.over, "button");
		await evaluate(
			`document.body.insertAdjacentHTML("beforeend", '<div id="dialog" style="position:absolute;left:300px;top:0;width:300px;height:400px;z-index:9"></div>')`,
		);
		await waitFor(() => !agent.isVisible() && !privateWindow.isVisible());
		await evaluate('document.querySelector("#dialog").remove()');
		await waitFor(() => agent.isVisible() && privateWindow.isVisible());
		await openChat("b");
		await waitFor(() => !agent.isVisible());
		await openChat("a");
		await waitFor(() => agent.isVisible());
		await evaluate('document.querySelector("#area").remove()');
		await waitFor(() => !agent.isVisible() && !privateWindow.isVisible());
		await call({ action: "close", tab });
		await evaluate('document.querySelector("#person-slot").style.display = ""');
		await waitFor(() => privateWindow.isVisible());
	}
	/** Developer tools are the person's: no tedi reaches a tab that has them. */
	async function testDeveloperTools() {
		const page = pageIn(privateWindow);
		const site = "https://tools.fixture.invalid/";
		let assets = 0;
		const server = createServer((request, response) => {
			if (request.url === "/asset") {
				assets++;
				response.setHeader("Cache-Control", "max-age=3600");
				return response.end("");
			}
			response.setHeader("Content-Type", "text/html");
			response.end(
				`<title>Local</title><meta name="viewport" content="width=device-width"><script src="/asset"></script><p>Local page</p>`,
			);
		}).listen(0, "localhost");
		await delay(50);
		const { port } = server.address() as AddressInfo;
		const read = (code: string) => page.executeJavaScript(code);
		const width = () => read("innerWidth");
		// DevTools is a second web app: on a busy 4-CPU Mac it takes over 20 s.
		const devToolsOpened = () => waitFor(() => page.isDevToolsOpened(), 60);
		/** What is painted can outgrow the frame while the page's own size is right. */
		async function staysInFrame(load: string) {
			await waitFor(() => !page.isLoading());
			await delay(300);
			const { width, height } =
				privateWindow.contentView.children[0]!.getBounds();
			const painted = (await page.capturePage()).getSize();
			const ratio = await read("devicePixelRatio");
			assert.deepEqual(
				painted,
				{ width: width * ratio, height: height * ratio },
				`${load} keeps the page in its device frame`,
			);
		}
		await enterAddress(privateWindow, "http://tools.fixture.invalid/");
		await waitFor(async () =>
			(await label("status")).startsWith("Enter an HTTPS address"),
		);
		await enterAddress(privateWindow, `localhost:${port}`);
		await waitFor(() => page.getURL() === `http://localhost:${port}/`);
		await waitFor(() => !page.isLoading());
		await openChat("a");
		await delay(400);
		assert.equal(await label("offer"), "", "A local address is not offered");
		assert.equal(
			(await openMenu())(`Pages on this ${computer}`).enabled,
			false,
		);

		const before = assets;
		page.reload();
		await delay(300);
		assert.equal(assets, before, "A plain reload uses the cache");
		await choose("Hard reload");
		await waitFor(() => assets === before + 1);
		await choose("Clear cache");
		await waitFor(async () => (await label("status")) === "Cache cleared.");
		page.reload();
		await waitFor(() => assets === before + 2);

		// Opposite to the choice below, so that losing it shows.
		nativeTheme.themeSource = "light";
		const dark = "matchMedia('(prefers-color-scheme: dark)').matches";
		await choose("Light");
		await waitFor(async () => !(await read(dark)));
		await choose("Dark");
		await waitFor(() => read(dark));

		const full = await width();
		await choose("Show device toolbar");
		await waitFor(async () => (await width()) === 375);
		await choose("iPad Mini", "#device-name");
		await waitFor(async () => (await width()) === 768);
		await enterAddress(privateWindow, site);
		await waitFor(() => page.getURL() === site && !page.isLoading());
		assert.equal(await width(), 768, "The size outlasts a navigation");
		await staysInFrame("Another address");
		page.reload();
		await delay(50);
		await staysInFrame("A reload");
		await privateWindow.webContents.executeJavaScript(
			`document.querySelector('a[href$="/rotate"]').click()`,
		);
		await waitFor(async () => (await width()) === 1024);

		await choose("Toggle DevTools");
		await devToolsOpened();
		await delay(1200);
		assert(await read(dark), "The appearance outlasts opening DevTools");
		page.reload();
		await delay(1200);
		assert(await read(dark), "and a reload with DevTools open");
		await choose("Toggle DevTools");
		await waitFor(() => !page.isDevToolsOpened());
		await delay(1200);
		assert(await read(dark), "and closing DevTools");
		await choose("Toggle DevTools");
		await devToolsOpened();
		assert.deepEqual(await list(), []);
		allow = false;
		const unasked = asked.length;
		await press("offer");
		await waitFor(() => asked.length > unasked);
		assert.match(asked.at(-1)!, /closes DevTools/);
		assert(page.isDevToolsOpened(), "Declining keeps DevTools");
		assert.deepEqual(await list(), []);
		allow = true;
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		assert(!page.isDevToolsOpened(), "Sharing closes DevTools");
		await waitFor(async () => (await width()) === full);
		const { tab } = (await list())[0]!;
		// The appearance and the tedi's steps use the same debugger connection.
		assert.match(await call({ action: "take_picture", tab }), /^data:image/);
		assert.match(
			await call({ action: "press", tab, key: "Escape" }),
			/^Pressed/,
		);
		assert(await read(dark), "The appearance outlasts a tedi's steps");
		const item = await openMenu();
		for (const label of ["Toggle DevTools", "Show device toolbar"]) {
			assert.equal(item(label).enabled, false);
			(item(label).click as () => void)();
		}
		page.openDevTools({ mode: "detach" });
		await delay(500);
		assert(!page.isDevToolsOpened(), "A shared tab keeps no DevTools");
		await press("stop");
		await waitFor(async () => (await label("offer")) !== "");
		// The site is approved now: DevTools still opening must not slip through.
		await choose("Toggle DevTools");
		await press("offer");
		await waitFor(async () => (await list()).length === 1);
		await delay(500);
		assert(!page.isDevToolsOpened(), "Sharing stops DevTools that is opening");
		await press("stop");
		for (const local of ["127.0.0.1", "app.localhost"]) {
			await enterAddress(privateWindow, `https://${local}/`);
			await waitFor(() => page.getURL() === `https://${local}/`);
			await waitFor(async () => (await label("offer")) === "");
		}
		// A failed load stands in for the page, and Try again brings the page back.
		const flaky = createServer((_request, response) => {
			response.setHeader("Content-Type", "text/html");
			response.end("<title>back</title>");
		});
		await new Promise<void>((done) => flaky.listen(0, done));
		const failing = (flaky.address() as AddressInfo).port;
		await new Promise<void>((done) => flaky.close(() => done()));
		const view = privateWindow.contentView.children[0] as WebContentsView;
		await enterAddress(privateWindow, `localhost:${failing}`);
		await waitFor(async () => (await label("error")).includes("refused"));
		assert(!view.getVisible(), "The error screen replaces the page");
		await new Promise<void>((done) => flaky.listen(failing, done));
		await privateWindow.webContents.executeJavaScript(
			`document.querySelector('a[href$="/retry"]').click()`,
		);
		await waitFor(() => page.getTitle() === "back");
		await waitFor(() => view.getVisible());
		assert.equal(await label("error"), "");
		flaky.close();
		server.close();
	}
	await clickProfile("default");
	await waitFor(() => tabsOf(parent).some((window) => window.isVisible()));
	const saved = tabsOf(parent)[0]!;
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
	await saved.webContents.executeJavaScript(
		'document.querySelector("#bookmark").click()',
	);
	await waitFor(() =>
		saved.webContents.executeJavaScript(
			'document.querySelector("#bookmark").ariaPressed==="true"',
		),
	);
	await enterAddress(saved, "file:///etc/hosts");
	await waitFor(() =>
		saved.webContents.executeJavaScript(
			'document.querySelector("#status").textContent === "Enter an HTTPS address, or a local one such as localhost:3000."',
		),
	);
	assert.equal(
		pageIn(saved).getURL(),
		"https://first.fixture.invalid/private/path?fixture=secret",
	);
	await evaluate('document.body.dataset.tedixBrowserPerson="test-person"');
	await openChat("a");
	const pressSaved = (id: string) =>
		saved.webContents.executeJavaScript(
			`document.querySelector("#${id}").click()`,
		);
	const canOfferSaved = () =>
		saved.webContents.executeJavaScript(
			'document.querySelector("#offer").checkVisibility()',
		);
	await waitFor(canOfferSaved);
	remember = true;
	await pressSaved("offer");
	await waitFor(async () => (await list()).length === 1);
	remember = false;
	const owner = await browserPerson(state);
	assert(owner);
	const [grant] = browserPermissions.list(owner);
	assert(grant);
	assert.equal(grant.origin, "https://first.fixture.invalid");
	assert.deepEqual(browserPermissions.list("another person"), []);
	await pressSaved("stop");
	await waitFor(async () => !(await list()).length);
	await evaluate('document.querySelector("#chat").remove()');
	await waitFor(async () => !(await canOfferSaved()));
	await openChat("b");
	await waitFor(canOfferSaved);
	const laterChat = ["tester", "studio", "b".repeat(64)] as const;
	const prompts = asked.length;
	await pressSaved("offer");
	await waitFor(async () => (await list(...laterChat)).length === 1);
	assert.equal(asked.length, prompts);
	const active = (await list(...laterChat))[0].tab;
	const view = await call({ action: "snapshot", tab: active }, ...laterChat);
	assert.match(view, /first.fixture.invalid/);
	assert.match(
		await call(
			{
				action: "click",
				tab: active,
				target: JSON.parse(view).controls[0].target,
			},
			...laterChat,
		),
		/reading and scrolling only/,
	);
	await pageIn(saved).executeJavaScript(
		'document.querySelector("input[type=password]").focus()',
	);
	assert.match(
		await call({ action: "snapshot", tab: active }, ...laterChat),
		/Access ended/,
	);
	assert.deepEqual(await list(...laterChat), []);
	await pageIn(saved).executeJavaScript("document.activeElement.blur()");
	await pressSaved("offer");
	await waitFor(async () => (await list(...laterChat)).length === 1);
	const reopened = (await list(...laterChat))[0].tab;
	await saved.webContents.executeJavaScript(
		`document.querySelector('a[href$="/float"]').click()`,
	);
	await waitFor(() => !saved.docked() && saved.isVisible());
	const floating = BaseWindow.getAllWindows().find(
		(window) => browserTabViews(window)?.[0]?.webContents === saved.webContents,
	);
	assert(floating);
	Object.assign(windowState, state);
	const root = homedir();
	const account = {
		state: "in" as const,
		name: "Fixture",
		email: "",
		waiting: false,
	};
	const idle = async () => {};
	const windows = createDesktopWindows({
		root,
		localPage: localPagePreferences(root),
		getAppSignIn: () => account,
		refresh: idle,
		refreshSetupAndResume: idle,
		readAppSignIn: idle,
		updates: {},
	} as Parameters<typeof createDesktopWindows>[0]);
	registerDesktopIpc({
		root,
		windows: { ...windows, fromLocalPage },
		panel: {
			state: () => ({
				status: { runners: [] },
				setup: { app: account },
				app: {},
			}),
		},
		runners: {},
	} as unknown as Parameters<typeof registerDesktopIpc>[0]);
	// The system can withhold native window focus while the test Mac is locked.
	const getFocusedWindow = BaseWindow.getFocusedWindow;
	BaseWindow.getFocusedWindow = () => floating;
	try {
		windows.openSettings();
	} finally {
		BaseWindow.getFocusedWindow = getFocusedWindow;
	}
	const settings = windowState.localSettings;
	assert(
		settings,
		"Settings opened in its own window while the tab was floating",
	);
	const settingsPage = (code: string) =>
		settings.webContents.executeJavaScript(code);
	await waitFor(() =>
		settingsPage('!!document.querySelector("main .setting")'),
	);
	await settingsPage(`[...document.querySelectorAll("nav button")]
		.find((button) => button.textContent.trim() === "This Mac").click()`);
	assert.match(
		await settingsPage('document.querySelector("main").innerText'),
		/Browser permissions/,
	);
	await settingsPage(`{
		const search = document.querySelector("input[type=search]");
		search.value = "Browser permissions";
		search.dispatchEvent(new Event("input"));
	}`);
	const remove =
		"document.querySelector('button[aria-label^=\"Remove Iris\"]')";
	await waitFor(() => settingsPage(`!!${remove} && !${remove}.disabled`));
	assert.match(
		await settingsPage('document.querySelector("main").innerText'),
		/https:\/\/first\.fixture\.invalid/,
	);
	assert.equal((await list(...laterChat))[0].tab, reopened);
	await settingsPage(`${remove}.click()`);
	await waitFor(() =>
		settingsPage(
			'document.querySelector("main").innerText.includes("No saved sites on this Mac.")',
		),
	);
	assert.deepEqual(browserPermissions.list(owner), []);
	assert.deepEqual(await list(...laterChat), []);
	await assert.rejects(
		call({ action: "snapshot", tab: reopened }, ...laterChat),
	);
	await waitFor(() =>
		saved.webContents.executeJavaScript(
			'document.querySelector("#status").textContent.includes("Permission removed")',
		),
	);
	await settingsPage('document.querySelector("header button").click()');
	await waitFor(() => settings.isDestroyed());
	await saved.webContents.executeJavaScript(
		`document.querySelector('a[href$="/dock"]').click()`,
	);
	await waitFor(() => saved.docked());
	const promptsAfterRemoval = asked.length;
	const previousAllow = allow;
	allow = false;
	await pressSaved("offer");
	await waitFor(() => asked.length === promptsAfterRemoval + 1);
	assert.match(asked.at(-1)!, /Iris.*first\.fixture\.invalid/);
	assert.deepEqual(await list(...laterChat), []);
	allow = previousAllow;
	await evaluate('document.querySelector("#chat").remove()');
	await clickProfile("private");
	await waitFor(() =>
		tabsOf(parent).some((window) => window !== saved && window.isVisible()),
	);
	const privateWindow = tabsOf(parent).find((window) => window !== saved)!;
	assert.equal(
		await privateWindow.webContents.executeJavaScript(
			'document.querySelectorAll("#bookmark,#bookmarks").length',
		),
		0,
	);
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
	await waitFor(
		async () =>
			JSON.parse(await metadata()).tabs.every(({ icon }: { icon: string }) =>
				icon?.startsWith("data:image/png;base64,"),
			),
		400,
	);
	assert.deepEqual(Object.keys(JSON.parse(await metadata()).tabs[0]).sort(), [
		"icon",
		"key",
		"loading",
		"origin",
		"recording",
		"title",
	]);
	// Only what the saved profile opened is suggested, and only there.
	const recents = join(
		app.getPath("userData"),
		"browser-recent-addresses.json",
	);
	assert.deepEqual(
		JSON.parse(readFileSync(recents, "utf8")).map(
			({ url }: { url: string }) => url,
		),
		["https://first.fixture.invalid/private/path?fixture=secret"],
	);
	const suggested = (window: TestTab) =>
		window.webContents.executeJavaScript(
			'document.querySelectorAll("#recent option, #recents li").length',
		);
	assert.equal(await suggested(saved), 2);
	assert.equal(await suggested(privateWindow), 0);
	assert.equal(await evaluate("typeof window.tedixShell"), "undefined");
	assert.notEqual(pageIn(saved).session, agentSession);
	assert(!saved.isVisible());
	for (const person of JSON.parse(report).tabs) {
		for (const action of ["snapshot", "close"])
			await assert.rejects(call({ action, tab: String(person.key) }));
	}
	assert(!privateWindow.isDestroyed());
	await testSharing();
	await testAsking();
	await testDeveloperTools();
	await testMiniPlayer();
	await clickProfile("default");
	const newTab = () =>
		tabsOf(parent).find(
			(w) => w !== saved && w !== privateWindow && w.isVisible(),
		);
	await waitFor(() => Boolean(newTab()));
	const fresh = newTab()!;
	const start = (code: string) => fresh.webContents.executeJavaScript(code);
	await waitFor(() => start('!!document.querySelector("#bookmarks button")'));
	await start(`
 document.querySelector("#bookmarks button").click();
 document.querySelector('#bookmarks input[name=title]').value='Saved site';
 document.querySelector('#bookmarks input[name=url]').value='https://first.fixture.invalid/bookmarked';
 document.querySelector("#bookmarks form").requestSubmit();
 `);
	await waitFor(() =>
		start('document.querySelector("#bookmarks b")?.textContent==="Saved site"'),
	);
	await start('document.querySelector("#bookmarks .address-link").click()');
	await waitFor(
		() => pageIn(fresh).getURL() === "https://first.fixture.invalid/bookmarked",
	);
	await start('document.querySelector("#bookmark").click()');
	await waitFor(() => start('document.querySelector("#bookmarks").hidden'));
	fresh.close();
	await waitFor(() => privateWindow.isVisible());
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
