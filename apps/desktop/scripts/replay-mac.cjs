// Run only in a disposable macOS VM. See scripts/replay-mac.md.
const {
	app,
	BrowserWindow,
	systemPreferences,
	desktopCapturer,
} = require("electron");
const { execFileSync } = require("node:child_process");
const {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	appendFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createServer } = require("node:http");
const { setTimeout: wait } = require("node:timers/promises");
const { createMacAssist } = require("./out/controller.cjs");
const { macInput } = require("./out/input.cjs");
if (
	execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
		encoding: "utf8",
	}).trim() !== "1" ||
	!process.argv.includes("--test-desktop")
)
	throw Error("Requires a test VM");
const profile = mkdtempSync(join(tmpdir(), "voice-"));
app.setPath("userData", profile);
app.on("quit", () => rmSync(profile, { recursive: true, force: true }));
app.on("window-all-closed", () => {});
const report = join(__dirname, "results.jsonl");
writeFileSync(report, "");
const log = (row) => appendFileSync(report, JSON.stringify(row) + "\n");
const input = macInput(__dirname);
const front = async () =>
	(await input.snapshot(AbortSignal.timeout(2000))).name;
async function tabs() {
	const pages = await (
		await fetch("http://127.0.0.1:9222/json/list", {
			signal: AbortSignal.timeout(2000),
		})
	).json();
	return pages.filter((p) => p.type === "page").length;
}
async function until(test, ms = 12000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await test()) return true;
		await wait(80);
	}
	return false;
}
async function run() {
	if (
		!systemPreferences.isTrustedAccessibilityClient(false) ||
		systemPreferences.getMediaAccessStatus("screen") !== "granted"
	)
		throw Error("Check test VM permissions");
	let plans = 0;
	const server = createServer((req, res) => {
		req.resume();
		res.setHeader("Content-Type", "application/json");
		const routes = {
			"/api/ps": { models: [] },
			"/api/version": { version: "0.30.0" },
			"/api/tags": { models: [{ name: "check:1" }] },
			"/api/show": { capabilities: ["completion", "vision"] },
		};
		if (!routes[req.url]) {
			plans++;
			log({ unexpected: req.url });
			res.writeHead(400);
		}
		res.end(JSON.stringify(routes[req.url] ?? {}));
	});
	await new Promise((ok, fail) =>
		server.once("error", fail).listen(11434, "127.0.0.1", ok),
	);
	writeFileSync(
		join(profile, "mac-assist.json"),
		JSON.stringify({
			routine: true,
			acrossApps: true,
			speak: false,
			display: "main",
		}),
	);
	const { ipcMain } = require("electron");
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (name, fn) =>
		handle(name, async (...args) => {
			const response = await fn(...args);
			if (name.endsWith(":prepareStep")) log({ partial: args[1].task });
			if (name.endsWith(":pcm"))
				for (const event of response)
					if (event.type === "final") log({ transcript: event.text });
			if (/:(listen|planStep|approve)$/.test(name)) {
				const decision = response?.request ?? response?.outcome ?? response;
				log({
					name,
					result:
						typeof decision === "string"
							? decision
							: (decision?.message ?? decision?.description),
					automatic: decision?.automatic,
				});
			}
			return response;
		});
	const control = createMacAssist(__dirname);
	control.open();
	const panel = BrowserWindow.getAllWindows()[0];
	const js = (code) => panel.webContents.executeJavaScript(code, true);
	const state = () => js("document.body.innerText.slice(0,350)");
	await new Promise((ok) => panel.webContents.once("did-finish-load", ok));
	if (!(await until(() => js("!start.disabled && !start.hidden"))))
		throw Error(await state());
	log({ startup: await state() });
	await js(`navigator.mediaDevices.getUserMedia=async()=>{
const context=new AudioContext(),dest=context.createMediaStreamDestination();
await context.resume();
window.sayClip=async data=>{
const source=context.createBufferSource();
source.buffer=await context.decodeAudioData(Uint8Array.from(atob(data),c=>c.charCodeAt(0)).buffer);
source.connect(dest);source.start();
return new Promise(ok=>source.onended=()=>ok(Date.now()));
};
window.testTrack=dest.stream.getAudioTracks()[0];
return dest.stream;
};
window.reviews=0;
new MutationObserver(()=>{if(!review.hidden)window.reviews++}).observe(review,{attributes:true,attributeFilter:["hidden"]});
start.click()`);
	if (!(await until(() => js("!!window.sayClip && !mute.hidden"))))
		throw Error(await state());
	execFileSync("/usr/bin/open", ["-a", "Calculator"]);
	if (!(await until(async () => (await front()) === "Calculator")))
		throw Error("Setup could not focus Calculator");
	await wait(500);
	const scenarios = JSON.parse(
		readFileSync(join(__dirname, "suite", "cases.json"), "utf8"),
	);
	let failures = 0;
	let attempted = 0;
	for (const [i, { words, target, newTab, clip }] of scenarios.entries()) {
		const expected = newTab
			? "Google Chrome"
			: target === "Google Chrome"
				? "Calculator"
				: "Google Chrome";
		const ready = async () =>
			newTab ? (await front()) === target : (await front()) !== target;
		if (!(await ready())) {
			log({ reset: expected, case: i });
			execFileSync("/usr/bin/open", ["-a", expected]);
			if (!(await until(ready))) throw Error("Could not reset focus");
			await wait(500);
		}
		attempted++;
		const before = await front(),
			count = await tabs(),
			prior = plans,
			reviews = await js("window.reviews");
		const audio = readFileSync(
			join(__dirname, "suite", clip + ".wav"),
		).toString("base64");
		const end = await js("window.sayClip(" + JSON.stringify(audio) + ")");
		const changed = await until(
			async () =>
				(await front()) === target && (!newTab || (await tabs()) === count + 1),
			4500,
		);
		const latency = Date.now() - end;
		await wait(450);
		const after = await front(),
			delta = (await tabs()) - count,
			prompts = (await js("window.reviews")) - reviews;
		const pass =
			changed &&
			after === target &&
			delta === Number(!!newTab) &&
			!prompts &&
			prior === plans;
		log({
			words,
			before,
			after,
			delta,
			latency,
			prompts,
			plans: plans - prior,
			pass,
			state: await state(),
		});
		if (!pass) {
			failures++;
			const [screen] = await desktopCapturer.getSources({
				types: ["screen"],
				thumbnailSize: { width: 1080, height: 675 },
			});
			writeFileSync(join(__dirname, i + ".png"), screen.thumbnail.toPNG());
			if (await js("!review.hidden")) break;
		}
	}
	const stopped = await js(`(()=>{
mute.click();
const muted=mute.getAttribute("aria-pressed")==="true" && !testTrack.enabled;
document.getElementById("stop").click();
return muted && testTrack.readyState==="ended";
})()`);
	if (!stopped) throw Error("Mute or Stop left the microphone active");
	log({ failures, attempted, total: scenarios.length });
	return failures ? 1 : 0;
}
app
	.whenReady()
	.then(run)
	.then((code) => app.exit(code))
	.catch((error) => {
		log({ error: String(error) });
		app.exit(2);
	});
