// From apps/desktop, run: env -u ELECTRON_RUN_AS_NODE node_modules/.bin/electron scripts/probe-mac-control.cjs
// Optional ARENA points at MiniSkydive/skydive-arena. This checks renderer
// interruptions, not recognition quality, physical input or an Arena score.
const { app, BrowserWindow, ipcMain, session } = require("electron");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const root =
	process.env.CONTROL_APP ||
	join(
		homedir(),
		"Applications/Tedix Local Build.app/Contents/Resources/app.asar",
	);
const profile = mkdtempSync(join(tmpdir(), "tedix-voice-"));
app.setPath("userData", profile);
app.dock?.hide();
app.on("quit", () => rmSync(profile, { recursive: true, force: true }));
app.on("window-all-closed", () => {});
function cases() {
	if (!process.env.ARENA)
		return [{ name: "tone", pcm: null, words: "I want a strawberry instead." }];
	const dir = join(process.env.ARENA, "voice");
	const { clips } = JSON.parse(
		readFileSync(join(dir, "manifest.json"), "utf8"),
	);
	// Parse only the data. Never execute scripts from the checkout.
	const source = readFileSync(join(dir, "en.js"), "utf8");
	const marker = "ArenaClips.en=";
	const audio = JSON.parse(
		source.slice(
			source.indexOf(marker) + marker.length,
			source.lastIndexOf("}") + 1,
		),
	);
	return ["3", "0", "1", "2", "4", "5", "swap", "restore"].map((id) => {
		const name = "box_" + id;
		const pcm = audio[name],
			words = clips["en." + name].text;
		if (!pcm || !words) throw Error("Missing Arena clip " + name);
		return { name, pcm, words };
	});
}
async function until(test) {
	const deadline = Date.now() + 6000;
	while (!(await test())) {
		if (Date.now() > deadline) throw Error("Timed out: " + test);
		await wait(25);
	}
}
function setupMedia() {
	const canvas = document.createElement("canvas");
	canvas.width = 800;
	canvas.height = 600;
	const ctx = canvas.getContext("2d");
	setInterval(() => ctx.fillText("Sample", 30, 20), 100);
	navigator.mediaDevices.getDisplayMedia = async () =>
		(window.screenStream = canvas.captureStream(10));
	navigator.mediaDevices.getUserMedia = async () => {
		const audio = new AudioContext(),
			dest = audio.createMediaStreamDestination();
		window.speak = (pcm) => {
			const src = pcm ? audio.createBufferSource() : audio.createOscillator();
			if (pcm) {
				const data = Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0));
				const samples = new Int16Array(data.buffer);
				src.buffer = audio.createBuffer(1, samples.length, 24000);
				src.buffer.copyToChannel(
					Float32Array.from(samples, (x) => x / 32768),
					0,
				);
			}
			src.connect(dest);
			const start = Date.now();
			const playback = new Promise((resolve) => {
				src.onended = () => resolve({ start, end: Date.now() });
			});
			src.start();
			if (!pcm) src.stop(audio.currentTime + 0.55);
			return playback;
		};
		return (window.mic = dest.stream);
	};
	document.getElementById("start").click();
}
// Exercise the checkout's real controller with the selected app's preload
// and page. Opening signed out avoids credentials, capture and model calls.
async function checkStartup() {
	if (process.platform !== "darwin") return;
	const entry = join(profile, "controller.cjs");
	execFileSync(
		"bun",
		[
			"build",
			"src/mac-assist.ts",
			"--target=node",
			"--format=cjs",
			"--external=electron",
			"--define",
			'DESKTOP_CHANNEL="local"',
			"--outfile",
			entry,
		],
		{ cwd: join(__dirname, "..") },
	);
	const { createMacAssist } = require(entry);
	const controller = createMacAssist(root, undefined, () => "signed-out");
	let panel;
	app.once("browser-window-created", (_, win) => {
		panel = win;
		win.setOpacity(0);
		win.setIgnoreMouseEvents(true);
	});
	try {
		controller.open();
		if (!panel) throw Error("Control Mac did not create its window");
		await until(
			() =>
				panel.isVisible() &&
				panel.webContents.executeJavaScript(
					"document.getElementById('run')?.disabled === false && document.getElementById('start')?.hidden === true",
				),
		);
		console.log("Control Mac startup passed");
	} finally {
		panel?.destroy();
	}
}

