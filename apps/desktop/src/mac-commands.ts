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
	/** From the same foreground snapshot as bundle, only for whole-display control. */
	frontApp?: string;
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
	/^(?:stop|stop it|stop now|stop that|stop sharing|end (?:the )?session|cancel|cancel that|stopp|halt|hör auf|abbrechen|abbruch|anhalten)$/;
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
	return (
		text
			.normalize("NFC")
			.toLowerCase()
			.replace(/\s+/g, " ")
			.trim()
			.replace(/[.!…]+$/u, "")
			// Only accept sound-alikes as part of an explicit greeting.
			.replace(/^(?:tedix|(?:hey|ok|okay),? (?:tedix|teddics|tedx))[,.!]? /, "")
			.replace(/^(?:please|bitte)[,.!]? /, "")
			.replace(/[,.!]? (?:please|bitte)$/, "")
			.replace(/ bitte /, " ")
			.trim()
	);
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

/** Partial speech can end mid-word ("Open Ch"). Only delay speculative
 * planning. Never use a prefix to authorize or execute an action. */
export function pendingMacCommand(text: string) {
	const said = spoken(text);
	if (!said || browserCommand(text) || requestedWindow(text)) return true;
	if (/^(?:hey|ok|okay),?(?: te[a-z]*)?$/.test(said)) return true;
	// Early transcripts can repeat syllables even for a known app name.
	if (/^(?:open|launch|start|öffne|starte)(?: [^ ]+){0,2}$/u.test(said))
		return true;
	return (
		[
			"please",
			"bitte",
			"open a new tab",
			"create a new tab",
			"new tab",
			"switch to the",
			"bring up",
			"click on the",
			"select the",
			"focus the",
		].some((command) => command.startsWith(said)) ||
		/^(?:click(?: on)?|select) (?:the )?[^ ]+(?: w[a-z]*)?$/.test(said)
	);
}

export function browserCommand(text: string) {
	const said = spoken(text);
	if (
		/^(?:(?:open|create) (?:a )?new tab|new tab|(?:öffne (?:einen )?)?neuen tab|neuer tab)$/.test(
			said,
		)
	)
		return act("open a new tab", "press", "cmd+t");
	if (
		/^(?:(?:(?:go|switch) to (?:the )?)?next tab|nächster tab|(?:wechsle |wechsel )?zum nächsten tab)$/.test(
			said,
		)
	)
		return act("next tab", "press", "ctrl+tab");
	if (
		/^(?:(?:(?:go|switch) to (?:the )?)?previous tab|vorheriger tab|(?:wechsle |wechsel )?zum vorherigen tab)$/.test(
			said,
		)
	)
		return act("previous tab", "press", "ctrl+shift+tab");
	if (
		/^(?:(?:(?:focus|select) (?:the )?)?address bar|adressleiste|adressleiste auswählen)$/.test(
			said,
		)
	)
		return act("focus the address bar", "press", "cmd+l");
	if (
		/^(?:find on (?:this )?page|auf (?:dieser |der )?seite suchen)$/.test(said)
	)
		return act("find on page", "press", "cmd+f");
}

/**
 * "Click the Notes window" means focus only. Never match a control inside it.
 * Without the word "window", "focus the search field" or "switch to dark
 * mode" may name anything. Given the installed and visible app names, such a
 * request counts only if one of them has that name.
 */
export function requestedWindow(text: string, known?: readonly string[]) {
	const said = spoken(text);
	const window =
		/^(?:click (?:on )?|select |focus |switch to |bring up )(?:the )?([\p{L}\p{N} .()-]+?) window$/u.exec(
			said,
		)?.[1];
	const app =
		window ??
		/^(?:switch to|focus|bring up) (?:the )?([\p{L}\p{N} .()-]+)$/u.exec(
			said,
		)?.[1];
	// "Switch to Notes and write a list" names a window and a task. The
	// model gets all of it.
	if (!app || /(?:^| )(?:and|then|und|dann) |\. /.test(app)) return;
	const wanted = (Object.hasOwn(APP_NAMES, app) ? APP_NAMES[app]! : app)
		.toLowerCase()
		.replace(/^([a-z]) (\d)/, "$1$2");
	if (
		!window &&
		known &&
		!known.some((name) => (name.toLowerCase() + " ").startsWith(wanted + " "))
	)
		return;
	return wanted;
}

/** A short app name is enough if only one visible app has that prefix. */
export function focusTarget<T extends { app: string; bundle: string }>(
	wanted: string,
	visible: T[],
) {
	const exact = visible.filter((w) => w.app.toLowerCase() === wanted);
	const matches = exact.length
		? exact
		: visible.filter((w) => w.app.toLowerCase().startsWith(wanted + " "));
	return new Set(matches.map((w) => w.bundle)).size === 1
		? matches[0]
		: undefined;
}

