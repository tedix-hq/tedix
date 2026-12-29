/**
 * Short spoken commands that Control Mac does at once, without a model call.
 * Only a whole, known sentence counts. Everything else goes to the model.
 *
 * The rules follow OpenSky's app/commands.js and app/shortcuts.js (MIT,
 * Copyright (c) 2026 Saad Kamal and Opensky contributors) and the early
 * actions of MiniSkydive's agent/runtime.py (Apache-2.0).
 */

/** The same shape as an action of the screen planner. */
export interface MacCommandAction {
	action: "open_app" | "scroll" | "press";
	x: number;
	y: number;
	x2: number;
	y2: number;
	text: string;
}

export type MacCommand =
	| { type: "stop" }
	| { type: "action"; name: string; action: MacCommandAction };

export interface MacCommandContext {
	/** Names of the installed apps, as `open -a` takes them. */
	apps: readonly string[];
	/** The bundle id of the app the action would go to. */
	bundle?: string;
}

const PAGE = 600;
const LITTLE = 200;
const FOLLOW_UP_MS = 15_000;
/** The live voice session answers later than this Mac hears. */
const HEARD_TWICE_MS = 6_000;

/** Command+[ means Back here. In an editor it moves text instead. */
const HAS_BACK = new Set([
	"com.apple.Safari",
	"com.apple.finder",
	"com.google.Chrome",
	"com.microsoft.edgemac",
	"com.brave.Browser",
	"company.thebrowser.Browser",
	"org.mozilla.firefox",
]);

/** What people call an app, in English and German, and its name on the Mac. */
const APP_NAMES: Record<string, string> = {
	browser: "Safari",
	chrome: "Google Chrome",
	edge: "Microsoft Edge",
	word: "Microsoft Word",
	excel: "Microsoft Excel",
	powerpoint: "Microsoft PowerPoint",
	outlook: "Microsoft Outlook",
	teams: "Microsoft Teams",
	"vs code": "Visual Studio Code",
	zoom: "zoom.us",
	settings: "System Settings",
	"system preferences": "System Settings",
	systemeinstellungen: "System Settings",
	einstellungen: "System Settings",
	rechner: "Calculator",
	taschenrechner: "Calculator",
	kalender: "Calendar",
	notizen: "Notes",
	erinnerungen: "Reminders",
	nachrichten: "Messages",
	kontakte: "Contacts",
	fotos: "Photos",
	musik: "Music",
	karten: "Maps",
	vorschau: "Preview",
	wetter: "Weather",
	uhr: "Clock",
};

/** The screen planner never works in these, so they are not opened here. */
const NEVER_OPEN = /terminal|iterm|keychain|schlüsselbund|passwords|tedix/i;

const STOP =
	/^(?:stop|stop it|stop now|stop that|cancel|cancel that|stopp|halt|hör auf|abbrechen|abbruch|anhalten)$/;
const BACK = /^(?:go back|back|geh zurück|gehe zurück|zurück)$/;
const UNDO =
	/^(?:undo|undo that|undo it|rückgängig|rückgängig machen|mach das rückgängig|mache das rückgängig)$/;
const MORE =
	/^(?:a (?:little|bit) more|more|again|noch (?:ein bisschen|ein wenig|etwas|mal|einmal)|weiter)$/;
const SCROLL = [
	/^scroll (?<way>up|down)(?<little> a (?:little|bit|little bit))?(?: (?:more|again))?$/,
	/^scroll(?:e|en)?(?<little> (?:ein bisschen|ein wenig|etwas))?(?: (?:weiter|nochmal))? (?:nach )?(?<way>unten|oben|runter|hoch|rauf)$/,
	/^(?<little>(?:ein bisschen|ein wenig|etwas) )?(?:weiter )?(?:nach )?(?<way>unten|oben|runter|hoch) scrollen$/,
];
const OPEN = [
	/^(?:open|open up|launch|start) (?:the )?(?<app>.+?)(?: app)?$/,
	/^(?:öffne|oeffne|starte) (?:den |die |das )?(?<app>.+?)$/,
	/^(?:den |die |das )?(?<app>.+?) (?:öffnen|starten)$/,
];

/** Lower case, without the greeting, the "please" and the last full stop. */
function spoken(text: string): string {
	return text
		.normalize("NFC")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[.!…]+$/u, "")
		.replace(/^(?:(?:hey|ok|okay) )?tedix[,.!]? /, "")
		.replace(/^(?:please|bitte),? /, "")
		.replace(/,? (?:please|bitte)$/, "")
		.replace(/ bitte /, " ")
		.trim();
}

/** Somebody in a hurry says it more than once: "Stop, stop, stop!" */
const once = (text: string) =>
	text.replace(/^(\p{L}+)(?:[\s\p{P}]+\1)+$/u, "$1");

