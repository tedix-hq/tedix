// Run with bun run test:browser on a Mac or on Linux. Every page and video is a local fixture.
import { type TestTab, tabsOf } from "./browser-test-tabs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, Menu, WebContentsView } from "electron";
import {
	desktopBrowser,
	desktopBrowserAvailable,
} from "../../../packages/cli/src/machine-browser";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { startDesktopBrowser } from "../src/desktop-browser";

// Red is only where a tedi's recording must be black. A test turns the page
// blue while nothing may be recorded and green while something should be.
const fixture = `<!doctype html><title>Fixture</title><style>
html{background:#ddd}html.green{background:#0c0}html.blue{background:#00f}
body{margin:0;height:3000px;font:14px system-ui}body>*{position:absolute}
.secret{width:160px;height:40px;border:0;padding:0;background:#f00;color:#f00}
#spin{left:300px;top:20px;width:40px;height:40px;background:#cde;animation:spin 1s linear infinite}
@keyframes spin{to{transform:translateX(90px)}}</style>
<button style="left:10px;top:10px">Button</button><div id="spin"></div>
<input class="secret" name="password" value="hunter2" style="left:10px;top:80px">
<div id="vault" style="left:200px;top:80px"></div>
<iframe class="secret" src="https://other.fixture.invalid/frame" style="left:10px;top:160px"></iframe>
<script>vault.attachShadow({mode:"closed"}).innerHTML='<input style="width:160px;height:40px;border:0;padding:0;background:#f00">'</script>`;

