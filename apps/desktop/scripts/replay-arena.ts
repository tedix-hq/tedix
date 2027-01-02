// Diagnostic for the screen planner. Game decisions come only from
// screenshots and transcribed sound. Never send input to the host desktop.
import { playKeyCycle } from "./play-key-cycle";
import { keyCycle } from "../src/mac-control";
import { decode } from "jpeg-js";
import {
	ARENA_HARNESS,
	ARENA_UNMATCHED,
	playTurns,
	type ArenaReply,
} from "./arena-turns";
import { macStepRecords } from "@tedix/api-contract/utils/mac-step-stream";
import { tapGatewayUsage } from "../../../packages/workers-ai/src/customer-gateway";
import {
	screenRequest,
	type ScreenContext,
	type ScreenModel,
} from "@tedix/api-contract/utils/mac-control";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Glance, Place, PlaceState } from "../src/mac-picture";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright";
import { heldKeys, screenPlanner, type parseAction } from "../src/mac-control";
import { macSpeech } from "../src/mac-listener";
import { macTaskContext } from "../src/mac-task-context";

const games =
	"cups penguin that chorus foley stop studio courier festival duet desk mask robot".split(
		" ",
	);
const [arena, output, model, port, ...subset] = process.argv.slice(2);
const azure = port === "azure-desktop";
const baseline = process.env.ARENA_CONTEXT === "baseline";
let returnedModel: string | undefined;
const resource = process.env.AZURE_OPENAI_RESOURCE ?? "";
const tasks = subset.length ? subset : games;
if (
	!arena ||
	!output ||
	!model ||
	(azure
		? !model.trim() || !/^[a-z0-9-]+$/i.test(resource)
		: !Number.isInteger(Number(port)) ||
			Number(port) < 1 ||
			Number(port) > 65535) ||
	tasks.some((id) => !games.includes(id)) ||
	new Set(tasks).size !== tasks.length
)
	throw Error(
		"Expected Arena directory, new output directory, model, localhost port or azure-desktop with AZURE_OPENAI_RESOURCE and optional task names",
	);
const url = pathToFileURL(resolve(arena, "index.html")).href + "?lang=en";
const speech = macSpeech(join(import.meta.dirname, ".."));
if ((await speech.languages(["en-US"]))["en-US"] !== "ready")
	throw Error("Build mac-speech and enable on-device US English");
mkdirSync(output);
// The app's own picture comparison runs in a page; give it one beside the game.
const comparing = await Bun.build({
	entrypoints: [join(import.meta.dirname, "../src/mac-picture.ts")],
});
if (!comparing.success) throw Error("Could not bundle the picture comparison");
const comparison =
	(await comparing.outputs[0]!.text()) +
	"\nglobalThis.replayGlance = glance;\nglobalThis.replayGuard = macGuard();";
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
// The guest page has no native Accessibility tree. Compare only screenshot
// pixels and never claim that a click focused a text field.
function bitmap(frame: string) {
	const image = decode(
		Buffer.from(frame.slice(frame.indexOf(",") + 1), "base64"),
	);
	// Electron reads BGRA. jpeg-js returns RGBA.
	const pixels = image.data;
	for (let i = 0; i < pixels.length; i += 4) {
		const red = pixels[i]!;
		pixels[i] = pixels[i + 2]!;
		pixels[i + 2] = red;
	}
	return { pixels, width: image.width, height: image.height };
}
const planner = (
	track: (stream: Promise<unknown>) => void,
	usageReceipt: (
		actual: string,
		tokens: number | undefined,
		phase: string,
		turn: number,
	) => void,
	reply: (steps: unknown[], turn: number) => void,
) => {
	let turn = 0;
	const plan = screenPlanner(
		azure
			? {
					async cloud(context, signal) {
						const plannedTurn = turn;
						const request = screenRequest(context, model as ScreenModel, true);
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
								body: JSON.stringify(request),
							},
						);
						if (!response.ok)
							throw Error(
								"Azure screen analysis failed (" + response.status + ")",
							);
						let actual: string | undefined;
						let usage: { input_tokens?: number } | undefined;
						let status: string | undefined;
						const observed = tapGatewayUsage(
							response,
							() => {},
							(body) => {
								const event = body as {
									type?: string;
									response?: {
										model?: string;
										usage?: { input_tokens?: number };
									};
								};
								if (event.type === "response.created") {
									actual = event.response?.model;
									returnedModel ??= actual;
								}
								if (
									(event.type === "response.completed" ||
										event.type === "response.incomplete") &&
									actual &&
									actual === returnedModel &&
									actual === event.response?.model
								) {
									usage = event.response?.usage;
									status = event.type;
								}
								return null;
							},
						);
						function saveUsage() {
							if (!actual || typeof usage?.input_tokens !== "number")
								throw Error("Missing usage or changed Azure model");
							usageReceipt(
								actual,
								usage.input_tokens,
								status ?? "",
								plannedTurn,
							);
						}
						const records = macStepRecords(
							observed,
							Boolean(context.steps),
							(endless) => {
								// Stopped before the event that carries the usage.
								if (endless && actual)
									usageReceipt(actual, undefined, "stopped", plannedTurn);
								else saveUsage();
								return new SyntaxError("Incomplete Azure action stream");
							},
							false,
							undefined,
							!!context.timeline?.recallRange,
						);
						const first = await records.next();
						if (
							first.done ||
							first.value.type !== "step" ||
							!actual ||
							actual !== returnedModel
						) {
							await records.return();
							throw Error("Missing first action or unexpected Azure model");
						}
						const then = (async () => {
							const steps: unknown[] = [];
							try {
								for await (const record of records) steps.push(record.step);
							} finally {
								reply([first.value.step, ...steps], plannedTurn);
							}
							saveUsage();
							return steps;
						})();
						track(then);
						return { step: first.value.step, then };
					},
				}
			: {
					local: { provider: "compatible", port: Number(port), model },
					usage: (actual, tokens) =>
						usageReceipt(actual, tokens, "response.completed", turn),
				},
	);
	return (step: number, ...args: Parameters<typeof plan>) => {
		turn = step;
		return plan(...args);
	};
};

