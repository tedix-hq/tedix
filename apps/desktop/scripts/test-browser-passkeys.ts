// Run with bun run test:browser on a Mac or on Linux. Every page is a local fixture, and
// the only keys are Chromium's own virtual ones.
import { type TestTab, tabsOf } from "./browser-test-tabs";
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, Menu, WebContentsView } from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { startDesktopBrowser } from "../src/desktop-browser";

const SITE = "https://site.fixture.invalid";
const OS = "https://studio.os.tedix.dev";
/**
 * `ask(ms)` signs in with a passkey. A refused request ends after its timeout;
 * a real one, which would light up a security key, waits on in Electron.
 */
const site = `<!doctype html><title>Site</title>
<button onclick="ask(60000)">Passkey</button><input type="password">
<script>
results = [];
ask = (timeout) => navigator.credentials.get({publicKey: {challenge: new Uint8Array(32), timeout}})
	.then((key) => results.push(new TextDecoder().decode(key.response.userHandle)), (error) => results.push(error.name));
make = (name) => navigator.credentials.create({publicKey: {
	challenge: new Uint8Array(32), rp: {name: "Site"},
	user: {id: new TextEncoder().encode(name), name, displayName: name},
	pubKeyCredParams: [{type: "public-key", alg: -7}, {type: "public-key", alg: -257}],
	authenticatorSelection: {residentKey: "required"},
}}).then(() => "made", (error) => error.name);
</script>`;

