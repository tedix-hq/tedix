// Diagnostic for the screen planner. Game decisions come only from
// screenshots and transcribed sound. Never send input to the host desktop.
import { screenRequest } from "@tedix/api-contract/utils/mac-control";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright";
import { heldKeys, screenPlanner, type parseAction } from "../src/mac-control";
import { macSpeech } from "../src/mac-listener";

const games =
	"cups penguin that chorus foley stop studio courier festival duet desk mask robot".split(
		" ",
	);
const [arena, output, model, port, ...subset] = process.argv.slice(2);
const recall = port === "azure-history";
const sequence = recall || port === "azure-sequence";
const azure = sequence || port === "azure";
const resource = process.env.AZURE_OPENAI_RESOURCE ?? "";
const tasks = subset.length ? subset : games;
if (
	!arena ||
	!output ||
	!model ||
	(azure
		? model !== "gpt-6.3-astra" || !/^[a-z0-9-]+$/i.test(resource)
		: !Number.isInteger(Number(port)) ||
			Number(port) < 1 ||
			Number(port) > 65535) ||
	tasks.some((id) => !games.includes(id)) ||
	new Set(tasks).size !== tasks.length
)
	throw Error(
		"Expected Arena directory, new output directory, model, localhost port or azure/azure-sequence/azure-history with AZURE_OPENAI_RESOURCE and optional task names",
	);
const url = pathToFileURL(resolve(arena, "index.html")).href + "?lang=en";
const speech = macSpeech(join(import.meta.dirname, ".."));
if ((await speech.languages(["en-US"]))["en-US"] !== "ready")
	throw Error("Build mac-speech and enable on-device US English");
mkdirSync(output);
let credential: { accessToken: string; expires_on: number } | undefined;
function token() {
	if (!credential || credential.expires_on * 1000 < Date.now() + 60000) {
		credential = JSON.parse(
			execFileSync(
				"az",
				[
					"account",
					"get-access-token",
					"--resource",
					"https://cognitiveservices.azure.com/",
					"-o",
					"json",
				],
				{ encoding: "utf8" },
			),
		);
	}
	if (!credential?.accessToken || !Number.isFinite(credential.expires_on))
		throw Error("Azure CLI credential unavailable");
	return credential.accessToken;
}
if (azure) token();
// Adapt MiniSkydive's line commands for offline pages only. Reject the
// whole prediction on unknown syntax. The Mac never receives this queue.
function commands(text: string) {
	const lines = text.trim().split("\n");
	if (lines.length > 8) throw new SyntaxError("Too many commands");
	return lines.map((line) => {
		const [action, ...args] = line.trim().split(" ");
		const value = args.join(" ");
		const coordinates = action === "drag" ? 4 : 2;
		if (
			(action === "press" && /^[a-z0-9+_-]+$/i.test(value)) ||
			(action === "type" && value.length > 0 && value.length <= 120)
		)
			return JSON.stringify({
				action,
				text: value.replace(/^"|"$/g, ""),
				x: 0,
				y: 0,
				x2: 0,
				y2: 0,
			});
		if (
			["click", "move", "double_click", "drag"].includes(action!) &&
			args.length === coordinates &&
			args.every((a) => /^\d+$/.test(a))
		) {
			const [x, y, x2 = 0, y2 = 0] = args.map(Number);
			return JSON.stringify({ action, x, y, x2, y2, text: "" });
		}
		if (["wait", "done", "blocked"].includes(action!) && !args.length)
			return JSON.stringify({ action, text: "" });
		throw new SyntaxError("Invalid line command");
	});
}
// Keep a bounded, per-game history like MiniSkydive. Send every other
// observation at low detail. Only the current frame supplies coordinates.
const frames: { time: number; frame: string }[] = [];
let pending: string[] = [];
const plan = screenPlanner(
	azure
		? {
				async cloud(context, signal) {
					const next = pending.shift();
					if (next) return next;
					const request = screenRequest(context, "gpt-6.3-astra");
					if (recall) {
						const now = Date.now();
						const content = request.input[0]!.content;
						const current = content.pop()!;
						for (let i = 0; i < frames.length; i += 2) {
							const earlier = frames[i]!;
							content.push(
								{
									type: "input_text",
									text:
										"Earlier screen " +
										Math.round((now - earlier.time) / 1000) +
										"s ago, for recall only.",
								},
								{
									type: "input_image",
									image_url: earlier.frame,
									detail: "low",
								},
							);
						}
						content.push(
							{
								type: "input_text",
								text: "Current screen, use these coordinates only.",
							},
							current,
						);
						frames.push({ time: now, frame: context.frame });
						if (frames.length > 14) frames.shift();
					}
					const response = await fetch(
						"https://" + resource + ".openai.azure.com/openai/v1/responses",
						{
							method: "POST",
							redirect: "error",
							signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
							headers: {
								"Content-Type": "application/json",
								Authorization: "Bearer " + token(),
							},
							body: JSON.stringify(
								sequence
									? {
											...request,
											text: undefined,
											instructions:
												request.instructions.replace(
													"one step at a time",
													"using short sequences of predictable actions",
												) +
												" Output only plain commands, one per line. Plan up to 8 commands together for stable targets. Stop at any uncertainty, dialog, or screen transition. Respect recent corrections and verify prior work. Allowed syntax: press KEY, type LITERAL, click X Y, move X Y, double_click X Y, drag X Y X2 Y2, wait, done, blocked. Coordinates in screenshot pixels. No prose or formatting.",
										}
									: request,
							),
						},
					);
					if (!response.ok)
						throw Error(
							"Azure screen analysis failed (" + response.status + ")",
						);
					const result = (await response.json()) as {
						model: string;
						usage: unknown;
						output: { content?: { type: string; text: string }[] }[];
					};
					appendFileSync(
						join(output!, "usage.jsonl"),
						JSON.stringify({ model: result.model, usage: result.usage }) + "\n",
					);
					if (result.model !== model) throw Error("Unexpected Azure model");
					const text = result.output
						.flatMap((o) => o.content ?? [])
						.find((c) => c.type === "output_text")?.text;
					if (!text) throw Error("No next action");
					if (!sequence) return text;
					pending = commands(text);
					return pending.shift()!;
				},
			}
		: {
				local: { provider: "compatible", port: Number(port), model },
			},
);
const width = 1366,
	height = 768;
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM,
	args: ["--enable-unsafe-swiftshader"],
});