function act(
	name: string,
	action: MacCommandAction["action"],
	text: string,
	scroll = 0,
): MacCommand {
	return {
		type: "action",
		name,
		action: { action, x: 500, y: 500, x2: 0, y2: scroll, text },
	};
}

const scrollBy = (pixels: number) =>
	act(pixels < 0 ? "scroll up" : "scroll down", "scroll", "", pixels);

function openApp(said: string, apps: readonly string[]) {
	const wanted = (APP_NAMES[said] ?? said).toLowerCase();
	const app = apps.find((name) => name.toLowerCase() === wanted);
	return app && !NEVER_OPEN.test(app)
		? act(`open ${app}`, "open_app", app)
		: undefined;
}

/** The command that this whole sentence says, or nothing. */
export function macCommand(
	text: string,
	{ apps, bundle }: MacCommandContext,
): MacCommand | undefined {
	const said = spoken(text);
	if (STOP.test(once(said))) return { type: "stop" };
	if (BACK.test(said))
		return bundle && HAS_BACK.has(bundle)
			? act("go back", "press", "cmd+[")
			: undefined;
	if (UNDO.test(said)) return act("undo", "press", "cmd+z");
	for (const pattern of SCROLL) {
		const found = pattern.exec(said)?.groups;
		if (found) {
			const pixels = found.little ? LITTLE : PAGE;
			return scrollBy(
				/^(?:up|oben|hoch|rauf)$/.test(found.way ?? "") ? -pixels : pixels,
			);
		}
	}
	for (const pattern of OPEN) {
		const app = pattern.exec(said)?.groups?.app;
		const command = app && openApp(app, apps);
		if (command) return command;
	}
	return undefined;
}

/** What the controller does with the words it just got. */
export type Heard =
	| { do: "run"; command: MacCommand }
	/** Already done from the first words of this sentence. */
	| { do: "nothing" }
	/** Not a known command. `done` was already carried out from its start. */
	| { do: "ask_model"; done?: string }
	/** Partial words that say nothing yet. */
	| { do: "wait" };

/**
 * Follows one conversation. Words arrive several times while somebody speaks:
 * partial text first, the final sentence last. Scrolling, opening an app and
 * stopping start with the partial words, since a longer sentence loses nothing
 * by them. Back and undo wait for the whole sentence: "undo the last two".
 */
export function macCommands(now: () => number = () => performance.now()) {
	let sentence: string | number | undefined;
	let early: MacCommand | undefined;
	let scrolled: { at: number; pixels: number } | undefined;
	let ran: Array<{ at: number; name: string }> = [];

	const label = (command: MacCommand) =>
		command.type === "stop" ? "stop" : command.name;

	function find(text: string, context: MacCommandContext) {
		if (
			scrolled &&
			now() - scrolled.at < FOLLOW_UP_MS &&
			MORE.test(spoken(text))
		)
			return scrollBy(Math.sign(scrolled.pixels) * LITTLE);
		return macCommand(text, context);
	}

	const recent = () =>
		(ran = ran.filter(({ at }) => now() - at < HEARD_TWICE_MS));

	function run(command: MacCommand): Heard {
		recent().push({ at: now(), name: label(command) });
		scrolled =
			command.type === "action" && command.action.action === "scroll"
				? { at: now(), pixels: command.action.y2 }
				: undefined;
		return { do: "run", command };
	}

	return {
		/** `utterance` is the same for all texts of one spoken sentence. */
		hear(
			utterance: string | number,
			text: string,
			final: boolean,
			context: MacCommandContext,
		): Heard {
			if (sentence !== utterance) {
				sentence = utterance;
				early = undefined;
			}
			const done = early;
			if (!final) {
				const command = macCommand(text, context);
				if (
					!command ||
					(command.type === "action" && command.action.action === "press")
				)
					return { do: "wait" };
				if (done && label(done) === label(command)) return { do: "nothing" };
				early = command;
				return run(command);
			}
			early = undefined;
			const command = find(text, context);
			if (command && done && label(done) === label(command))
				return { do: "nothing" };
			if (command) return run(command);
			scrolled = undefined;
			return done
				? { do: "ask_model", done: label(done) }
				: { do: "ask_model" };
		},
		/**
		 * The live voice session hears the same words and may ask for the same
		 * thing. True when this Mac just did it; each time counts once, so
		 * saying it twice still does it twice.
		 */
		alreadyDone(task: string, context: MacCommandContext): boolean {
			const command = macCommand(task, context);
			const at = command
				? recent().findIndex(({ name }) => name === label(command))
				: -1;
			if (at < 0) return false;
			ran.splice(at, 1);
			return true;
		},
		/** A command did not work, so it is not done and nothing follows it. */
		failed() {
			scrolled = undefined;
			ran.pop();
		},
	};
}