async function test() {
	assert(resolve(homedir()).startsWith(resolve(tmpdir()) + "/browser-test."));
	app.on("session-created", (session) =>
		session.protocol.handle(
			"https",
			() => new Response(site, { headers: { "Content-Type": "text/html" } }),
		),
	);
	const questions: Electron.MessageBoxOptions[] = [];
	let answer = 1;
	dialog.showMessageBox = async (...args: unknown[]) => {
		questions.push(args.at(-1) as Electron.MessageBoxOptions);
		return { response: answer, checkboxChecked: false };
	};
	const popups: Electron.PopupOptions[] = [];
	const build = Menu.buildFromTemplate;
	Menu.buildFromTemplate = (template) => {
		const menu = build(template);
		menu.popup = (options) => void popups.push(options!);
		return menu;
	};
	const parent = new BrowserWindow({ width: 1100, height: 700, show: false });
	parent.showInactive();
	const os = new WebContentsView({ webPreferences: { partition: "test-os" } });
	parent.contentView.addChildView(os);
	os.setBounds({ x: 0, y: 0, width: 1100, height: 700 });
	await os.webContents.loadURL(`${OS}/chat`);
	const inOs = (code: string) => os.webContents.executeJavaScript(code);
	const chat = JSON.stringify({
		organization: "studio",
		chat: "a".repeat(64),
		tedi: { id: "tester", name: "Iris" },
	});
	await inOs(`document.body.innerHTML = '<button data-tedix-person-browser-action="default" style="position:absolute;left:0;top:0;width:80px;height:30px">Open</button><div id="slot" style="position:absolute;left:400px;top:40px;width:640px;height:600px"></div><span id="chat"></span>';
		document.querySelector("#chat").setAttribute("data-tedix-person-browser-chat", ${JSON.stringify(chat)});
		new MutationObserver(() => {
			const {selected} = JSON.parse(document.documentElement.getAttribute("data-tedix-person-browser"));
			document.querySelector("#slot").setAttribute("data-tedix-person-browser-slot", selected);
		}).observe(document.documentElement, {attributeFilter: ["data-tedix-person-browser"]});`);
	startDesktopBrowser({ mainWindow: parent, os }, console.log);
	for (let i = 0; i < 100 && !desktopBrowserAvailable(); i++) await delay(20);
	const call = (request: Record<string, string>) =>
		desktopBrowser("studio")(request, {
			requestedBy: { type: "tedi", id: "tester" },
			callId: "test",
			commandSession: "a".repeat(64),
		});
	async function until<T>(read: () => T | Promise<T>, what: string) {
		for (let i = 0; i < 250; i++) {
			const value = await read();
			if (value) return value;
			await delay(20);
		}
		assert.fail(`Did not happen: ${what}`);
	}
	function tabOf(window: TestTab) {
		const { webContents: page } = window.contentView
			.children[0] as WebContentsView;
		const inPage = (code: string) => page.executeJavaScript(code, true);
		return {
			page,
			inPage,
			click: (id: string) =>
				window.webContents.executeJavaScript(
					`document.querySelector("#${id}").click()`,
				),
			shown: (id: string) =>
				window.webContents.executeJavaScript(`(() => {
					const node = document.querySelector("#${id}");
					return node.checkVisibility() ? node.textContent : "";
				})()`) as Promise<string>,
			results: () => inPage("results.splice(0)") as Promise<string[]>,
			/** Whether a request of the page is refused or reaches real keys. */
			async asks(what: string) {
				await inPage("results.length = 0; void ask(1000)");
				await delay(2000);
				const [result] = await inPage("results.splice(0)");
				assert.equal(
					result,
					what === "refused" ? "NotAllowedError" : undefined,
				);
			},
		};
	}

	/** While a tedi acts nothing reaches a key, also not by its own click. */
	async function testTedi(tab: ReturnType<typeof tabOf>, id: string) {
		const act = (action: string, input = {}) =>
			call({ action, tab: id, ...input });
		const { controls } = JSON.parse(await act("snapshot"));
		const { target } = controls.find(
			(control: { label: string }) => control.label === "Passkey",
		);
		// It hears so with this step or the next one, and only once.
		let heard = await act("click", { target });
		await delay(200);
		for (let step = 0; step < 2; step++) heard += await act("snapshot");
		assert.equal(heard.split("Only the person can use one").length, 2, heard);
		tab.page.emit("context-menu", {}, { selectionText: "", frame: null });
		assert.equal(popups.length, 0, "No menu while the tedi acts");
		// The person takes over: the refused request ends and theirs is real.
		await tab.click("control");
		await until(
			async () => (await tab.results())[0] === "NotAllowedError",
			"the refused request ends",
		);
		await tab.asks("real");
		// Back with the tedi, what the person left open ends too.
		await tab.click("control");
		await until(
			async () => (await tab.results())[0] === "NotAllowedError",
			"the person's request ends",
		);
		await tab.asks("refused");
		await tab.page.loadURL(`${SITE}/next`);
		await tab.asks("refused");
	}

	async function testTediTab() {
		const { tab } = JSON.parse(await call({ action: "open", url: SITE }));
		const opened = tabOf(tabsOf(parent)[0]!);
		await opened.asks("refused");
		await testTedi(opened, tab);
		await call({ action: "close", tab });
	}

	async function testPersonTab() {
		os.webContents.focus();
		// Chromium drops a click until the page has painted.
		for (let i = 0; i < 40 && !tabsOf(parent).length; i++) {
			for (const type of ["mouseDown", "mouseUp"] as const)
				os.webContents.sendInputEvent({
					type,
					x: 20,
					y: 15,
					button: "left",
					clickCount: 1,
				});
			await delay(200);
		}
		const tab = tabOf(tabsOf(parent)[0]!);
		await tab.page.loadURL(SITE);
		// The person is told why nothing happens, and only while it is true.
		await tab.inPage("void ask(60000)");
		await until(
			async () => /^Saved passkeys/.test(await tab.shown("status")),
			"the person is told",
		);
		await tab.page.loadURL(`${SITE}/again`);
		await until(
			async () => (await tab.shown("status")) === "",
			"the message goes",
		);
		tab.page.emit(
			"context-menu",
			{},
			{ selectionText: "", frame: tab.page.mainFrame },
		);
		assert.equal(popups.pop()?.frame, tab.page.mainFrame);

		// A security key with two accounts on this site.
		const { debugger: keys } = tab.page;
		keys.attach("1.3");
		await keys.sendCommand("WebAuthn.enable", {});
		await keys.sendCommand("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				transport: "usb",
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
			},
		});
		for (const name of ["ann", "bob"])
			assert.equal(await tab.inPage(`make("${name}")`), "made");
		questions.length = 0;
		for (const [choice, name] of [
			[0, undefined],
			[1, undefined],
			[2, "NotAllowedError"],
		] as const) {
			answer = choice;
			await tab.inPage("ask(5000)");
			const { buttons, message } = questions.pop()!;
			assert.equal(message, "Choose an account for site.fixture.invalid");
			assert.deepEqual([...buttons!].toSorted(), ["Cancel", "ann", "bob"]);
			assert.deepEqual(await tab.results(), [name ?? buttons![choice]]);
		}
		keys.detach();
		answer = 1;

		await until(() => tab.shown("offer"), "the tab can be shared");
		await tab.inPage("void ask(60000)");
		await tab.click("offer");
		await until(
			async () => (await tab.results())[0] === "NotAllowedError",
			"sharing ends the person's request",
		);
		const { tabs } = JSON.parse(await call({ action: "list" }));
		await testTedi(tab, tabs[0].tab);
		await tab.click("stop");
		await delay(200);
		await tab.asks("real");
	}

	await testTediTab();
	await testPersonTab();
	console.log("Browser passkeys passed");
}
setTimeout(() => {
	console.error("Browser passkeys took longer than a minute");
	app.exit(1);
}, 60_000);
app
	.whenReady()
	.then(test)
	.then(
		() => app.exit(0),
		(error) => {
			console.error(error);
			app.exit(1);
		},
	);