/** Recognize both clauses even when speech arrives in a single chunk. */
export function browserFocus(text: string) {
	const pair = /^(.+?),? (?:and(?: then)?|then|und(?: dann)?|dann) (.+)$/.exec(
		spoken(text),
	);
	if (!pair) return;
	const app = requestedWindow(pair[1]!);
	const navigation = browserCommand(pair[2]!);
	if (app && navigation) return { app, focus: pair[1]!, navigation };
}

/** The command that this whole sentence says, or nothing. */
export function macCommand(
	text: string,
	{ apps, bundle, frontApp }: MacCommandContext,
): MacCommand | undefined {
	const said = spoken(text);
	if (STOP.test(once(said))) return { type: "stop" };
	const pair = frontApp && browserFocus(text);
	const navigation =
		pair && pair.app === frontApp?.toLowerCase()
			? pair.navigation
			: browserCommand(text);
	if (navigation)
		return bundle && HAS_BACK.has(bundle) && bundle !== "com.apple.finder"
			? navigation
			: undefined;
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

/**
 * The command that the first words of a sentence already say. Scrolling and
 * opening an app start at once, since a longer sentence loses nothing by them.
 * Back and undo wait for the whole sentence: "undo the last two". So does
 * stopping: "stop when the page has loaded".
 */
export function earlyCommands(
	apps: () => readonly string[],
	acrossApps = false,
) {
	let sentence: string | number | undefined;
	let early: string | undefined;
	let first = "";
	const known = (text: string) => {
		const installed = apps();
		// A partial app name must never pick a window by prefix. The main
		// process still checks visibility, scope and focus before activating it.
		const wanted = acrossApps && requestedWindow(text);
		if (
			wanted &&
			installed.some((app) => app.toLowerCase() === wanted) &&
			!installed.some((app) => app.toLowerCase().startsWith(wanted + " "))
		)
			return "focus " + wanted;
		const command = macCommand(text, { apps: installed });
		if (command?.type !== "action" || command.action.action === "press")
			return undefined;
		// "Open Notion" may still become "Open Notion Calendar".
		const longer = command.action.text.toLowerCase() + " ";
		return command.action.action === "open_app" &&
			installed.some((app) => app.toLowerCase().startsWith(longer))
			? undefined
			: command.name;
	};
	return {
		/** True once for a sentence: carry out these words now. */
		starts(utterance: string | number, text: string): boolean {
			if (sentence !== utterance) {
				sentence = utterance;
				early = undefined;
			}
			if (early) return false;
			early = known(text);
			if (early) first = spoken(text);
			return Boolean(early);
		},
		/** What the whole sentence adds to the words carried out already. */
		whole(
			utterance: string | number,
			text: string,
		): "done" | "more" | "nothing_yet" {
			if (sentence !== utterance || !early) return "nothing_yet";
			if (early === known(text)) return "done";
			// A recognizer sometimes appends the last syllables again. Only
			// suppress a duplicate after a command already started.
			const final = spoken(text);
			const tail = final.slice(first.length);
			return final.startsWith(first) &&
				/^\p{L}{3,}$/u.test(tail) &&
				first.endsWith(tail)
				? "done"
				: "more";
		},
	};
}

/** Who heard it: this Mac, or the live voice session. */
export type HeardBy = "mac" | "live";

/** What the controller does with a sentence. */
export type Heard =
	| { do: "run"; command: MacCommand }
	/** The other side did the same a moment ago. */
	| { do: "nothing" }
	/** Not a known command. */
	| { do: "ask_model" };

/** Follows one conversation. */
export function macCommands(now: () => number = () => performance.now()) {
	let scrolled: { at: number; pixels: number } | undefined;
	let ran: Array<{ at: number; name: string; by: HeardBy }> = [];

	return {
		/**
		 * This Mac and the live session hear the same words. What one of them did
		 * is not done again for the other; saying it twice still does it twice.
		 */
		hear(text: string, context: MacCommandContext, by: HeardBy = "mac"): Heard {
			const at = now();
			const command =
				scrolled && at - scrolled.at < FOLLOW_UP_MS && MORE.test(spoken(text))
					? scrollBy(Math.sign(scrolled.pixels) * LITTLE)
					: macCommand(text, context);
			if (!command) {
				scrolled = undefined;
				return { do: "ask_model" };
			}
			const name = command.type === "stop" ? "stop" : command.name;
			ran = ran.filter((last) => at - last.at < HEARD_TWICE_MS);
			const other = ran.findIndex(
				(last) => last.name === name && last.by !== by,
			);
			if (other >= 0) {
				ran.splice(other, 1);
				return { do: "nothing" };
			}
			ran.push({ at, name, by });
			scrolled =
				command.type === "action" && command.action.action === "scroll"
					? { at, pixels: command.action.y2 }
					: undefined;
			return { do: "run", command };
		},
		/** A command did not work, so it is not done and nothing follows it. */
		failed() {
			scrolled = undefined;
			ran.pop();
		},
	};
}