async function compareOn(page: Page) {
	await page.addScriptTag({ type: "module", content: comparison });
	return {
		async glance(frame: string, points: number): Promise<Glance> {
			const seen = await page.evaluate(
				async ({ source, points }) => {
					const image = new Image();
					image.src = source;
					await image.decode();
					const canvas = document.createElement("canvas");
					canvas.width = image.width;
					canvas.height = image.height;
					canvas.getContext("2d")!.drawImage(image, 0, 0);
					const compare = (
						window as unknown as {
							replayGlance: (
								source: HTMLCanvasElement,
								skipTop: number,
								points: number,
							) => { width: number; height: number; light: Uint8Array };
						}
					).replayGlance;
					const small = compare(canvas, 0, points);
					return { ...small, light: Array.from(small.light) };
				},
				{ source: frame, points },
			);
			return { ...seen, light: Uint8Array.from(seen.light) };
		},
		guard: (planned: string, now: string, places: Place[]) =>
			page.evaluate(
				async ({ planned, now, places }) => {
					const canvas = async (source: string) => {
						const image = new Image();
						image.src = source;
						await image.decode();
						const drawn = document.createElement("canvas");
						drawn.width = image.width;
						drawn.height = image.height;
						drawn.getContext("2d")!.drawImage(image, 0, 0);
						return drawn;
					};
					return (
						window as unknown as {
							replayGuard: {
								check: (
									planned: HTMLCanvasElement,
									now: HTMLCanvasElement,
									places: Place[],
								) => PlaceState;
							};
						}
					).replayGuard.check(await canvas(planned), await canvas(now), places);
				},
				{ planned, now, places },
			),
	};
}

// The previous Azure planner's frame sampling, only for paired benchmarks.
function legacyPictures() {
	const frames: { frame: string; time: number }[] = [];
	return (frame: string): ScreenContext["recent"] => {
		const now = Date.now();
		while (frames.length && now - frames[0]!.time > 60000) frames.shift();
		const previous =
			frames.at(-1)?.frame === frame ? frames.slice(0, -1) : frames;
		const recent = previous
			.filter(
				(_, i) =>
					previous.length <= 7 ||
					i === previous.length - 1 ||
					(i % 2 === 0 && i < 12),
			)
			.map((entry) => ({ frame: entry.frame, ageMs: now - entry.time }));
		if (frame.length <= 250000 && frame !== frames.at(-1)?.frame) {
			frames.push({ frame, time: now });
			if (frames.length > 14) frames.shift();
		}
		return recent;
	};
}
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
		esc: "Escape",
		delete: "Backspace",
		forwarddelete: "Delete",
		del: "Delete",
		home: "Home",
		end: "End",
		pageup: "PageUp",
		pagedown: "PageDown",
		backspace: "Backspace",
		up: "ArrowUp",
		left: "ArrowLeft",
		right: "ArrowRight",
		down: "ArrowDown",
	};
	return name
		.toLowerCase()
		.split("+")
		.map((k) => (/^f[0-9]+$/.test(k) ? k.toUpperCase() : (names[k] ?? k)))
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
				return await mouse.wheel(a.x2, a.y2);
			case "hold": {
				const beats = keyCycle(a);
				if (beats) return playKeyCycle(keyboard, beats, a.y2, a.x2);
				if (a.text) return await keyboard.press(keys(a.text), { delay: a.x2 });
				await mouse.move(x, y);
				await mouse.down();
				await sleep(a.x2);
				return await mouse.up();
			}
			case "open_app":
				throw Error("Cannot launch apps from the isolated arena");
		}
	} finally {
		for (const key of modifiers.reverse()) await keyboard.up(key);
	}
}