async function run() {
	session.defaultSession.setPermissionRequestHandler((_, __, reply) =>
		reply(false),
	);
	session.defaultSession.webRequest.onBeforeRequest(
		{ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
		(_, reply) => reply({ cancel: true }),
	);
	await checkStartup();
	const clips = cases();
	let passed = true;
	for (const [i, clip] of clips.entries()) {
		if (!(await check(clip, false, i === 0 ? 3 : 0))) passed = false;
	}
	// The planning cases hold the reply until speech has interrupted it.
	// Also race the reply against speech before an automatic approval.
	for (const clip of clips.filter(
		(c) => c.name === "box_5" || c.name === "box_swap",
	))
		if (!(await check(clip, false, 0, true))) passed = false;
	if (!(await check(clips[0], true, 0))) passed = false;
	return passed ? 0 : 1;
}
async function check(
	{ name, pcm, words },
	running,
	initial,
	approving = false,
) {
	const phase = running ? "acting" : approving ? "approving" : "planning";
	const heard = [],
		plans = [],
		approved = [],
		cancelled = [];
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});

	const handlers = {
		options: () => ({
			cloud: true,
			model: "",
			models: [],
			resource: "",
			teach: false,
			automatic: true,
			choices: { browser: ["Safari"], editor: ["TextEdit"] },
			browser: "Safari",
			editor: "TextEdit",
		}),
		access: () => true,
		screenRefused: () => false,
		waitForScreenAlert: () => false,
		share: () => true,
		connect: () => ({ ready: true }),
		compact: () => true,
		height: () => {},
		handoff: () => undefined,
		done: () => {},
		drop: () => {},
		end: () => {},
		timing: () => {},
		listen: () => {
			heard.push(Date.now());
			return heard.length <= initial
				? "Check the number"
				: heard.length === initial + 1
					? "Choose a pear"
					: words;
		},
		planStep: async (_, { input }) => {
			plans.push({ task: input.task, at: Date.now() });
			let request = { message: "done: Checked" };
			if (plans.length === initial + 1) {
				if (!running) await held;
				request = {
					ticket: "stale",
					description: "Choose a pear",
					automatic: true,
					own: [{ x: 480, y: 480, width: 40, height: 40 }],
				};
			}
			// Before 0da437a453 the renderer read the request fields directly.
			return {
				...request,
				timing: { freshnessMs: 0, completionMs: 0 },
				request,
			};
		},
		approve: async (_, { ticket }) => {
			approved.push(ticket);
			if (running) await held;
			return { outcome: "Action sent" };
		},
		"cancel-actions": () => cancelled.push(Date.now()),
	};
	for (const [name, fn] of Object.entries(handlers))
		ipcMain.handle("mac-assist:" + name, fn);
	const win = new BrowserWindow({
		show: false,
		frame: false,
		width: 400,
		height: 448,
		webPreferences: {
			backgroundThrottling: false,
			preload: join(root, "out/mac-assist-preload.cjs"),
		},
	});
	const js = (s) => win.webContents.executeJavaScript(s, true);
	try {
		await win.loadFile(join(root, "mac-assist.html"));
		await until(() =>
			js(
				"!document.getElementById('start').disabled && document.getElementById('model').hidden",
			),
		);
		await js(`(${setupMedia.toString()})()`);
		// The label changes before the audio listener receives its first frame.
		await until(() =>
			js(
				"!!window.speak && document.getElementById('label').textContent.includes('Listening') && document.body.style.getPropertyValue('--level') !== ''",
			),
		);
		const delays = [];
		for (let i = 0; i <= initial; i++) {
			await wait(300);
			const { end } = await js("speak()");
			await until(() => plans.length > i);
			delays.push(heard[i] - end);
		}
		if (running) await until(() => approved.length === 1);
		const before = cancelled.length;
		if (approving) release();
		const { start, end } = await js("speak(" + JSON.stringify(pcm) + ")");
		const cancelAt = cancelled[before];
		const interruptedDuringSpeech = cancelAt >= start && cancelAt <= end;
		release();
		await wait(2200);
		await js("document.getElementById('mute').click()");
		const muted = await js("!mic.getAudioTracks()[0].enabled");
		await js("document.getElementById('stop').click()");
		await until(() =>
			js(
				"[mic,screenStream].every(s=>s.getTracks().every(t=>t.readyState==='ended'))",
			),
		);
		// A dispatched action cannot be undone. Reject every follow-up for that task.
		const correction = plans
			.slice(initial + 1)
			.find(({ task }) => task.includes(words));
		const corrected = plans.length === initial + 2 && correction !== undefined;
		const passed =
			interruptedDuringSpeech &&
			approved.length === (running ? 1 : 0) &&
			corrected &&
			muted;
		console.log(
			JSON.stringify({
				input: name,
				phase,
				passed,
				cancelMs: interruptedDuringSpeech ? cancelAt - start : null,
				correctedPlanMs: correction ? correction.at - end : null,
				delays,
				heard: heard.length,
				plans: plans.map(({ task }) => task),
				interruptedDuringSpeech,
				approved,
				corrected,
				muted,
				tracksEnded: true,
			}),
		);
		return passed;
	} catch (error) {
		console.log(
			JSON.stringify({
				input: name,
				phase,
				passed: false,
				error: error.message,
				heard: heard.length,
				plans: plans.map(({ task }) => task),
				approved,
			}),
		);
		return false;
	} finally {
		release();
		win.destroy();
		for (const key of Object.keys(handlers))
			ipcMain.removeHandler("mac-assist:" + key);
	}
}
app
	.whenReady()
	.then(run)
	.then((code) => app.exit(code))
	.catch((error) => {
		console.error(error);
		app.exit(2);
	});
