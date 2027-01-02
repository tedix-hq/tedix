import type { InstalledApp } from "./mac-installed-apps";
import { localPlanFailure } from "./mac-assist-result";
import {
	actions,
	followUpActions,
	noteText,
	recallAction,
	stepSchema,
	screenEvidence,
	screenInstructions,
	screenRequest,
	screenSequenceFormat,
	screenStepFormat,
	type ScreenContext,
	type ScreenDrawing,
	type StepTiming,
} from "@tedix/api-contract/utils/mac-control";
import { macStepRecords } from "@tedix/api-contract/utils/mac-step-stream";
import { StepTimingSchema } from "@tedix/api-contract/schemas/mac-control";
import {
	ollamaChatRequest,
	ollamaChatResponse,
} from "@tedix/api-contract/utils/ollama-chat";
import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import type { LocalModelProvider } from "./local-model-client";
import { localDrawings, stepBeforeDrawings } from "./mac-local-drawings";
import type { Area } from "./mac-show";
import type { MacTaskContext } from "./mac-task-context";
import { partialSourceInput } from "./mac-source";

export type Action = {
	noteBody?: boolean;
	exactText?: true;
	action: (typeof actions)[number] | "open_page";
	x: number;
	y: number;
	x2: number;
	y2: number;
	text: string;
};
/** Nothing stays down longer than this. The native helper has the same limit. */
const HOLD_MS = 10_000;
/** What goes to the app in front, and not to a place on the display. */
export const usesKeys = (a: Pick<Action, "action" | "text">) =>
	a.action === "press" ||
	a.action === "type" ||
	(a.action === "hold" && !!a.text);

/** Scroll only over known content during partial speech, not a value control. */
export const scrollsContent = (role: string | undefined) =>
	/^AX(?:WebArea|ScrollArea|StaticText|Group|LayoutArea|List|Table|Row|Cell|Image|Link|Heading|TextArea)$/.test(
		role ?? "",
	);
const modifiersOnly =
	/^(?:cmd|command|option|alt|shift|ctrl|control)(?:\+(?:cmd|command|option|alt|shift|ctrl|control)){0,3}$/i;

/** Keys that stay down during a click or a drag. Other words there are a label. */
export const heldKeys = (a: Pick<Action, "action" | "text">) =>
	/click$|^drag$/.test(a.action) && modifiersOnly.test(a.text)
		? a.text.toLowerCase()
		: "";
/** Each beat lists all the keys still down. A dash releases everything. */
export function keyCycle(a: Action) {
	if (
		a.action !== "hold" ||
		!a.text.startsWith("cycle ") ||
		a.y2 < 50 ||
		a.y2 > 500
	)
		return;
	const beats = a.text.slice(6).split(" ");
	if (
		beats.length < 2 ||
		beats.length > 16 ||
		beats.length * a.y2 > a.x2 ||
		beats[0]!.split("").some((k) => beats.every((b) => b.includes(k))) ||
		!beats.some((b) => b !== "-") ||
		!beats.every((b) => /^(?:[a-z]{1,2}|-)$/.test(b) && b[0] !== b[1])
	)
		return;
	return beats.map((b) => (b === "-" ? "" : b));
}