async function test() {
	assert(resolve(homedir()).startsWith(resolve(tmpdir()) + "/browser-test."));
	const downloads = join(homedir(), "Downloads");
	mkdirSync(downloads);
	app.setPath("downloads", downloads);
	// Recordings in the making are this run's own: other runs share the Mac's.
	mkdirSync(join(homedir(), "tmp"));
	app.setPath("temp", join(homedir(), "tmp"));
	const parent = new BrowserWindow({ width: 800, height: 600, show: false });
	parent.showInactive();
	app.on("session-created", (session) => {
		session.protocol.handle("https", (request) => {
			const { hostname, pathname } = new URL(request.url);
			if (hostname === "videos.invalid" && pathname !== "/")
				return new Response(
					readFileSync(join(downloads, decodeURIComponent(pathname))),
				);
			return new Response(
				pathname === "/frame" ? '<body style="background:#f00">' : fixture,
				{ headers: { "Content-Type": "text/html" } },
			);
		});
	});
	dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
	const os = new WebContentsView({
		webPreferences: { partition: "fixture-os" },
	});
	parent.contentView.addChildView(os);
	os.setBounds({ x: 0, y: 0, width: 800, height: 560 });
	await os.webContents.loadURL("https://fixture.os.tedix.dev/chat");
	const chat = "a".repeat(64);
	const marker = JSON.stringify({
		organization: "studio",
		chat,
		tedi: { id: "tester", name: "Iris" },
	});
	await os.webContents.executeJavaScript(`
		document.body.innerHTML = '<button id="open" data-tedix-person-browser-action="default" style="left:10px;top:10px">Open</button><span id="chat"></span>';
		document.querySelector("#chat").dataset.tedixPersonBrowserChat = ${JSON.stringify(marker)};
	`);
	startDesktopBrowser({ mainWindow: parent, os }, console.log);
	for (let i = 0; i < 100 && !desktopBrowserAvailable(); i++) await delay(20);
	const call = async (request: Record<string, unknown>, id = "tester") => {
		const checked = parseMachineToolInput("browser_tab", request);
		assert(checked.ok);
		return desktopBrowser("studio")(checked.input, {
			requestedBy: { type: "tedi", id },
			callId: "test",
			commandSession: chat,
		});
	};
	async function waitFor(check: () => unknown, tries = 300) {
		for (let i = 0; i < tries; i++) {
			if (await check()) return;
			await delay(20);
		}
		assert.fail(`Never happened: ${check}`);
	}
	const pageOf = (window: TestTab) =>
		(window.contentView.children[0] as Electron.WebContentsView).webContents;
	const paint = (page: Electron.WebContents, color: string) =>
		page.executeJavaScript(`document.documentElement.className="${color}"`);
	const click = (window: TestTab, id: string) =>
		window.webContents.executeJavaScript(
			`document.querySelector(${JSON.stringify(id)}).click()`,
		);
	const recordingShown = (window: TestTab) =>
		window.webContents.executeJavaScript(
			'document.querySelector("#recording").checkVisibility()',
		);
	const tabBar = (name: string) =>
		os.webContents.executeJavaScript(
			`document.documentElement.getAttribute("${name}")`,
		);
	const videos = () => readdirSync(downloads);
	// At least 20 s: the app itself gives a recording 15 s to start, and then
	// reports it as failed, so this waits out no fault.
	const VIDEO_TRIES = 1000;
	const kept = () =>
		readdirSync(app.getPath("temp")).filter(
			(name) =>
				name.startsWith("tedix-recording-") &&
				existsSync(join(app.getPath("temp"), name, "video")),
		);
	/** Does what starts a recording, then waits until some of it is kept. */
	async function recording(start: () => Promise<unknown>) {
		const before = kept();
		await start();
		await waitFor(
			() => kept().some((name) => !before.includes(name)),
			VIDEO_TRIES,
		);
	}

	const player = new BrowserWindow({
		show: false,
		webPreferences: { partition: "fixture-player" },
	});
	await player.loadURL("https://videos.invalid/");
	/** Plays a video and counts the pictures that show each color. */
	async function watch(path: string) {
		assert.equal(dirname(path), downloads);
		assert.match(basename(path), /^Tedix recording .*\.mp4$/);
		const seen = await player.webContents.executeJavaScript(`(async () => {
			const response = await fetch(${JSON.stringify(`/${encodeURIComponent(basename(path))}`)});
			const video = document.createElement("video");
			video.src = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "video/mp4" }));
			await new Promise((done, failed) => { video.onloadeddata = done; video.onerror = () => failed(Error(video.error.message)); });
			const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
			const context = canvas.getContext("2d", { willReadFrequently: true });
			const seen = { seconds: video.duration, width: canvas.width, height: canvas.height, pictures: 0, red: 0, green: 0, blue: 0, black: 0 };
			for (let at = 0; at < video.duration; at += 0.1) {
				video.currentTime = at;
				await new Promise((done) => { video.onseeked = done; });
				context.drawImage(video, 0, 0);
				const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
				let [red, green, blue, black] = [0, 0, 0, 0];
				for (let i = 0; i < data.length; i += 4) {
					const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
					if (r > 150 && g < 90 && b < 90) red++;
					if (g > 130 && r < 90 && b < 90) green++;
					if (b > 150 && r < 90 && g < 90) blue++;
					if (r < 25 && g < 25 && b < 25) black++;
				}
				const some = data.length / 4 / 1000;
				seen.pictures++;
				seen.red += red > some; seen.green += green > some;
				seen.blue += blue > some; seen.black += black > some;
			}
			return seen;
		})()`);
		console.log(JSON.stringify(seen));
		return seen as Record<
			"seconds" | "width" | "pictures" | "red" | "green" | "blue" | "black",
			number
		>;
	}
	const pathIn = (answer: string) => {
		const found = /as (\/.*\.mp4)$/.exec(answer)?.[1];
		assert(found, answer);
		return found;
	};

	/** A tab that a tedi asked to open. */
	async function testAgentTab() {
		const { tab } = JSON.parse(
			await call({ action: "open", url: "https://site.fixture.invalid/" }),
		);
		const window = tabsOf(parent)[0]!;
		const page = pageOf(window);
		const act = (action: string, input = {}) => call({ action, tab, ...input });
		const control = () => click(window, "#control");
		await assert.rejects(call({ action: "record_video", tab }, "someone"));
		assert.match(await act("stop_recording"), /not recording/);
		assert.match(await act("record_video"), /^Recording/);
		const started = Date.now();
		assert.match(await act("record_video"), /already/);
		assert(await recordingShown(window));
		await waitFor(
			async () => (await tabBar("data-tedix-desktop-browser")) === "recording",
		);
		// The fields move under the picture while it is taken.
		for (const y of [30, -30, 60, -60, 45, -45]) {
			await act("scroll", { y });
			await delay(150);
		}
		void page.executeJavaScript(
			"scroller=setInterval(()=>scrollTo(0,40+40*Math.sin(Date.now()/200)),16)",
		);
		await delay(1200);
		await page.executeJavaScript("clearInterval(scroller);scrollTo(0,0)");
		assert.match(await act("hover", { text: "Button" }), /Hovering/);
		await delay(600);
		// What the person does while in control stays out.
		await control();
		await paint(page, "blue");
		await delay(1500);
		await paint(page, "");
		await delay(50);
		await control();
		await delay(500);
		await paint(page, "green");
		const path = pathIn(await act("stop_recording"));
		const lasted = (Date.now() - started) / 1000;
		assert(!(await recordingShown(window)));
		assert.equal(pathIn(await act("stop_recording")), path);
		const seen = await watch(path);
		assert.equal(seen.red, 0, "A hidden field shows");
		assert.equal(seen.blue, 0, "The person's turn shows");
		assert(seen.green > 0, "The last step shows");
		assert(seen.black > seen.pictures * 0.9, "The fields are blacked out");
		// A busy Mac takes longer over each step, but the person's turn still pauses.
		assert(
			seen.seconds > 2 && seen.seconds < lasted - 0.5,
			`${seen.seconds} seconds of ${lasted}`,
		);
		const showsRed = (shot: string) =>
			player.webContents.executeJavaScript(`(async () => {
				const image = await createImageBitmap(await (await fetch(${JSON.stringify(shot)})).blob());
				const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
				context.drawImage(image, 0, 0);
				const { data } = context.getImageData(0, 0, image.width, image.height);
				let red = 0;
				for (let i = 0; i < data.length; i += 4)
					if (data[i] > 150 && data[i + 1] < 90 && data[i + 2] < 90) red++;
				return red > data.length / 4000;
			})()`);
		// A picture right after a scroll may still show the page where it was, so
		// the page scrolls just before each of these.
		const capture = page.capturePage;
		for (let i = 0; i < 20; i++) {
			// Only the picture taken before the first look scrolls the page.
			page.capturePage = async (...options) => {
				page.capturePage = capture;
				const picture = await page.capturePage(...options);
				await page.executeJavaScript(`scrollTo(0,${i % 2 ? 0 : 60})`);
				return picture;
			};
			const shot = await act("take_picture");
			assert(shot.startsWith("data:image/jpeg"), shot);
			assert(
				!(await showsRed(shot)),
				`A hidden field shows in screenshot ${i}`,
			);
		}
		// The page's own thread is busy while the picture moves under it, so its
		// next look can still be the one from before the picture.
		const moves = [
			// A scroll the app hears nothing of: only the page can tell.
			"unheard wheel",
			"wheel",
			"there and back",
			"animation",
		] as const;
		const emit = page.emit;
		const busyWhile = (move: (typeof moves)[number], passed = 0) => {
			const wheel = (deltaY: number) =>
				page.sendInputEvent({
					type: "mouseWheel",
					x: 300,
					y: 300,
					deltaX: 0,
					deltaY,
					canScroll: true,
					hasPreciseScrollingDeltas: true,
				});
			page.capturePage = async (...options) => {
				if (passed-- > 0) return capture.apply(page, options);
				page.capturePage = capture;
				// An animation waits to start; the page keeps drawing until then.
				await page.executeJavaScript(`
					scrollTo(0,0);
					document.getAnimations().forEach((a)=>a.id&&a.cancel());
					${move === "animation" ? `for(const e of document.querySelectorAll(".secret,#vault"))e.animate([{transform:"translateY(70px)"},{transform:"translateY(70px)"}],{delay:250,duration:60000}).id="move";` : ""}
					window.draws??=(function draw(){document.body.dataset.at=performance.now();requestAnimationFrame(draw)})()??1;
					setTimeout(()=>{const until=Date.now()+3000;while(Date.now()<until);},50);
				`);
				await delay(100);
				if (move === "unheard wheel")
					page.emit = ((name: string, ...rest: unknown[]) =>
						name !== "input-event" &&
						emit.call(page, name, ...rest)) as typeof page.emit;
				if (move !== "animation") wheel(-60);
				await delay(300);
				const picture = await page.capturePage(...options);
				if (move === "there and back") wheel(60);
				return picture;
			};
		};
		const still = () => {
			page.emit = emit;
			return page.executeJavaScript(
				"document.getAnimations().forEach((a)=>a.id&&a.cancel());scrollTo(0,0)",
			);
		};
		for (const move of moves) {
			await still();
			await delay(500);
			// A screenshot first takes a picture only to make the page paint.
			busyWhile(move, 1);
			const shot = await act("take_picture");
			assert(shot.startsWith("data:image/jpeg"), shot);
			assert(!(await showsRed(shot)), `A hidden field shows after ${move}`);
		}
		await still();
		await recording(() => act("record_video"));
		for (const move of moves) {
			await still();
			await delay(700);
			busyWhile(move);
			// A recorder that waited for a busy page waits longer for its next.
			for (let i = 0; i < 300 && page.capturePage !== capture; i++)
				await delay(100);
			assert.equal(page.capturePage, capture);
			await delay(1500);
		}
		await still();
		const busy = await watch(pathIn(await act("stop_recording")));
		assert.equal(busy.red, 0, "A hidden field shows on a busy page");
		await act("record_video");
		await delay(500);
		await act("close");
		await waitFor(() => videos().length === 3, VIDEO_TRIES);
	}

	/** A tab the person opened: their own recordings, and a tedi's. */
	async function testPersonTab() {
		let menu: Electron.MenuItemConstructorOptions[] = [];
		const build = Menu.buildFromTemplate;
		Menu.buildFromTemplate = (template) => {
			menu = template as typeof menu;
			const built = build(template);
			built.popup = () => {};
			return built;
		};
		parent.focus();
		os.webContents.focus();
		const { x, y } = await os.webContents.executeJavaScript(
			"(({x,y})=>({x:Math.round(x)+5,y:Math.round(y)+5}))(document.querySelector('#open').getBoundingClientRect())",
		);
		for (const type of ["mouseDown", "mouseUp"] as const)
			os.webContents.sendInputEvent({
				type,
				x,
				y,
				button: "left",
				clickCount: 1,
			});
		await waitFor(() => tabsOf(parent).length === 1);
		const window = tabsOf(parent)[0]!;
		const page = pageOf(window);
		await waitFor(() => !window.webContents.isLoading());
		const go = async (url: string) => {
			await window.webContents.executeJavaScript(
				`document.querySelector("#address").value=${JSON.stringify(url)};document.querySelector("#navigation").requestSubmit()`,
			);
			await waitFor(() => page.getURL() === url && !page.isLoading());
		};
		async function choose(label: string) {
			menu = [];
			await click(window, 'a[href$="/menu"]');
			await waitFor(() => menu.length);
			const item = menu.find((item) => item.label === label);
			assert(item?.enabled, `${label} is offered`);
			(item.click as () => void)();
		}
		const marked = async () =>
			JSON.parse(await tabBar("data-tedix-person-browser")).tabs[0]?.recording;
		const added = async (before: string[]) => {
			await waitFor(() => videos().length > before.length, VIDEO_TRIES);
			return join(
				downloads,
				videos().find((name) => !before.includes(name))!,
			);
		};
		// Without a place in the OS page the tab is hidden, and Linux draws no
		// hidden window.
		const linux = process.platform === "linux";
		const dock = async (shown: boolean) => {
			await os.webContents.executeJavaScript(`{
				document.querySelector("#slot")?.remove();
				const { selected } = JSON.parse(document.documentElement.getAttribute("data-tedix-person-browser"));
				if (${shown}) document.body.insertAdjacentHTML("beforeend", '<div id="slot" data-tedix-person-browser-slot="' + selected + '" style="position:absolute;left:200px;top:40px;width:560px;height:480px"></div>');
			}`);
			await waitFor(() => window.isVisible() === shown);
		};
		// The page hears of a new tab a moment after it opens.
		await waitFor(async () => (await marked()) === false);
		if (linux) await dock(true);
		await go("https://first.fixture.invalid/");
		let before = videos();
		await recording(() => choose("Record this tab"));
		await waitFor(() => recordingShown(window));
		await waitFor(marked);
		await go("https://second.fixture.invalid/");
		await paint(page, "green");
		window.setSize(700, 300);
		await delay(700);
		await choose("Stop recording");
		const own = await watch(await added(before));
		assert(own.green > 0, "The person's recording follows them to a new site");
		assert(own.red > 0, "It shows the page as the person sees it");
		await waitFor(async () => !(await marked()));

		await waitFor(() =>
			window.webContents.executeJavaScript(
				'document.querySelector("#offer").checkVisibility()',
			),
		);
		const list = async () => JSON.parse(await call({ action: "list" })).tabs;
		assert.deepEqual(await list(), []);
		// Stopped before its first picture, a recording still waits for one.
		before = videos();
		await choose("Record this tab");
		await waitFor(marked);
		await choose("Stop recording");
		await watch(await added(before));
		await waitFor(async () => !(await marked()));

		// A tedi does not get to stop or end the person's recording.
		await paint(page, "");
		await choose("Record this tab");
		await waitFor(marked);
		await click(window, "#offer");
		await waitFor(async () => (await list()).length === 1);
		let [{ tab }] = await list();
		assert.match(await call({ action: "record_video", tab }), /already/);
		assert.match(await call({ action: "stop_recording", tab }), /not record/);
		before = videos();
		await click(window, "#stop");
		await delay(300);
		assert(await marked());
		await click(window, "#recording");
		await added(before);

		await click(window, "#offer");
		await waitFor(async () => (await list()).length === 1);
		[{ tab }] = await list();
		before = videos();
		window.hide();
		if (linux) {
			await dock(false);
			const hidden = await call({ action: "record_video", tab });
			assert.match(hidden, /not on screen/);
			await dock(true);
		}
		assert.match(await call({ action: "record_video", tab }), /^Recording/);
		await delay(600);
		await click(window, "#stop");
		await paint(page, "blue");
		const shared = await watch(await added(before));
		assert.equal(shared.blue, 0, "Nothing shows after the share ended");
		assert.equal(shared.red, 0);
		await assert.rejects(call({ action: "stop_recording", tab }));
		await assert.rejects(call({ action: "record_video", tab }));
		await waitFor(async () => !(await marked()));
		await delay(300);
		assert.equal(videos().length, before.length + 1);

		await recording(() => choose("Record this tab"));
		await waitFor(() => recordingShown(window));
		before = videos();
		page.close();
		await watch(await added(before));
	}
	await testAgentTab();
	await testPersonTab();
	console.log("Browser recording passed");
}
setTimeout(() => {
	console.error("Browser recording took longer than three minutes");
	app.exit(1);
}, 180_000);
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