// Mirror the rendered mix once per AudioContext, including overlapping cues.
// The game keeps its own output. No access to clips or the microphone.
function capture() {
	const connect = AudioNode.prototype.connect;
	const taps = new WeakMap<BaseAudioContext, ScriptProcessorNode>();
	AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
		const result = Reflect.apply(connect, this, args);
		if (args[0] instanceof AudioDestinationNode) {
			const ctx = this.context;
			let tap = taps.get(ctx);
			if (!tap) {
				tap = ctx.createScriptProcessor(4096, 1, 1);
				taps.set(ctx, tap);
				tap.onaudioprocess = (e) => {
					const x = e.inputBuffer.getChannelData(0),
						v = new Int16Array(Math.floor((x.length * 16000) / ctx.sampleRate));
					for (let i = 0; i < v.length; i++)
						v[i] =
							Math.max(
								-1,
								Math.min(1, x[Math.floor((i * ctx.sampleRate) / 16000)]!),
							) * 32767;
					void (window as Window & { pcm?: (s: string) => Promise<void> }).pcm!(
						btoa(String.fromCharCode(...new Uint8Array(v.buffer))),
					);
				};
				Reflect.apply(connect, tap, [ctx.destination]);
			}
			Reflect.apply(connect, this, [tap]);
		}
		return result;
	} as typeof connect;
}

function keys(name: string) {
	const names: Record<string, string> = {
		cmd: "Meta",
		command: "Meta",
		ctrl: "Control",
		control: "Control",
		shift: "Shift",
		alt: "Alt",
		option: "Alt",
		enter: "Enter",
		return: "Enter",
		space: "Space",
		tab: "Tab",
		escape: "Escape",
		delete: "Delete",
		backspace: "Backspace",
		up: "ArrowUp",
		left: "ArrowLeft",
		right: "ArrowRight",
		down: "ArrowDown",
	};
	return name
		.toLowerCase()
		.split("+")
		.map((k) => names[k] ?? k)
		.join("+");
}
async function apply(
	page: Page,
	a: NonNullable<ReturnType<typeof parseAction>>,
) {
	const { mouse, keyboard } = page;
	const x = (a.x * width) / 1000,
		y = (a.y * height) / 1000;
	const modifiers = heldKeys(a) ? keys(a.text).split("+") : [];
	for (const key of modifiers) await keyboard.down(key);
	try {
		switch (a.action) {
			case "click":
			case "double_click":
			case "right_click":
				return await mouse.click(x, y, {
					button: a.action === "right_click" ? "right" : "left",
					clickCount: a.action === "double_click" ? 2 : 1,
				});
			case "move":
				return await mouse.move(x, y);
			case "drag":
				await mouse.move(x, y);
				await mouse.down();
				await mouse.move((a.x2 * width) / 1000, (a.y2 * height) / 1000, {
					steps: 10,
				});
				return await mouse.up();
			case "press":
				return await keyboard.press(keys(a.text));
			case "type":
				return await keyboard.insertText(a.text);
			case "scroll":
				await mouse.move(x, y);
				return await mouse.wheel(0, a.x2);
			case "hold":
				if (a.text) return await keyboard.press(keys(a.text), { delay: a.x2 });
				await mouse.move(x, y);
				await mouse.down();
				await sleep(a.x2);
				return await mouse.up();
			case "open_app":
				throw Error("Cannot launch apps from the isolated arena");
		}
	} finally {
		for (const key of modifiers.reverse()) await keyboard.up(key);
	}
}