export function parseAction(value: unknown): Action | undefined {
	if (!value || typeof value !== "object") return;
	const { action, x, y, x2, y2, text, exactText } = value as Action;
	if (
		action === "open_page" ||
		!actions.includes(action) ||
		typeof text !== "string" ||
		(["click", "double_click", "right_click", "hold"].includes(action) &&
			/^(?:allow(?: once| always)?|don['’]?t allow|deny|erlauben|nicht erlauben)$/i.test(
				text.trim(),
			)) ||
		text.length > 400 ||
		/[\p{Cc}\p{Bidi_Control}]/u.test(text)
	)
		return;
	if (
		![x, y, x2, y2].every(Number.isInteger) ||
		x < 0 ||
		x >= 1000 ||
		y < 0 ||
		y >= 1000
	)
		return;
	if (
		action === "hold"
			? x2 < 1 || x2 > (text.startsWith("cycle ") ? 30_000 : HOLD_MS)
			: action === "scroll"
				? Math.abs(x2) > 1500 || Math.abs(y2) > 1500
				: x2 < 0 || x2 >= 1000 || y2 < 0 || y2 >= 1000
	)
		return;
	if (
		action === "open_app" &&
		!/^[\p{L}\p{N}][\p{L}\p{N} .&()-]{0,80}$/u.test(text)
	)
		return;
	if (action === "hold" && text.startsWith("cycle ")) {
		const cycle = { action, x, y, x2, y2, text };
		return keyCycle(cycle) ? cycle : undefined;
	}
	if (action === "press" || (action === "hold" && text)) {
		// Browser-style arrow names and Quartz name the same physical key.
		// Reject unsupported words before a review or any follow-up is queued.
		const key = text
			.toLowerCase()
			.replace(/(^|\+)arrow(?=up$|down$|left$|right$)/, "$1");
		if (
			key !== "cmd+[" &&
			key !== "cmd+]" &&
			!/^(?:(?:cmd|command|option|alt|shift|ctrl|control)\+){0,4}(?:[a-z0-9.,/=;'-]|f(?:[1-9]|1[0-2])|return|enter|space|tab|delete|backspace|escape|esc|home|end|pageup|pagedown|forwarddelete|del|left|right|up|down)$/.test(
				key,
			) &&
			!(action === "hold" && modifiersOnly.test(key))
		)
			return;
		return { action, x, y, x2, y2, text: key };
	}
	if (action === "type" && !text) return;
	return {
		action,
		x,
		y,
		x2,
		y2,
		text,
		...(action === "type" && exactText === true ? { exactText } : {}),
	};
}

/** Only compare distinct names supplied by the person. A click may also carry a modifier or a description. */
export function wrongControl(
	action: Action,
	label: string | undefined,
	task: string,
) {
	if (action.action !== "click" || !label || !action.text || heldKeys(action))
		return false;
	const words = (value: string) =>
		" " +
		value
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
			.trim() +
		" ";
	const wanted = words(action.text),
		actual = words(label),
		request = words(task);
	return (
		wanted.trim() !== "" &&
		actual.trim() !== "" &&
		!actual.includes(wanted) &&
		!wanted.includes(actual) &&
		request.includes(wanted) &&
		request.includes(actual)
	);
}

// Empty means finished. Leave ambiguous requests with the planner unchanged.
// A quoted payload can itself contain words like "then press Return".
export function afterTyping(task: string, text: string, result: string) {
	if (!result.startsWith("Text inserted.") || !text) return;
	const payload = task
		.trim()
		.match(/^(?:please\s+)?type\s+(?:exactly\s+)?(.+)$/i)?.[1];
	if (!payload) return;
	const quoted = payload.match(
		/^(?:"([^"]+)"|“([^”]+)”|'([^']+)')(?: once)?(?: at the (?:current )?(?:cursor|insertion point))?(?:,?\s+(?:and )?then\s+(.+)|[.!]?)$/i,
	);
	if (quoted) {
		if ((quoted[1] ?? quoted[2] ?? quoted[3]) === text) return quoted[4] ?? "";
		return;
	}
	if (
		payload === text &&
		!/["“”,;:]|\b(?:and|then|after|before|next)\b/i.test(payload)
	)
		return "";
}

// Vision models can move the proposed target slightly when repeating a click.
export function repeatsInput(previous: Action, next: Action) {
	if (usesKeys(previous))
		return previous.action === next.action && previous.text === next.text;
	const pressed = (a: Action) =>
		a.action.endsWith("click") || a.action === "hold";
	return (
		pressed(previous) &&
		pressed(next) &&
		!usesKeys(next) &&
		heldKeys(previous) === heldKeys(next) &&
		Math.hypot(previous.x - next.x, previous.y - next.y) <= 30
	);
}

/** Where an action clicks or drags. The others do not depend on a place. */
export function actionPlaces(a: Action) {
	if (a.action === "drag")
		return [
			{ x: a.x, y: a.y },
			{ x: a.x2, y: a.y2 },
		];
	return ["click", "right_click", "double_click", "hold"].includes(a.action) &&
		!usesKeys(a)
		? [{ x: a.x, y: a.y }]
		: [];
}

export function describeAction(a: Action, front: string) {
	const at =
		Math.round(a.x / 10) + "% across, " + Math.round(a.y / 10) + "% down";
	const held = heldKeys(a) ? " while holding " + heldKeys(a) : "";
	switch (a.action) {
		case "hold":
			if (a.text.startsWith("cycle "))
				return (
					"Repeat " +
					a.text
						.slice(6)
						.split(" ")
						.map((b) => (b === "-" ? "release" : b.split("").join("+")))
						.join(" → ") +
					" at " +
					a.y2 +
					" ms per beat in " +
					front +
					" for " +
					a.x2 / 1000 +
					" s"
				);
			return (
				(a.text
					? "Hold " + a.text + " in " + front
					: "Press and hold at " + at) +
				" for " +
				a.x2 / 1000 +
				" s"
			);
		case "open_app":
		case "open_page":
			return "Open " + a.text;
		case "press":
			return "Press " + a.text + " in " + front;
		case "type":
			return "Type in " + front + "\n" + JSON.stringify(a.text);
		case "drag":
			return (
				"Drag from " +
				at +
				" to " +
				Math.round(a.x2 / 10) +
				"%, " +
				Math.round(a.y2 / 10) +
				"%" +
				held
			);
		case "scroll":
			return "Scroll at " + at + " (" + a.x2 + ", " + a.y2 + " px)";
		default:
			return a.action.replace("_", " ") + " at " + at + held;
	}
}
/** Whether a recorded step sent this input. A click may shift like a repeat. */
function recorded(entry: string, a: Action, typed?: string) {
	const line = entry.replace(/^Repeat this action\? /, "");
	const named = describeAction(a, "\0");
	const cut = named.indexOf("\0");
	if (cut >= 0) {
		// The app in front is part of the record. Only the input is compared.
		const rest = line.slice(cut);
		const tail = named.slice(cut + 1);
		return (
			line.startsWith(named.slice(0, cut)) &&
			(rest.endsWith(tail) ||
				rest.includes(tail + "\n") ||
				// A private field's text is not in the record. Without it at
				// hand it may be this one.
				(a.action === "type" &&
					/\nprivate text(?:\n|$)/.test(rest) &&
					(typed === undefined || typed === a.text)))
		);
	}
	const place = /^(.*) at (\d+)% across, (\d+)% down(.*)$/;
	const first = line.split("\n")[0]!;
	const was = place.exec(first);
	const now = place.exec(named);
	if (!was || !now) return first === named;
	return (
		was[1] === now[1] &&
		was[4] === now[4] &&
		Math.hypot(+was[2]! - +now[2]!, +was[3]! - +now[3]!) <= 3
	);
}

/**
 * The Mac itself confirmed the last step: the text read back from its field,
 * or a switch that reads on or off now. The step record is the description
 * on the first line and what the Mac said after it.
 */
export function confirmedByMac(step: string | undefined) {
	return (step ?? "")
		.split("\n")
		.slice(1)
		.some(
			(line) =>
				line.startsWith("Text inserted.") || / (?:on|off) now\.$/.test(line),
		);
}

/** Ends the request to confirm a completion once on a new picture. */
const CONFIRM =
	"return the next step, or done with the visible result if every part is finished.";

/** Ends the one request to type a held text before a claim of done. */
const RETYPE =
	"Type it as its source shows it, or copy it there and paste it, or return blocked.";
const NOT_TYPED =
	"Not typed: I could not confirm a text in its source. Check what is there and copy the text yourself.";

/**
 * What the recorded steps say against the planner's answer, if anything.
 * After MiniSkydive's check of the whole task following an action
 * (agent/reflector.py, Apache-2.0), without a second model: the reason goes
 * back through the controller's bounded correction and a new picture. No
 * input is replayed. Records this cannot read count as progress.
 */
export function unsupportedStep(
	history: string[],
	next: "done" | Action,
	/** What each entry typed, where this process still has it. */
	typed: (string | undefined)[] = [],
	/** Which entries tell of a step that sent nothing, whatever their words. */
	unsent: boolean[] = [],
) {
	const last = history.at(-1) ?? "";
	const front = (entry: string) =>
		/\nBrought (.+) forward\. No control clicked\./.exec(entry)?.[1];
	const nothing = (entry: string) =>
		entry.endsWith("\nNothing changed in the picture.");
	if (next === "done") {
		// A second claim on a new picture stands.
		if (last.endsWith(CONFIRM)) return;
		const why = front(last)
			? front(last) + " was only brought forward"
			: nothing(last) ||
				  /^Not done, the (?:screen changed|target moved)|^Not done again: [^]*It changed nothing\./.test(
						last,
				  )
				? "the last step had no visible effect or did not run"
				: "";
		return (
			why &&
			why +
				". Compare this picture with every part of the request, then " +
				CONFIRM
		);
	}
	const step = history.findLast((_, i) => !unsent[i]);
	const app = step && front(step);
	if (
		app &&
		next.action === "open_app" &&
		app.toLowerCase() === next.text.toLowerCase()
	)
		return app + " is already in front. Continue there with the rest.";
	// The controller stops a repeat of the latest step. This also finds a
	// return to an earlier one while nothing has changed in between.
	let latest = true;
	for (let i = history.length - 1; i >= 0; i--) {
		const entry = history[i]!;
		if (unsent[i]) continue;
		if (!nothing(entry)) return;
		if (!latest && recorded(entry, next, typed[i]))
			return "that step already changed nothing, and nothing changed since. Choose another way or return blocked.";
		latest = false;
	}
}

type Rect = { x: number; y: number; width: number; height: number };
/** Whether at least this part of the window is on the display. */
export function overlaps(window: Rect, display: Rect, part = 0): boolean {
	const width =
		Math.min(window.x + window.width, display.x + display.width) -
		Math.max(window.x, display.x);
	const height =
		Math.min(window.y + window.height, display.y + display.height) -
		Math.max(window.y, display.y);
	return (
		width > 0 &&
		height > 0 &&
		width * height >= part * window.width * window.height
	);
}
export function windowAction(
	a: Action,
	rect: Rect,
	display: Rect,
	background = false,
) {
	if (a.action === "open_app" || a.action === "open_page") return;
	// Typing can name the field it means. Without a place it has no x and y.
	const placed = a.action === "type" && (background || a.x > 0 || a.y > 0);
	if (usesKeys(a) && !placed) return a;
	const px = (v: number) =>
		Math.round(((rect.x - display.x) * 1000 + v * rect.width) / display.width);
	const py = (v: number) =>
		Math.round(
			((rect.y - display.y) * 1000 + v * rect.height) / display.height,
		);
	return parseAction({
		...a,
		x: px(a.x),
		y: py(a.y),
		...(a.action === "drag" ? { x2: px(a.x2), y2: py(a.y2) } : {}),
	});
}

/** Only an explicit first command can skip planning. For natural-language
 * tasks the planner chooses the operation and the Mac verifies its target. */
export async function firstRequestedApp(
	task: string,
	resolve: (name: string, task: string) => Promise<InstalledApp | undefined>,
	frontBundle?: string,
) {
	const name =
		/^(?:(?:please|bitte) )?(?:open|launch|start|öffne|starte) (?:the )?(.+?),? (?:and then|then|and|und dann|und|dann) \S/iu.exec(
			task.trim(),
		)?.[1];
	if (!name) return;
	const app = await resolve(name, task);
	if (!app || app.bundle === frontBundle) return;
	const action = parseAction({
		action: "open_app",
		text: app.name,
		x: 0,
		y: 0,
		x2: 0,
		y2: 0,
	});
	if (action)
		return {
			action,
			routineEdit: false,
			message: "Cannot open that app.",
			app,
		};
}
export const savesAfterTyping = (
	action: { action: string; text: string },
	previous: { action: string } | undefined,
) =>
	action.action === "press" &&
	/^(?:cmd|command)\+s$/.test(action.text) &&
	previous?.action === "type";
/** Words that refuse something, in the languages of the spoken commands. */
const REFUSAL =
	/(?<!\p{L})(?:not|never|without|cannot|avoid|dont|\p{L}+n['’]t|nicht|nie|niemals|ohne|kein\p{L}*)(?!\p{L})/u;

/**
 * Whether the words ask for this app and nowhere refuse it. A refusal counts
 * in the sentence that names the app: anywhere before the name, or after it
 * before the next clause. "Do not save anything." takes nothing back. A comma
 * and "but" end its reach too, unless the refused part names the app.
 */
function asksFor(words: string, app: string, name: string) {
	const destination = new RegExp(
		"(?:^| )(?:in|into|from|to|using|with|on|open|launch|switch to|aus|mit|zu|öffne|starte) (?:the )?(?:open )?" +
			app +
			"(?=$|[ ,.!?;])",
		"gu",
	);
	let asked = false;
	for (const sentence of words.split(/(?<=[.!?;]) /u)) {
		for (const found of sentence.matchAll(destination)) {
			const end = found.index + found[0].length;
			let before = sentence.slice(0, end - name.length);
			const turn = [...before.matchAll(/, (?:but|aber) /gu)].at(-1);
			if (turn && !before.slice(0, turn.index).includes(name))
				before = before.slice(turn.index + turn[0].length);
			const clause = sentence
				.slice(end)
				.split(/,| (?:and|but|then|without|und|aber|dann|ohne)(?= )/u)[0]!;
			if (REFUSAL.test(before) || REFUSAL.test(clause)) return false;
			asked = true;
		}
	}
	return asked;
}

export function requestedDestination(
	target: InstalledApp | undefined,
	task: string,
	direct: boolean,
	partial = false,
	mentioned = false,
) {
	if (!target) return;
	const { name, path, bundle, spoken = [], longer = [] } = target;
	if (!direct) {
		const words = task
			.normalize("NFC")
			.toLowerCase()
			.trim()
			.replace(/\s+/gu, " ");
		// A longer installed name is another app. It must be refused wherever it
		// is said, or the request may mean it.
		const rest = [...longer]
			.sort((a, b) => b.length - a.length)
			.reduce((text, other) => text.replaceAll(other, "\uFFFC"), words);
		if (
			rest
				.split(/(?<=[.!?;]) |, | (?:and|but|then|und|aber|dann)(?= )/u)
				.some((part) => part.includes("\uFFFC") && !REFUSAL.test(part))
		)
			return;
		const pattern = (other: string) =>
			other.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const app = pattern(name);
		const explicit = new RegExp(
			"^(?:(?:please|bitte) )?(?:open|launch|start|öffne|starte|switch to|wechsle zu) (?:the )?" +
				// Only a leading "open …" takes the app's other names.
				`(?:${[app, ...spoken.map(pattern)].join("|")})` +
				"(?:[.!?,]?$|[.!?;] |,? (?:and|then|und|dann|but|without|aber|ohne)\\b" +
				// A bare comma can also start a longer name, so it needs a constraint.
				"|, (?:do not|don['’]t|leave|keep|lass)\\b)",
			"u",
		).test(rest);
		const named =
			mentioned && !partial && asksFor(rest, app, name.toLowerCase());
		if (!explicit && !named) return;
	}
	return { bundle, path };
}

/** Voice can open an explicitly named HTTPS site in the reviewed browser.
 * Require a word after the URL so a partial transcript cannot truncate it. */
export function requestedPage(
	task: string,
	bundle: string | undefined,
): Action | undefined {
	if (bundle !== "com.apple.Safari" && bundle !== "com.google.Chrome") return;
	const url =
		/^(?:please )?(?:open|go to) (https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\/?) (?:and|then)\b/i.exec(
			task,
		)?.[1];
	if (url) return { action: "open_page", text: url, x: 0, y: 0, x2: 0, y2: 0 };
}

export function canFollowWindow(
	scope: { display: boolean; taskId: string; expires: number },
	taskId: string,
	now: number,
	expected:
		| { pid: number; window: number; bundle: string | undefined }
		| { bundle: string; path: string }
		| undefined,
	actual: { pid: number; window: number; bundle: string | undefined },
) {
	return (
		scope.display &&
		scope.taskId === taskId &&
		scope.expires > now &&
		actual.window > 0 &&
		!!actual.bundle &&
		expected?.bundle === actual.bundle &&
		("path" in expected ||
			(expected.pid === actual.pid && expected.window === actual.window))
	);
}

type Front = { pid: number; window: number; bounds?: string };

export function sameMacWindow(reviewed: Front, now: Front | undefined) {
	return (
		now?.pid === reviewed.pid &&
		now.window === reviewed.window &&
		now.bounds === reviewed.bounds
	);
}

/**
 * Clicking Allow can leave the Control Mac panel with the keyboard while the
 * reviewed app stays in front, so keys would reach Tedix. Give the keyboard
 * back to the same reviewed window only; anything else is a changed target.
 *
 * macOS does not always say who has the keyboard; some systems never do.
 * Then Tedix lets go of it, brings the reviewed window forward again and asks
 * a few more times. If the owner stays unknown, no Tedix window may have the
 * keyboard and the same window must be in front. Typed text is compared with
 * the reviewed field afterwards. A shortcut is not, so for it the app must
 * also report its own focus inside the reviewed window.
 * Not covered: another app's floating panel, such as Spotlight, that holds
 * the keyboard while macOS names nobody.
 */
export async function returnKeyboard(
	reviewed: Front,
	own: number,
	io: {
		observed: Front | undefined;
		front: () => Promise<Front | undefined>;
		/** The process that receives keys now, if macOS says. */
		keyboard: () => Promise<number | undefined>;
		/** Whether a Tedix window has the keyboard, as Tedix itself sees it. */
		ownFocused: () => boolean;
		/** Makes every Tedix window give up the keyboard. */
		release: () => void;
		activate: () => Promise<unknown>;
		wait: () => Promise<unknown>;
		aborted: () => boolean;
		/** The helper compares the result with what was reviewed. */
		checked: boolean;
		/**
		 * Whether the reviewed app reports its focus inside the reviewed window.
		 * It says the same while a panel elsewhere has the keyboard.
		 */
		focusInside: () => Promise<boolean>;
	},
): Promise<"ready" | "changed" | "unconfirmed"> {
	const same = async () =>
		sameMacWindow(reviewed, await io.front().catch(() => undefined));
	const keyboard = () => io.keyboard().catch(() => undefined);
	if (io.aborted() || !sameMacWindow(reviewed, io.observed)) return "changed";
	let owner = await keyboard();
	if (owner === reviewed.pid) return "ready";
	if (owner && owner !== own) return "changed";
	if (!owner) io.release();
	await io.activate().catch(() => undefined);
	let unknown = 0;
	for (let n = 0; n < 10 && !io.aborted(); n++) {
		owner = await keyboard();
		if (owner === reviewed.pid) return (await same()) ? "ready" : "changed";
		if (owner && owner !== own) return "changed";
		if (!owner && !io.ownFocused() && ++unknown === 3)
			return !(await same())
				? "changed"
				: io.checked || (await io.focusInside().catch(() => false))
					? "ready"
					: "unconfirmed";
		await io.wait();
	}
	return io.aborted() || owner === own || io.ownFocused()
		? "changed"
		: "unconfirmed";
}

/** Exit status of the native activate command when a sibling window is focused. */
export function macActivationWrongWindow(error: unknown) {
	return (
		error instanceof Error &&
		error.cause instanceof Error &&
		"code" in error.cause &&
		error.cause.code === 3
	);
}

export function macInput(root: string) {
	const helper = join(
		root.replace(/\.asar$/, ".asar.unpacked"),
		"out",
		"mac-control",
		process.arch,
	);
	function run(
		file: string,
		args: string[],
		signal: AbortSignal,
		input?: string,
		timeout = 4000,
	) {
		return new Promise<string>((resolve, reject) => {
			// execFile would still start the program, then kill it.
			signal.throwIfAborted();
			const child = execFile(
				file,
				args,
				{ signal, timeout },
				// The helper prints why it refused.
				(err, out) =>
					err
						? reject(out.trim() ? Error(out.trim(), { cause: err }) : err)
						: resolve(out.trim()),
			);
			child.stdin?.on("error", reject);
			child.stdin?.end(input);
		});
	}
	function observe(
		mode: string,
		signal: AbortSignal,
		receive: (event: string) => void,
		args: string[] = [],
	) {
		const child = spawn(helper, [mode, ...args], {
			stdio: ["ignore", "pipe", "ignore"],
			signal,
		});
		const lines = createInterface({ input: child.stdout });
		// Lines already read when the watch ends must not reach the next one.
		lines.on("line", (line) => {
			if (!signal.aborted) receive(line);
		});
		child.on("error", () => {});
		child.once("close", () => {
			if (!signal.aborted) receive("unavailable");
		});
	}
	return {
		async screenAlertVisible(signal: AbortSignal) {
			return (
				(await run(helper, ["screen-alert-visible"], signal)) === "visible"
			);
		},
		async waitForScreenAlert(signal: AbortSignal) {
			return (
				(await run(helper, ["wait-screen-alert"], signal, undefined, 0)) ===
				"dismissed"
			);
		},
		watch(
			signal: AbortSignal,
			receive: (event: string) => void,
			reviseKey?: string,
		) {
			observe("monitor", signal, receive, reviseKey ? [reviseKey] : []);
		},
		watchFront(
			signal: AbortSignal,
			receive: (
				pid: number,
				previous?: { pid: number; window: number },
			) => void,
		) {
			observe("front-monitor", signal, (event) => {
				const [pid, prior, window] = event.split(" ").map(Number);
				receive(
					pid || 0,
					pid === process.pid && prior && window
						? { pid: prior, window }
						: undefined,
				);
			});
		},
		inspect(
			action: Action,
			pid: number,
			display: number,
			signal: AbortSignal,
			window?: number,
			background = false,
		) {
			if (
				background &&
				(!window || !["click", "type", "drag"].includes(action.action))
			)
				throw Error("Unsupported background action or missing window");
			return run(
				helper,
				["inspect"],
				signal,
				JSON.stringify({ ...action, pid, display, background, window }),
			);
		},
		destination(
			action: Action,
			display: number,
			signal: AbortSignal,
			raise?: { id: number; pid: number; window: number; target: string },
		) {
			return run(
				helper,
				[
					"destination",
					String(display),
					String(action.x),
					String(action.y),
					String(raise?.id ?? 0),
				],
				signal,
				raise && JSON.stringify({ ...action, display, ...raise }),
			);
		},
		openDestination(path: string, signal: AbortSignal, bundle?: string) {
			return run(
				"/usr/bin/open",
				bundle ? ["-b", bundle, path] : [path],
				signal,
			);
		},
		activate(
			window: number,
			signal: AbortSignal,
			front?: { pid: number; bounds: string },
		) {
			return run(
				helper,
				[
					"activate",
					String(window),
					...(front ? [String(front.pid), front.bounds] : []),
				],
				signal,
			);
		},
		async restore(
			target: Front,
			signal: AbortSignal,
			stillReviewed: () => boolean,
			/** Restore the exact window even if its bounds are unknown or changed. */
			anyPlace = false,
		) {
			const bounds = anyPlace ? "any" : target.bounds;
			if (!target.window || !bounds || signal.aborted || !stillReviewed())
				return;
			try {
				await run(
					helper,
					[
						"restore",
						String(process.pid),
						String(target.pid),
						String(target.window),
						bounds,
					],
					signal,
				);
				for (let i = 0; i < 10 && !signal.aborted && stillReviewed(); i++) {
					const front = await this.snapshot(signal, 0, false);
					if (
						(anyPlace
							? front.pid === target.pid && front.window === target.window
							: sameMacWindow(target, front)) &&
						!signal.aborted &&
						stillReviewed()
					)
						return front;
					if (front.pid !== process.pid) return;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			} catch {
				// Activation is best-effort. An absent or changed target stays refused.
			}
		},
		/** What only these windows read. Never log or send it. */
		async windowText(
			refused: RegExp,
			typedInto: number,
			/** "window:" and "app:" to read, "no-window:" and "no-app:" not to. */
			scope: string[],
			signal: AbortSignal,
		): Promise<string[]> {
			try {
				return JSON.parse(
					await run(
						helper,
						[
							"window-text",
							String(process.pid),
							refused.source,
							String(typedInto),
							...scope,
						],
						signal,
					),
				);
			} catch {
				// Nothing to compare with, and a failure can quote what was read.
				return [];
			}
		},
		async keyboard(signal: AbortSignal) {
			return Number(await run(helper, ["keyboard"], signal)) || undefined;
		},
		/** Whether the app's own focus is inside this window. No proof that keys arrive there. */
		async keyboardInside(window: number, signal: AbortSignal) {
			const answer = await run(
				helper,
				["keyboard-window", String(window)],
				signal,
			);
			return answer.trim() === "1";
		},
		async rememberWindow(window: number, pid: number, signal: AbortSignal) {
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(750)]);
			const picture = await run(
				helper,
				["memory-window", String(window), String(pid)],
				deadline,
			);
			if (/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(picture))
				return "data:image/jpeg;base64," + picture;
		},
		async snapshot(
			signal: AbortSignal,
			selected = 0,
			wake = true,
			planning = false,
		) {
			const prefix = planning ? "plan-" : "";
			const [pid, name, window, bundle, bounds, focus] = (
				await run(
					helper,
					selected
						? [prefix + "window", String(selected)]
						: [prefix + (wake ? "front" : "focus")],
					signal,
				)
			).split("\n");
			if (!Number.isInteger(Number(pid)) || !name)
				throw Error("No active application");
			// With no window the helper prints no frame, and a planning read's
			// focus line takes its place.
			const frame = Number(window) ? bounds : undefined;
			const [x = 0, y = 0, width = 0, height = 0] = (frame ?? "")
				.split(",")
				.map(Number);
			return {
				pid: Number(pid),
				name,
				window: Number(window),
				bundle,
				bounds: frame,
				focus: focus === "-" ? undefined : focus,
				rect: { x, y, width, height },
			};
		},
		async perform(
			action: Action,
			pid: number,
			display: number,
			signal: AbortSignal,
			target: string,
			window?: number,
			background = false,
			timing?: { expiryUptimeMs: number; bounds: string },
		) {
			if (
				background &&
				(!window || !["click", "type", "drag"].includes(action.action))
			)
				throw Error("Unsupported background action or missing window");
			if (action.action === "open_app")
				return run("/usr/bin/open", ["-a", action.text], signal);
			// It says what the control shows afterwards.
			return run(
				helper,
				[],
				signal,
				JSON.stringify({
					...action,
					beats: keyCycle(action),
					pid,
					display,
					background,
					window,
					target,
					timing,
				}),
				4000 + (action.action === "hold" ? action.x2 : 0),
			);
		},
	};
}

/** A model on this Mac that can read pictures. */
export type LocalScreenModel = {
	port: number;
	model: string;
	provider: LocalModelProvider;
};
/** An answer about the picture. The model server allows no action in it. */
const answerSchema = {
	...stepSchema,
	properties: {
		...stepSchema.properties,
		action: { type: "string", enum: ["done", "blocked", "wait"] },
	},
};

type PlannedInput = {
	action: Action;
	routineEdit: boolean;
	completes?: boolean;
	/** The text is taken over from its source, unless declared otherwise. */
	copied?: boolean;
	timing?: StepTiming;
};
type ScreenPlan = (
	| (PlannedInput & {
			/** An unreadable tail is not a clean end with no follow-ups. */
			then: Promise<PlannedInput[] | undefined>;
			message?: undefined;
	  })
	| { action?: undefined; message: string; region?: Area }
) & {
	/** The planner declared that the person wants to be shown. No input runs. */
	show?: boolean;
	/** To show, never to run. */
	drawings?: Drawings;
};

/**
 * Passes on each drawing of one reply, in pixels of its picture. Those of a
 * streamed reply can arrive after the step.
 */
type Drawings = (show: (drawing: ScreenDrawing) => void) => void;

/** Keeps drawings until the reply they came with is taken. */
function drawingFeed() {
	const held: ScreenDrawing[] = [];
	let show: ((drawing: ScreenDrawing) => void) | undefined;
	return {
		add(drawing: ScreenDrawing) {
			if (show) show(drawing);
			else held.push(drawing);
		},
		to(next: (drawing: ScreenDrawing) => void) {
			show = next;
			held.splice(0).forEach(next);
		},
	};
}

function azureRetryAt(headers: Headers, now: number) {
	const milliseconds = headers.get("retry-after-ms");
	if (milliseconds && /^\d+$/.test(milliseconds)) {
		const at = now + Number(milliseconds);
		if (Number.isSafeInteger(at)) return at;
	}
	const retry = headers.get("retry-after");
	if (!retry) return;
	const at = /^\d+$/.test(retry)
		? now + Number(retry) * 1000
		: /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(retry)
			? Date.parse(retry)
			: NaN;
	if (Number.isSafeInteger(at)) return at;
}

function azureBusy(retryAt: number | undefined, now: number) {
	const seconds =
		retryAt === undefined ? undefined : Math.ceil((retryAt - now) / 1000);
	return {
		message:
			"Azure screen analysis is busy. " +
			(seconds === undefined
				? "Azure didn’t say when to retry. Try again shortly."
				: seconds > 0
					? `Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`
					: "You can try again now."),
	};
}

export function screenPlanner(
	backend:
		| {
				/** The follow-ups arrive after the step; undefined if unreadable. */
				cloud: (
					context: ScreenContext,
					signal: AbortSignal,
					draw?: (drawing: ScreenDrawing) => void,
				) => Promise<{ step: unknown; then: Promise<unknown[] | undefined> }>;
		  }
		| { resource: string; key: string }
		| {
				local: LocalScreenModel;
				usage?: (model: string, inputTokens: number) => void;
		  },
	teach = false,
	verifiedCompletion = false,
) {
	let retryAt: number | undefined;
	return async (
		value: unknown,
		signal: AbortSignal,
		/** The person only asks about the picture. */
		look = false,
		/** Point at the step for the person, who does it. */
		show = teach,
		memory?: MacTaskContext,
		/** Also ask for the few steps that may follow without another look. */
		sequence = false,
		completionTime?: (ms: number) => void,
		/** The input just sent to this window, if the picture changed after it. */
		shown?: Action["action"],
		/** A program that asks cannot be shown anything. */
		mayShow = true,
		/** Only the declaration of the first reply is still wanted. */
		abandoned?: () => boolean,
	): Promise<ScreenPlan> => {
		const {
			task,
			frame,
			history: previous = [],
			recent,
			width,
			height,
			capturedAt,
			untyped,
			drawings: canDraw,
		} = value as {
			/** The caller can show drawings, so a local model may answer with them. */
			drawings?: boolean;
			/** A text is still held, with or without other input already sent. */
			untyped?: "noInput" | "inputSent";
			task: string;
			frame: string;
			history?: string[];
			recent?: ScreenContext["recent"];
			width: number;
			height: number;
			capturedAt?: number;
		};
		if (
			typeof task !== "string" ||
			!task.trim() ||
			task.length > 3000 ||
			!Array.isArray(previous) ||
			previous.length > 24 ||
			typeof frame !== "string" ||
			!frame.startsWith("data:image/jpeg;base64,") ||
			frame.length > 5000000 ||
			![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 1920)
		)
			throw Error("Invalid screen context");
		let context: ScreenContext = {
			task,
			frame,
			...(memory
				? { timeline: memory.snapshot(frame) }
				: { history: previous, ...(recent && { recent }) }),
			width,
			height,
			teach: show,
		};
		const results = context.timeline?.entries.filter(
			(entry) => entry.kind === "result",
		);
		const history = results?.map((entry) => entry.text!) ?? previous;
		const typed = results?.map((entry) => memory!.typed(entry));
		const unsent = results?.map((entry) => memory!.unsent(entry));
		const local = "local" in backend ? backend.local : undefined;
		if (canDraw) context.drawings = true;
		if (sequence && !show && !look && (!local || verifiedCompletion)) {
			context.steps = true;
			if (!local && Number.isFinite(capturedAt)) context.timedSteps = true;
		}
		if (verifiedCompletion && !show && !look) context.verifiedCompletion = true;
		if (!show && !look) context.checksCopies = true;
		if (memory && !local && !show && !look) context.notes = true;
		if (mayShow && !show && !look) context.declaresShow = true;
		/** Stays true once any reply declares it. */
		let declared = false;
		const acting = local && !show && !look;
		// Make loops apparent without filling the prompt with copies of an action.
		const steps: { step: string; count: number }[] = [];
		if (acting) {
			for (const step of history) {
				const last = steps.at(-1);
				if (last && last.step === step) last.count++;
				else steps.push({ step, count: 1 });
			}
		}
		type Reply = {
			step: unknown;
			then: Promise<unknown[] | undefined>;
			drawings?: Drawings;
		};
		type ModelStep = {
			action: string;
			text: string;
			x: number;
			y: number;
			x2: number;
			y2: number;
			routineEdit?: boolean;
			exactText?: boolean;
			completes?: boolean;
			copied?: boolean;
			timing?: unknown;
			then?: unknown[];
			showOnly?: boolean;
		};
		async function requestStep(
			context: ScreenContext,
			cancel = signal,
		): Promise<Reply | { message: string }> {
			if ("cloud" in backend) {
				const feed = context.drawings ? drawingFeed() : undefined;
				const reply = await backend.cloud(context, cancel, feed?.add);
				return feed ? { ...reply, drawings: feed.to } : reply;
			} else if ("resource" in backend) {
				const now = Date.now();
				if (retryAt !== undefined && now < retryAt)
					return azureBusy(retryAt, now);
				const requestSignal = AbortSignal.any([
					signal,
					AbortSignal.timeout(25000),
				]);
				const response = await fetch(
					`https://${backend.resource}.openai.azure.com/openai/v1/responses`,
					{
						method: "POST",
						redirect: "error",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer " + backend.key,
						},
						signal: requestSignal,
						body: JSON.stringify(screenRequest(context, undefined, true)),
					},
				);
				if (!response.ok) {
					void response.body?.cancel().catch(() => {});
					if (response.status !== 429)
						throw Error("Screen analysis failed (" + response.status + ")");
					const rejectedAt = Date.now();
					retryAt = azureRetryAt(response.headers, rejectedAt);
					return azureBusy(retryAt, rejectedAt);
				}
				const records = macStepRecords(
					response,
					!!context.steps,
					() => Error("Incomplete Azure screen plan"),
					!!context.timedSteps,
					undefined,
					!!context.timeline?.recallRange,
					context,
				);
				const first = await records.next().catch((error: unknown) => {
					requestSignal.throwIfAborted();
					throw error;
				});
				if (first.done || first.value.type !== "step") {
					await records.return();
					throw Error("No next action");
				}
				const feed = context.drawings ? drawingFeed() : undefined;
				return {
					step: first.value.step,
					then: (async () => {
						const steps: unknown[] = [];
						try {
							for await (const record of records)
								if (record.type === "drawing") feed?.add(record.drawing);
								else if (record.type === "then") steps.push(record.step);
								else return undefined;
							requestSignal.throwIfAborted();
							return steps;
						} catch {
							return undefined;
						}
					})(),
					...(feed && { drawings: feed.to }),
				};
			} else {
				const { local } = backend;
				const instructions = screenInstructions(context, true);
				const ollama = local.provider === "ollama";
				const full = context.steps
					? screenSequenceFormat(context, true).flat
					: screenStepFormat(context, false, true);
				// An answer may point at things too, and still runs no action.
				const schema = !look
					? full
					: context.drawings
						? {
								...full,
								properties: {
									...answerSchema.properties,
									drawings: (full.properties as { drawings?: object }).drawings,
								},
								required: [...answerSchema.required, "drawings"],
							}
						: answerSchema;
				// Small local models sometimes report readiness as completion. Ask for
				// the initial position while the object is still visible.
				const locate =
					!show &&
					!look &&
					!history.length &&
					/\b(?:track|follow) (?:that|this|the|a|an) [^.!?\n]{0,80}\b(?:mov(?:es?|ing)|across|through|around|shuffle|disappears?)\b/i.test(
						task,
					);
				const requestText = locate
					? task +
						"\nCurrent step: locate the object to track in this picture. Return wait with a tight rectangle around it and its name as text. No clicks. If hidden or missing, return blocked."
					: task;
				const request = {
					model: local.model,
					temperature: 0,
					// Drawings come last, and need room of their own.
					max_tokens: context.drawings ? 2000 : 1000,
					// Thinking first takes seconds a step and can use up the answer.
					...(ollama ? { reasoning_effort: "none" } : {}),
					stream: false,
					messages: [
						{
							role: "system",
							content:
								instructions +
								(acting
									? " Skip completed steps. Change approach after ineffective repeats. While work continues, act or wait. For done, name the visible final result, not setup or progress."
									: "") +
								` For type, x,y is the field to write into. For pointer movement alone use move, never click.${show ? "" : context.declaresShow ? " Answer questions about what is on screen via done without clicking." : " Answer questions via done without clicking."} Use key names like enter, never control characters. Flat JSON only: ${context.declaresShow ? "showOnly boolean, " : ""}routineEdit boolean, action (${schema.properties.action.enum.join("|")}), x,y,x2,y2 integers, text string, exactText boolean${context.checksCopies ? ", copied boolean" : ""}${context.verifiedCompletion ? ", completes boolean" : ""}${context.drawings ? ", drawings array" : ""}${context.steps ? ", then array" : ""}.`,
						},
						{
							role: "user",
							content: [
								...(context.timeline
									? screenEvidence({ ...context, task: requestText }).map(
											(entry) =>
												"text" in entry
													? { type: "text", text: entry.text }
													: {
															type: "image_url",
															image_url: { url: entry.frame },
														},
										)
									: [
											{
												type: "text",
												text: JSON.stringify({
													request: requestText,
													previousSteps: acting
														? steps.map((entry) =>
																entry.count === 1 ? entry.step : entry,
															)
														: history,
												}),
											},
										]),
								{ type: "image_url", image_url: { url: frame } },
							],
						},
					],
					response_format: {
						type: "json_schema",
						json_schema: {
							name: "step",
							strict: true,
							schema,
						},
					},
				};
				const deadline = AbortSignal.timeout(60_000);
				const operation = AbortSignal.any([signal, deadline]);
				let receivedHeaders = false;
				try {
					const answer = await fetch(
						`http://127.0.0.1:${local.port}${ollama ? "/api/chat" : "/v1/chat/completions"}`,
						{
							method: "POST",
							redirect: "error",
							headers: { "Content-Type": "application/json" },
							signal: operation,
							body: JSON.stringify(
								ollama ? ollamaChatRequest(request) : request,
							),
						},
					);

					receivedHeaders = true;
					operation.throwIfAborted();
					if (!answer.ok) {
						void answer.body?.cancel().catch(() => {});
						return { message: localPlanFailure.localHttpError };
					}
					const response = ollama
						? await ollamaChatResponse(answer, false)
						: answer;
					const result = (await response.json()) as {
						choices?: { message?: { content?: unknown } }[];
						model?: string;
						usage?: { prompt_tokens?: number };
					};
					operation.throwIfAborted();
					if (
						backend.usage &&
						result.model &&
						typeof result.usage?.prompt_tokens === "number"
					)
						backend.usage(result.model, result.usage.prompt_tokens);
					const message = result?.choices?.[0]?.message;
					const content = message?.content;
					if (
						message &&
						(content == null ||
							(typeof content === "string" && !content.trim()))
					)
						return { message: localPlanFailure.localEmpty };
					if (typeof content !== "string")
						return { message: localPlanFailure.localMalformed };
					let parsed: unknown;
					let complete = true;
					try {
						parsed = JSON.parse(content);
					} catch (error) {
						complete = false;
						parsed =
							context.drawings &&
							stepBeforeDrawings(content, !!context.declaresShow);
						if (!parsed) throw error;
					}
					const localStep = parsed as ModelStep & { drawings?: unknown };
					if (
						!localStep ||
						typeof localStep !== "object" ||
						Array.isArray(localStep)
					)
						return { message: localPlanFailure.localMalformed };
					const drawn = context.drawings
						? localDrawings(localStep.drawings, context)
						: [];
					const feed = drawingFeed();
					drawn.forEach(feed.add);
					return {
						step: recallAction(localStep, !!context.timeline?.recallRange),
						then: Promise.resolve(
							complete &&
								(localStep.then === undefined || Array.isArray(localStep.then))
								? (localStep.then ?? [])
								: undefined,
						),
						...(drawn.length && { drawings: feed.to }),
					};
				} catch (error) {
					signal.throwIfAborted();
					if (deadline.aborted)
						return { message: localPlanFailure.localTimeout };
					if (error instanceof SyntaxError)
						return { message: localPlanFailure.localMalformed };
					return {
						message: receivedHeaders
							? localPlanFailure.localIncomplete
							: localPlanFailure.localConnection,
					};
				}
			}
		}
		/** What the planner waits for a completion check counts as such. */
		function infer(context: ScreenContext) {
			if (!completionTime || !context.timeline?.checking)
				return requestStep(context);
			const start = performance.now();
			return requestStep(context).finally(() =>
				completionTime(performance.now() - start),
			);
		}
		/**
		 * Asks for one decision on this picture, without a sequence. If work
		 * remains, the next turn can plan one once this action's outcome shows.
		 */
		const checkOf = (memory: MacTaskContext): ScreenContext => ({
			task,
			frame,
			width,
			height,
			teach: show,
			...(context.drawings && { drawings: true }),
			timeline: { ...memory.snapshot(frame, true), checking: true },
		});
		// The Mac confirmed the last step, or a double-click opened something,
		// which often ends a request to get somewhere. The answer may well be
		// done, and Tedix Cloud would then be asked to check it on this same
		// picture. Ask that at the same time instead of after the plan. Both must
		// say done. The check is dropped when the plan is a next step.
		const checkAbort = new AbortController();
		let checkUsed = false;
		let reply: Awaited<ReturnType<typeof requestStep>>;
		let recallUsed = false;
		let noted = false;
		try {
			const planning = infer(context);
			const check =
				"cloud" in backend &&
				memory &&
				context.timeline &&
				!show &&
				!look &&
				(confirmedByMac(history.at(-1)) ||
					// Without a recorded result a claim of done is not checked.
					(shown === "double_click" && history.length))
					? requestStep(
							checkOf(memory),
							AbortSignal.any([signal, checkAbort.signal]),
						).then(
							(reply) => ("message" in reply ? undefined : reply),
							() => undefined,
						)
					: undefined;
			reply = await planning;
			while (true) {
				signal.throwIfAborted();
				if ("message" in reply) return reply;
				const proposed = reply.step as ModelStep | undefined;
				if (!proposed || typeof proposed !== "object")
					throw Error("No next action");
				declared ||= !!context.declaresShow && proposed.showOnly === true;
				// A step did come, so this also says whether it is a lesson.
				if (abandoned?.()) return { message: "", show: declared };
				if (!memory || !context.timeline || show || declared || look) break;
				if (proposed.action === "recall") {
					if (recallUsed || !context.timeline.recallRange)
						return {
							message:
								"invalid: continue using the evidence already available.",
						};
					recallUsed = true;
					// The check beside the plan did not see what is recalled now.
					if (!checkUsed) checkAbort.abort();
					context.timeline = {
						...context.timeline,
						recallRange: undefined,
						recalled: memory.recall(
							proposed.x,
							proposed.x2,
							context.timeline.checking ? frame : undefined,
						),
					};
					reply = await infer(context);
					continue;
				}
				// A note sends nothing to the Mac. Plan again on the same picture
				// with the note in the context. Its text stays out of the log.
				if (
					context.notes &&
					proposed.action === "wait" &&
					/^note:/.test(String(proposed.text)) &&
					!proposed.y &&
					!proposed.y2
				) {
					const note = noteText(proposed);
					if (noted || !note || !memory.note(note))
						return {
							message:
								"invalid: no note taken. Continue with what is visible, or use select, cmd+c and cmd+v.",
						};
					noted = true;
					// The reply may already say what follows the note. That is the
					// planned action for this picture, checked like any first one.
					const [next, ...rest] =
						(await reply.then.catch(() => undefined)) ?? [];
					if (next && typeof next === "object" && !Array.isArray(next)) {
						reply = {
							step: { x: 0, y: 0, x2: 0, y2: 0, ...next },
							then: Promise.resolve(rest),
						};
						continue;
					}
					context.timeline = {
						...context.timeline,
						entries: memory.snapshot(frame).entries,
					};
					reply = await infer(context);
					continue;
				}
				if (
					!context.timeline.checking &&
					proposed.action === "done" &&
					history.length
				) {
					// A check could not make this claim stand, so none is asked.
					if (untyped || unsupportedStep(history, "done")) break;
					memory.record(
						"plan",
						"Proposed completion: " + String(proposed.text),
					);
					const asked = checkOf(memory);
					context = {
						...asked,
						timeline: {
							...asked.timeline!,
							...(recallUsed && { recallRange: undefined }),
							recalled: context.timeline.recalled,
						},
					};
					const waiting = performance.now();
					const raced = recallUsed ? undefined : await check;
					if (raced) {
						checkUsed = true;
						completionTime?.(performance.now() - waiting);
						reply = raced;
					} else reply = await infer(context);
					continue;
				}
				memory.record(
					"plan",
					String(proposed.action) +
						(proposed.action === "type"
							? " [text omitted]"
							: ": " + String(proposed.text)),
				);
				break;
			}
		} finally {
			if (!checkUsed) checkAbort.abort();
		}
		const step = reply.step as ModelStep;
		const showing = show || declared;
		const shows = declared ? { show: true } : {};
		// Beside every reply that stands, never beside one to be corrected.
		const drawn = reply.drawings ? { drawings: reply.drawings } : {};
		// Use the controller's bounded correction path. Never turn a claim
		// of completion into an input or retry it against the stale frame.
		if (
			acting &&
			!declared &&
			step.action === "done" &&
			(typeof step.text !== "string" ||
				/^(?:done|goal (?:reached|achieved)|task completed?)?[.!]*$/i.test(
					step.text.trim(),
				))
		)
			return {
				message:
					"invalid: describe the visible final result or choose the next step.",
			};
		// The person does a shown step, and a question has no steps to check.
		const checked = !showing && !look;
		// No picture makes up for a text that was never typed.
		if (checked && step.action === "done" && untyped) {
			const incomplete =
				untyped === "inputSent" ? partialSourceInput : NOT_TYPED;
			return {
				message: history.at(-1)?.endsWith(RETYPE)
					? incomplete
					: "invalid: a text was held back and not typed. " + RETYPE,
			};
		}
		const early =
			checked && step.action === "done" && unsupportedStep(history, "done");
		if (early) return { message: "invalid: " + early };
		const scale = (n: number, size: number) =>
			Number.isInteger(n) ? (local ? n : Math.floor((n * 1000) / size)) : NaN;
		const message = step.action + ": " + String(step.text).slice(0, 300);
		if (step.action === "wait" && !look) {
			const x = scale(step.x, width);
			const y = scale(step.y, height);
			const right = scale(step.x2, width);
			const bottom = scale(step.y2, height);
			if (
				!(x >= 0 && y >= 0 && right > x && bottom > y) ||
				step.x2 > (local ? 999 : width) ||
				step.y2 > (local ? 999 : height)
			)
				return {
					message: "blocked: I couldn’t locate a region to wait on.",
					...shows,
					...drawn,
				};
			const region: Area = { x, y, width: right - x, height: bottom - y };
			return { message, region, ...shows, ...drawn };
		}
		if (
			step.action === "done" ||
			step.action === "blocked" ||
			step.action === "wait"
		)
			return { message, ...shows, ...drawn };
		const action = parseAction({
			...step,
			x: scale(step.x, width),
			y: scale(step.y, height),
			x2: step.action === "drag" ? scale(step.x2, width) : step.x2,
			y2: step.action === "drag" ? scale(step.y2, height) : step.y2,
		});
		if (!action)
			return {
				message:
					step.action === "type"
						? "invalid: type takes one line of text for one field"
						: "invalid: that was not a possible action",
				...shows,
			};
		// Only pointed at: nothing of it is timed, followed up or completed.
		if (declared)
			return {
				action,
				routineEdit: false,
				then: Promise.resolve([]),
				show: true,
				...drawn,
			};
		const stuck = checked && unsupportedStep(history, action, typed, unsent);
		if (stuck) return { message: "invalid: " + stuck };
		const timing = StepTimingSchema.nullish().safeParse(step.timing);
		if (!timing.success || (timing.data && !context.timedSteps))
			return { message: "invalid: timing is not valid for this action" };
		// A tail with any invalid action must be planned again on a new picture.
		const followUps = (items: unknown[] | undefined) => {
			if (items?.length === 0) return [];
			if (!items || !context.steps) return;
			const then: PlannedInput[] = [];
			const offered = items as Record<string, unknown>[];
			for (const [index, item] of offered.entries()) {
				if (!item || typeof item !== "object") return;
				const drag = item.action === "drag";
				const placed = drag || item.action === "click";
				const follow =
					followUpActions.includes(item.action as "click") &&
					parseAction({
						action: item.action,
						x: placed ? scale(item.x as number, width) : 0,
						y: placed ? scale(item.y as number, height) : 0,
						x2: drag ? scale(item.x2 as number, width) : 0,
						y2: drag ? scale(item.y2 as number, height) : 0,
						text: item.text,
						exactText: item.exactText,
					});
				const timing = StepTimingSchema.nullish().safeParse(item.timing);
				if (!follow || !timing.success || (timing.data && !context.timedSteps))
					return;
				then.push({
					action: follow,
					routineEdit: item.routineEdit === true,
					// Without a declaration, typed text is held as a copy.
					...(follow.action === "type"
						? { copied: item.copied !== false }
						: {}),
					...(context.verifiedCompletion &&
					item.completes === true &&
					item.routineEdit === true &&
					(follow.action === "type" ||
						savesAfterTyping(follow, then.at(-1)?.action ?? action)) &&
					index === offered.length - 1 &&
					!timing.data
						? { completes: true }
						: {}),
					...(timing.data ? { timing: timing.data } : {}),
				});
			}
			return then;
		};
		return {
			action,
			...drawn,
			routineEdit: step.routineEdit === true,
			...(action.action === "type" ? { copied: step.copied !== false } : {}),
			completes:
				!!context.verifiedCompletion &&
				step.completes === true &&
				step.routineEdit === true &&
				action.action === "type" &&
				!timing.data,
			...(timing.data ? { timing: timing.data } : {}),
			// Tedix Cloud sends them after the action: it can be checked and
			// reviewed meanwhile. Never rejects.
			then: reply.then.then(followUps).catch(() => undefined),
		};
	};
}
