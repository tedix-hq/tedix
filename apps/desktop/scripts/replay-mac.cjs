// Run only in a disposable macOS VM. See scripts/replay-mac.md.
const { execFile, execFileSync } = require("node:child_process");
if (
	!process.argv.includes("--test-desktop") ||
	execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
		encoding: "utf8",
	}).trim() !== "1"
)
	throw Error("Requires a test VM");

const {
	app,
	BrowserWindow,
	systemPreferences,
	desktopCapturer,
} = require("electron");
const {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	appendFileSync,
	existsSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createServer } = require("node:http");
const { setTimeout: wait } = require("node:timers/promises");
const { promisify } = require("node:util");
const { createMacAssist } = require("./out/controller.cjs");
const { macInput } = require("./out/input.cjs");
const { replayTiming } = require("./out/replay-timing.cjs");
const profile = mkdtempSync(join(tmpdir(), "voice-"));
app.setPath("userData", profile);
app.on("quit", () => rmSync(profile, { recursive: true, force: true }));
app.on("window-all-closed", () => {});
const report = join(__dirname, "results.jsonl");
writeFileSync(report, "");
const log = (row) => appendFileSync(report, JSON.stringify(row) + "\n");
const input = macInput(__dirname);
const suite = join(__dirname, "suite");
const calculatorCase = join(suite, "calculator.json");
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
async function stubPlanner(unexpected) {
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
			unexpected();
			log({ unexpected: req.url });
			res.writeHead(400);
		}
		res.end(JSON.stringify(routes[req.url] ?? {}));
	});
	await new Promise((ok, fail) =>
		server.once("error", fail).listen(11434, "127.0.0.1", ok),
	);
}
async function runCalculator(scenario, js, play, audit, beginTiming) {
	const { pid } = await input.snapshot(AbortSignal.timeout(2000));
	const helper = join(__dirname, "out", "replay-calculator");
	const exec = promisify(execFile);
	const read = async () => {
		const { stdout } = await exec(helper, [String(pid)], {
			timeout: 2000,
		});
		return stdout.trim() || null;
	};
	execFileSync(helper, ["seed"], { timeout: 2000 });
	if (!(await until(async () => (await read()) === scenario.start, 5000)))
		throw Error(
			`Could not verify seeded Calculator AX display ${scenario.start}`,
		);
	log({ calculatorStart: scenario.start, model: scenario.model });

	const voice = () =>
		js(`({
			reviews: Math.max(window.reviews, Number(!review.hidden)),
			sameTrack: window.microphones === 1 && testTrack.readyState === "live" && testTrack.enabled,
			listening: !mute.hidden && document.body.dataset.state === "listening"
		})`);
	const uninterrupted = ({ sameTrack, reviews }) =>
		sameTrack && !reviews && audit().connections === 1;
	let wantedBefore = scenario.start;
	for (const [i, { words, expected, clip }] of scenario.turns.entries()) {
		const before = await read();
		const prior = audit();
		const ready = await voice();
		if (before !== wantedBefore || !ready.listening || !uninterrupted(ready))
			throw Error(
				`Calculator turn ${i + 1} cannot start in the original session (display: ${before})`,
			);
		const timing = beginTiming();
		const end = await play(clip);
		let latency = null;
		let after = before;
		const finished = await until(
			() =>
				timing.verify(async () => {
					after = await read();
					if (after === expected && latency === null)
						latency = Date.now() - end;
					const current = await voice();
					const now = audit();
					return (
						!uninterrupted(current) ||
						(after === expected &&
							current.listening &&
							now.transcripts > prior.transcripts &&
							now.plans > prior.plans)
					);
				}),
			30_000,
		);
		const current = await timing.verify(voice);
		const now = audit();
		const plans = now.plans - prior.plans;
		const pass =
			finished &&
			after === expected &&
			current.listening &&
			uninterrupted(current) &&
			now.transcripts > prior.transcripts &&
			plans > 0;
		log({
			turn: i + 1,
			words,
			before,
			expected,
			after,
			latency,
			elapsedMs: Date.now() - end,
			prompts: current.reviews,
			sameSession: current.sameTrack && now.connections === 1,
			plans,
			pass,
			timing: timing.result(before === expected ? null : latency),
		});
		if (!pass) return 1;
		wantedBefore = expected;
	}
	return 0;
}
async function run() {
	if (
		!systemPreferences.isTrustedAccessibilityClient(false) ||
		systemPreferences.getMediaAccessStatus("screen") !== "granted"
	)
		throw Error("Check test VM permissions");
	const calculator = existsSync(calculatorCase)
		? JSON.parse(readFileSync(calculatorCase, "utf8"))
		: undefined;
	let plans = 0;
	let transcripts = 0;
	let connections = 0;
	let timing;
	const beginTiming = () => (timing = replayTiming());
	if (calculator) {
		// Observe the real planner's requests without changing its transport.
		const fetchModel = globalThis.fetch;
		globalThis.fetch = async (url, options) => {
			if (url !== "http://127.0.0.1:11434/api/chat")
				return fetchModel(url, options);
			const fetchResponse = () => fetchModel(url, options);
			const response = await (timing
				? timing.request(fetchResponse)
				: fetchResponse());
			if (response.ok) plans++;
			return response;
		};
	} else {
		await stubPlanner(() => plans++);
	}
	writeFileSync(
		join(profile, "mac-assist.json"),
		JSON.stringify({
			routine: true,
			acrossApps: true,
			speak: false,
			display: "main",
			model: calculator?.model,
		}),
	);
	const { ipcMain } = require("electron");
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (name, fn) =>
		handle(name, async (...args) => {
			if (name.endsWith(":connect")) connections++;
			const response = await fn(...args);
			if (name === "mac-assist:timing") timing?.controller(args[1]);
			if (name.endsWith(":prepareStep")) log({ partial: args[1].task });
			if (name.endsWith(":pcm"))
				for (const event of response)
					if (event.type === "final") {
						transcripts++;
						log({ transcript: event.text });
					}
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
	const play = (clip) => {
		const audio = readFileSync(join(suite, clip + ".wav")).toString("base64");
		return js("window.sayClip(" + JSON.stringify(audio) + ")");
	};
	await new Promise((ok) => panel.webContents.once("did-finish-load", ok));
	if (!(await until(() => js("!start.disabled && !start.hidden"))))
		throw Error(await state());
	if (calculator && (await js("model.value")) !== calculator.model)
		throw Error(`Guest Ollama vision model not available: ${calculator.model}`);
	log({ startup: await state() });
	await js(`window.microphones=0;
navigator.mediaDevices.getUserMedia=async()=>{
 window.microphones++;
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
	if (calculator) {
		const failures = await runCalculator(
			calculator,
			js,
			play,
			() => ({ connections, plans, transcripts }),
			beginTiming,
		);
		await js("document.getElementById('stop').click()");
		log({ scenario: "calculator", failures, total: calculator.turns.length });
		return failures;
	}
	const scenarios = JSON.parse(readFileSync(join(suite, "cases.json"), "utf8"));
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
		const timing = beginTiming();
		const end = await play(clip);
		const changed = await until(
			() =>
				timing.verify(
					async () =>
						(await front()) === target &&
						(!newTab || (await tabs()) === count + 1),
				),
			4500,
		);
		const latency = Date.now() - end;
		await wait(450);
		const { after, delta, prompts } = await timing.verify(async () => ({
			after: await front(),
			delta: (await tabs()) - count,
			prompts: (await js("window.reviews")) - reviews,
		}));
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
			timing: timing.result(changed ? latency : null),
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
