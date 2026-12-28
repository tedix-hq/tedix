// Run with bun run test:browser on a Mac or on Linux. Every page and file is a local fixture.
import { type TestTab, tabsOf } from "./browser-test-tabs";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, clipboard, dialog, nativeImage } from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { machineImageData } from "@tedix/api-contract/schemas/machine-tool-calls";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { startDesktopBrowser } from "../src/desktop-browser";

const linux = process.platform === "linux";
const fixture = `<!doctype html><title>Fixture</title><style>
body{margin:0;height:3000px;font:14px system-ui}body>*{position:absolute}
.box{width:80px;height:40px;background:#cde}#menu{display:none}#shop:hover #menu{display:block}
</style>
<div id="shop" style="left:10px;top:10px"><span>Products</span><button id="menu">Shoes</button></div>
<input id="name" aria-label="Name" style="left:120px;top:10px;width:100px">
<select id="size" aria-label="Size" style="left:240px;top:10px"><option value="s">Small<option value="l">Large</select>
<div id="card" class="box" draggable="true" tabindex="0" aria-label="Card" style="left:10px;top:60px">Card</div>
<div id="done" class="box" style="left:200px;top:60px">Done</div>
<button id="knob" class="box" style="left:10px;top:120px">Knob</button>
<div id="end" class="box" style="left:200px;top:120px">End</div>
<div class="box" style="left:300px;top:120px">Under</div><div class="box" style="left:300px;top:120px;background:#fff"></div>
<button id="attach" style="left:300px;top:60px">Attach</button><input id="file" type="file" hidden>
<input id="shown" name="password" value="hunter2" style="left:10px;top:180px;width:120px;height:24px;border:0;background:#f00;color:#f00">
<div id="vault" style="left:150px;top:180px;width:120px;height:24px"></div>
<iframe src="https://other.fixture.invalid/frame" style="left:290px;top:180px;width:120px;height:24px;border:0"></iframe>
<div id="list" style="left:10px;top:230px;width:200px;height:60px;overflow:auto"><button>First row</button><div style="height:900px"></div></div>
<p style="top:2500px">The bottom of the page</p>
<script>
log=[];
const root=vault.attachShadow({mode:"closed"});root.innerHTML='<input value="x" style="width:120px;height:24px;border:0;padding:0;box-sizing:border-box;background:#f00">';
card.ondragstart=e=>{e.dataTransfer.setData("text/plain","card");log.push("dragstart")};
done.ondragover=e=>e.preventDefault();done.ondrop=e=>{e.preventDefault();log.push("drop "+e.dataTransfer.getData("text/plain"))};
card.ondragend=()=>log.push("dragend");
knob.onclick=()=>log.push("knob clicked");
knob.onpointerdown=()=>{onpointerup=e=>log.push("knob on "+document.elementFromPoint(e.clientX,e.clientY).id)};
size.onchange=()=>log.push("size "+size.value);
document.querySelector("#name").onkeydown=e=>log.push("key "+(e.metaKey?"Meta+":"")+e.key);
attach.onclick=()=>file.click();file.onchange=async()=>log.push("file "+await file.files[0].text());
</script>`;