async function play(page: Page, compare: Page, id: string) {
	// Count malformed model replies even after a usable first action.
	// Missing usage, transport failures and model changes invalidate the run.
	let invalidResponses = 0;
	const receipts: Promise<void>[] = [];
	let failure: unknown;
	let inputTokens = 0;
	let modelCalls = 0;
	const plan = planner(
		(stream) =>
			receipts.push(
				stream.then(
					() => {},
					(error) => {
						if (error instanceof SyntaxError) invalidResponses++;
						else failure = error;
					},
				),
			),
		(actual, tokens, status, turn) => {
			returnedModel ??= actual;
			if (returnedModel !== actual) failure = Error("Unexpected model change");
			inputTokens += tokens ?? 0;
			modelCalls++;
			appendFileSync(
				join(output!, "usage.jsonl"),
				JSON.stringify({
					id,
					turn,
					deployment: model,
					model: actual,
					inputTokens: tokens,
					status,
				}) + "\n",
			);
		},
		(steps, turn) =>
			appendFileSync(
				join(output!, "replies.jsonl"),
				JSON.stringify({ id, turn, steps }) + "\n",
			),
	);
	// Each game owns one fixed, isolated browser page.
	const scope = {
		taskId: id,
		revision: 0,
		pid: process.pid,
		window: 1,
		width,
		height,
	};
	const memory = baseline
		? undefined
		: macTaskContext(join(output!, ".context"));
	const remember = baseline && azure ? legacyPictures() : undefined;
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
		memory?.record("result", history[0]!);
		const { glance, guard } = await compareOn(compare);
		// For the export only. Cups shows its level; others build a stage each.
		const level = () =>
			ui.locator("body").evaluate((): string => {
				const shown = document.querySelector("#hudLevel");
				if (shown) return "level:" + shown.textContent;
				const stage = document.querySelector("#stage");
				if (!stage) return "";
				const page = window as unknown as {
					replayStages?: Element[];
				};
				const stages = (page.replayStages ??= []);
				if (!stages.includes(stage)) stages.push(stage);
				return "stage:" + (stages.indexOf(stage) + 1);
			});
		const turns = await playTurns(
			{
				// Each game owns one fixed, isolated browser page.
				scope: {
					taskId: id,
					revision: 0,
					pid: process.pid,
					window: 1,
					width,
					height,
				},
				picture: async () =>
					"data:image/jpeg;base64," +
					(await page.screenshot({ type: "jpeg" })).toString("base64"),
				glance,
				guard,
				level,
				finished: () => out.isVisible(),
				plan: (turn, frame, show, { audioNote }) =>
					plan(
						turn,
						{
							frame,
							task: prompt,
							...(baseline && {
								history: [...history.slice(-15), audioNote],
								recent: remember?.(frame),
							}),
							width,
							height,
						},
						AbortSignal.timeout(30000),
						false,
						show,
						memory,
						azure,
					) as Promise<ArenaReply>,
				apply: (action) => apply(page, action),
				decode: bitmap,
				heard: () =>
					words + (partial ? "\n" + heardAt + "ms (partial): " + partial : ""),
				check: () => {
					if (closed) throw Error("Speech helper closed");
					if (failure) throw failure;
				},
				remember: (text, line) => {
					if (baseline && line) history.push(line);
					memory?.record("result", text);
				},
				observe: (frame) => void memory?.observe(frame),
				record: (record) =>
					appendFileSync(
						join(output!, "turns.jsonl"),
						JSON.stringify({ id, ...record }) + "\n",
					),
			},
			start,
		);
		const { planSteps } = turns;
		await Promise.all(receipts);
		if (failure) throw failure;
		if (modelCalls < planSteps.length)
			throw Error("Missing model input token usage");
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
		const sorted = planSteps.map(({ ms }) => ms).sort((a, b) => a - b);
		const middle = Math.floor(sorted.length / 2);
		return {
			id,
			score,
			ms: Date.now() - start,
			audio,
			sentences,
			...turns,
			invalidResponses: invalidResponses + turns.invalidResponses,
			inputTokens,
			modelCalls,
			medianPlanMs: !sorted.length
				? null
				: sorted.length % 2
					? sorted[middle]
					: (sorted[middle - 1]! + sorted[middle]!) / 2,
			worstPlanMs: sorted.at(-1) ?? null,
		};
	} finally {
		listener.close();
		memory?.clear();
	}
}
const results = [];
try {
	for (const id of tasks) {
		const page = await browser.newPage({
			offline: true,
			viewport: { width, height },
		});
		const compare = await browser.newPage({ offline: true });
		try {
			const result = await play(page, compare, id);
			results.push(result);
			console.log(id, result.score, result.planSteps.length, {
				medianPlanMs: result.medianPlanMs,
				worstPlanMs: result.worstPlanMs,
				inputTokens: result.inputTokens,
			});
		} catch (e) {
			console.error(id, e);
			process.exitCode = 1;
		} finally {
			await page.close();
			await compare.close();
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
		{
			mode: "ladder",
			// Scores from another harness number, or from none, are not comparable.
			harness: ARENA_HARNESS,
			unmatched: ARENA_UNMATCHED,
			model,
			stream: azure,
			returnedModel,
			sequence: azure,
			context: baseline ? "baseline" : "continuous",
			tasks,
			results,
			average,
		},
		null,
		2,
	),
);