async function play(page: Page, id: string) {
	pending = [];
	frames.length = 0;
	const cups = id === "cups";
	page.setDefaultTimeout(8000);
	let start = 0,
		words = "",
		partial = "",
		heardAt = 0,
		sentences = 0,
		audio = 0,
		closed = false;
	const listener = speech.listen(["en-US"], (e) => {
		if (e.type === "speech_started") heardAt = Date.now() - start;
		if (e.type === "partial") partial = e.text;
		if (e.type === "final") {
			partial = "";
			if (e.text) {
				words = (words + "\n" + heardAt + "ms: " + e.text).slice(-600);
				sentences++;
			}
		}
		if (e.type === "closed") closed = true;
	});
	try {
		await page.exposeFunction("pcm", (s: string) => {
			audio++;
			listener.write(Buffer.from(s, "base64"));
		});
		await page.addInitScript(capture);
		await page.goto(url);
		await page
			.locator(
				cups ? '[href^="cups.html"],[href="#cups"]' : '[href="#' + id + '"]',
			)
			.click();
		const ui =
			cups && (await page.locator("#cupGame").count())
				? page.frameLocator("#cupGame")
				: page;
		for (const selector of cups
			? [
					"#btnSettings",
					"#segPlayer [data-v=agent]",
					"#modes [data-v=ladder]",
					"#btnCloseSettings",
				]
			: [
					"#choose",
					"#role [data-value=agent]",
					"#mode [data-value=ladder]",
					"#seedMode [data-value=official]",
					"#save",
				])
			await ui.locator(selector).click();
		await ui.locator("#agentGuide").click();
		const prompt = await ui.locator("#prompt").inputValue();
		await ui.locator(cups ? "#guideClose" : "#close").click();
		await ui.locator(cups ? "#btnStart" : "#start").click();
		start = Date.now();
		const history = ["Clicked Start. The timed task is running."],
			out = ui.locator(cups ? "#rDownload" : "#download");
		const times: number[] = [];
		let invalidResponses = 0,
			earlyDone = 0,
			inputs = 0;
		while (!(await out.isVisible())) {
			if (closed || Date.now() - start > 15 * 60_000)
				throw Error(
					closed ? "Speech helper closed" : "No result within fifteen minutes",
				);
			const frame =
				"data:image/jpeg;base64," +
				(await page.screenshot({ type: "jpeg" })).toString("base64");
			const t = Date.now();
			const heard =
				words + (partial ? "\n" + heardAt + "ms (partial): " + partial : "");
			const queued = pending.length > 0;
			const step = await plan(
				{
					frame,
					task: prompt,
					history: [
						...history.slice(-15),
						"Screen at " +
							(t - start) +
							"ms." +
							(heard ? " Recent game audio:" + heard.slice(-800) : ""),
					],
					width,
					height,
				},
				AbortSignal.timeout(30000),
			).catch((error: unknown) => {
				// A malformed answer costs the time spent on it. Never replay a
				// stale frame or infer an action from an incomplete response.
				if (!(error instanceof SyntaxError)) throw error;
				invalidResponses++;
				return { message: "invalid: incomplete JSON", action: undefined };
			});
			if (!queued) times.push(Date.now() - t);
			if (await out.isVisible()) break;
			if (step.action) {
				await apply(page, step.action);
				inputs++;
				history.push(Date.now() - start + "ms: " + JSON.stringify(step.action));
			} else {
				// Arena, not the planner, determines the end of a timed round.
				pending = [];
				if (step.message.startsWith("done:")) earlyDone++;
				history.push(Date.now() - start + "ms: " + step.message);
				await sleep(200);
			}
		}
		const download = page.waitForEvent("download");
		await out.click();
		const path = join(output!, id + ".json");
		await (await download).saveAs(path);
		const report = JSON.parse(readFileSync(path, "utf8"));
		const score = cups ? report.summary.score : report.average;
		if (
			report.mode !== "ladder" ||
			(!audio && id !== "penguin") ||
			!Number.isFinite(score) ||
			(cups
				? report.player.type !== "agent" ||
					!report.endedAt ||
					report.rounds.length !== 10 ||
					report.summary.max !== 1000
				: report.id !== id ||
					report.role !== "agent" ||
					!report.complete ||
					report.initialLevel !== 1 ||
					report.valid !== 5 ||
					report.valid !== report.rounds.length)
		)
			throw Error("Invalid or incomplete Arena export");
		return {
			id,
			score,
			ms: Date.now() - start,
			audio,
			sentences,
			invalidResponses,
			inputs,
			earlyDone,
			times,
		};
	} finally {
		listener.close();
	}
}
const results = [];
try {
	for (const id of tasks) {
		const page = await browser.newPage({
			offline: true,
			viewport: { width, height },
		});
		try {
			const result = await play(page, id);
			results.push(result);
			console.log(id, result.score, result.times.length);
		} catch (e) {
			console.error(id, e);
			process.exitCode = 1;
		} finally {
			await page.close();
		}
	}
} finally {
	await browser.close();
}
const average =
	results.length === games.length
		? results.reduce((n, r) => n + r.score, 0) / games.length
		: null;
writeFileSync(
	join(output, "results.json"),
	JSON.stringify(
		{ mode: "ladder", model, sequence, recall, tasks, results, average },
		null,
		2,
	),
);