async function test() {
	assert(resolve(homedir()).startsWith(resolve(tmpdir()) + "/browser-test."));
	const parent = new BrowserWindow({ width: 800, height: 600, show: false });
	parent.showInactive();
	app.on("session-created", (session) => {
		session.protocol.handle("https", (request) => {
			const { pathname } = new URL(request.url);
			return new Response(
				pathname === "/frame" ? '<body style="background:#f00">' : fixture,
				{ headers: { "Content-Type": "text/html" } },
			);
		});
	});
	dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
	const picked = join(homedir(), "report.txt");
	writeFileSync(picked, "picked by the person");
	let files: string[] = [];
	const asked: string[] = [];
	dialog.showOpenDialog = async (...args: unknown[]) => {
		asked.push((args.at(-1) as Electron.OpenDialogOptions).message!);
		return { canceled: !files.length, filePaths: files };
	};
	startDesktopBrowser({ mainWindow: parent }, console.log);
	for (let i = 0; i < 100 && !desktopBrowserAvailable(); i++) await delay(20);
	/** The way a call takes on the Mac: the runner checks it, then Desktop. */
	const call = async (request: Record<string, string | number>) => {
		const checked = parseMachineToolInput("browser_tab", request);
		if (!checked.ok) return `Refused: ${checked.message}`;
		return desktopBrowser("studio")(checked.input, {
			requestedBy: { type: "tedi", id: "tester" },
			callId: "test",
			commandSession: "a".repeat(64),
		});
	};
	const { tab } = JSON.parse(
		await call({ action: "open", url: "https://site.fixture.invalid/" }),
	);
	const window = tabsOf(parent)[0]!;
	const page = (window.contentView.children[0] as Electron.WebContentsView)
		.webContents;
	const js = (code: string) => page.executeJavaScript(code);
	const act = (action: string, input: Record<string, string | number> = {}) =>
		call({ action, tab, ...input });
	const snapshot = async () => JSON.parse(await act("snapshot"));
	const target = async (label: string): Promise<string> => {
		const { controls } = await snapshot();
		const found = controls.find(
			(control: { label: string }) => control.label === label,
		);
		assert(found, `${label} is not in ${JSON.stringify(controls)}`);
		return found.target;
	};
	const logged = async () => (await js("log.splice(0)")).join("|");

	async function testActions() {
		const { controls } = await snapshot();
		assert.deepEqual(
			controls.find((control: { label: string }) => control.label === "Size")
				.options,
			["Small", "Large"],
		);
		assert.match(await act("hover", { text: "Products" }), /Hovering/);
		assert((await target("Shoes")).length, "A menu opens under the pointer");
		assert.equal(
			await act("select", { target: await target("Size"), option: "large" }),
			"Selected Large",
		);
		// The person sees where the tedi acts; the page has no trace of it.
		const [shown, cursor] = window.contentView
			.children as Electron.WebContentsView[];
		const field = await js(
			"(({x, y, width, height}) => ({x, y, width, height}))(document.querySelector('#size').getBoundingClientRect())",
		);
		const tip = {
			x: cursor!.getBounds().x + 14,
			y: cursor!.getBounds().y + 14,
		};
		const top = tip.y - shown!.getBounds().y;
		assert(cursor!.getVisible());
		assert(tip.x > field.x && tip.x < field.x + field.width);
		assert(top > field.y && top < field.y + field.height);
		assert.equal(await logged(), "size l");
		const name = await target("Name");
		assert.equal(await act("type", { target: name, text: "hello" }), "Typed");
		// The key goes to the field that was just typed in.
		assert.equal(await act("press", { key: "Backspace" }), "Pressed Backspace");
		assert.equal(await js("document.querySelector('#name').value"), "hell");
		assert.equal(await act("press", { key: "Meta+a" }), "Pressed Meta+a");
		assert.equal(await act("press", { key: "Shift+x" }), "Pressed Shift+x");
		assert.equal(await js("document.querySelector('#name').value"), "X");
		assert.equal(await logged(), "key Backspace|key Meta+a|key X");
		if (linux) {
			const field = { target: await target("Name"), text: "one two" };
			assert.equal(await act("type", field), "Typed");
			await act("press", { key: "Control+Backspace" });
			assert.equal(await js("document.querySelector('#name').value"), "one ");
			await act("press", { key: "Control+z" });
			await act("press", { key: "Control+a" });
			// Chromium cuts with this key here; the clipboard is the person's.
			const copied = await clipboard.readText();
			await act("press", { key: "Shift+Delete" });
			assert.equal(await js("document.querySelector('#name').value"), "");
			assert.equal(await clipboard.readText(), copied);
			await logged();
		}
		for (const key of ["Meta+v", "Control+Shift+C", "Enter Enter", "Meta"])
			assert.match(await act("press", { key }), /Refused/);
		// A shortcut of the app itself stays out of a tedi's reach.
		for (const key of ["Meta+w", "Meta+q", "Meta+h"])
			await act("press", { key });
		assert(window.isVisible() && !parent.isDestroyed());
		await logged();
		assert.match(
			await act("drag", { target: await target("Card"), toText: "Done" }),
			/Dropped/,
		);
		assert.equal(await logged(), "dragstart|drop card|dragend");
		assert.match(
			await act("drag", { target: await target("Knob"), toText: "End" }),
			/^Moved there/,
		);
		assert.equal(await logged(), "knob on end");
		// A drag that is given up must not click what it started on.
		for (const [toText, answer] of [
			["Under", /covers that place/],
			["Nowhere", /No visible place/],
		] as const) {
			assert.match(
				await act("drag", { target: await target("Knob"), toText }),
				answer,
			);
			assert.doesNotMatch(await logged(), /clicked/, toText);
		}
		assert.match(await act("scroll", { y: 400 }), /Now at 400 of/);
		assert.match(await act("scroll", { y: -400 }), /Now at 0 of/);
		// A long page is read from what is on screen, not from its start.
		await js(
			"document.body.insertAdjacentHTML('beforeend','<div id=long style=\"top:2000px\">Long start<br>'+'<p>word word word</p>'.repeat(600)+'<p>Long end</p></div>')",
		);
		assert.match((await snapshot()).text, /Products/);
		await act("scroll", { y: 10000 });
		await act("scroll", { y: 10000 });
		await act("scroll", { y: 10000 });
		assert.doesNotMatch((await snapshot()).text, /Products/);
		assert.match((await snapshot()).text, /Long end/);
		await js("long.remove();scrollTo(0,0)");
		assert.match(
			await act("scroll", { target: await target("First row"), y: 100 }),
			/Now at 100 of/,
		);
		assert.equal(await js("scrollY"), 0);
		void js(
			"setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<button>Ready now</button>'),500)",
		);
		assert.equal(await act("wait_for", { control: "ready now" }), "Found");
		const started = Date.now();
		assert.match(
			await act("wait_for", { text: "Never", seconds: 1 }),
			/Not there after 1 second/,
		);
		assert(Date.now() - started < 3000);
	}

	async function testFiles() {
		const upload = async () =>
			act("upload", { target: await target("Attach") });
		assert.match(await upload(), /chose no file/);
		assert.equal(await logged(), "");
		files = [picked];
		const answer = await upload();
		assert.match(answer, /added a file/);
		assert.doesNotMatch(answer, /report/, "The tedi does not learn the name");
		assert.match(asked.at(-1)!, /site\.fixture\.invalid/);
		await delay(100);
		assert.equal(await logged(), "file picked by the person");
		assert.match(
			await act("upload", { target: await target("Attach"), path: picked }),
			/Refused/,
		);
		// A click must not open the Mac's file dialog without a word.
		assert.match(
			await act("press", { target: await target("Attach"), key: "Enter" }),
			/Use upload/,
		);
		assert.match(
			await act("upload", { target: await target("Knob") }),
			/did not ask for a file/,
		);
	}

	async function testPicture() {
		// The fixture shows red only where a picture must be blacked out.
		for (const zoom of [1, 1.25]) {
			page.setZoomFactor(zoom);
			await delay(200);
			const result = await act("take_picture");
			const data = machineImageData(result);
			assert(data, result.slice(0, 200));
			const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
			const pixels = image.toBitmap();
			let red = 0;
			let black = 0;
			for (let at = 0; at < pixels.length; at += 4) {
				const [b, g, r] = pixels.subarray(at, at + 3);
				if (r! > 150 && g! < 90 && b! < 90) red++;
				if (r! < 20 && g! < 20 && b! < 20) black++;
			}
			assert.equal(red, 0, `Zoom ${zoom} shows a hidden field`);
			const { width } = image.getSize();
			const scale = (width * zoom) / 560;
			assert(black > 3 * 110 * 20 * scale * scale, `Zoom ${zoom}: ${black}`);
		}
		page.setZoomFactor(1);
		window.hide();
		const hidden = await act("take_picture");
		if (linux) assert.match(hidden, /not on screen/);
		else assert(machineImageData(hidden), "Also while hidden");
		window.showInactive();
	}

	async function testGuards() {
		// Keys stay out of a field with a secret, a closed one and another page.
		await js("shown.focus()");
		assert.match(await act("press", { key: "a" }), /Request human control/);
		assert.match(await act("press", { key: "Meta+a" }), /Request human/);
		await js("root.querySelector('input').focus()");
		assert.match(await act("press", { key: "a" }), /Request human control/);
		await js("document.querySelector('iframe').focus()");
		assert.match(await act("press", { key: "a" }), /embedded page/);
		assert.equal(
			await js("shown.value+root.querySelector('input').value"),
			"hunter2x",
		);
		assert.match(
			await act("drag", { target: await target("Name"), toText: "End" }),
			/cannot be dragged/,
		);
		// The person's click in the page stops a drag that is under way.
		await js("document.activeElement.blur();log.length=0");
		const takeOver = async (label: string, toText: string) => {
			const dragging = act("drag", { target: await target(label), toText });
			await delay(200);
			await window.webContents.executeJavaScript(
				"document.querySelector('#control').click()",
			);
			assert.match(await dragging, /Paused/);
			await delay(100);
			return logged();
		};
		assert.equal(await takeOver("Knob", "End"), "knob on knob");
		await window.webContents.executeJavaScript(
			"document.querySelector('#control').click()",
		);
		await delay(100);
		assert.doesNotMatch(await takeOver("Card", "Done"), /drop /);
		for (const [action, input] of [
			["scroll", { y: 1 }],
			["hover", { text: "Products" }],
			["press", { key: "Enter" }],
			["wait_for", { text: "Products" }],
			["take_picture", {}],
		] as const)
			assert.match(await act(action, input), /Paused/, action);
		await window.webContents.executeJavaScript(
			"document.querySelector('#control').click()",
		);
		await delay(100);
		// Taking over also ends a wait, and a file picked later goes nowhere.
		const waiting = act("wait_for", { text: "Never" });
		await delay(100);
		await window.webContents.executeJavaScript(
			"document.querySelector('#control').click()",
		);
		assert.match(await waiting, /Paused/);
		await page.loadURL("https://elsewhere.fixture.invalid/");
		assert.match(await act("take_picture"), /Paused/);
	}

	// Chromium drops input on a page that has not painted, as in a hidden window.
	async function testFreshPage() {
		for (const hidden of [true, false]) {
			if (hidden) window.hide();
			else window.showInactive();
			if (hidden && linux) {
				// Its page would get none of these, so the tedi must hear that.
				for (const [action, input] of [
					["press", { key: "a" }],
					["hover", { text: "Products" }],
					["drag", { target: await target("Card"), toText: "Done" }],
				] as const)
					assert.match(await act(action, input), /not on screen/, action);
				assert.equal(await logged(), "");
				const typed = { target: await target("Name"), text: "a" };
				assert.equal(await act("type", typed), "Typed");
				continue;
			}
			for (let load = 0; load < 4; load++) {
				await page.loadURL(page.getURL());
				await act("press", { target: await target("Name"), key: "a" });
				assert.equal(await logged(), "key a", `hidden: ${hidden}`);
				// Hidden pages take about a second for each pointer move.
				if (hidden && load) continue;
				await page.loadURL(page.getURL());
				await act("drag", { target: await target("Card"), toText: "Done" });
				assert.equal(await logged(), "dragstart|drop card|dragend");
			}
		}
		await page.loadURL(page.getURL());
	}

	await testFreshPage();
	await testActions();
	await testFiles();
	await testPicture();
	await testGuards();
	console.log("Browser actions passed");
}
setTimeout(() => {
	console.error("Browser actions took longer than a minute");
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
