/**
 * Short spoken commands that Control Mac does at once, without a model call.
 * Only a whole, known sentence counts. Everything else goes to the model.
 *
 * The rules follow OpenSky's app/commands.js and app/shortcuts.js (MIT,
 * Copyright (c) 2026 Saad Kamal and Opensky contributors) and the early
 * actions of MiniSkydive's agent/runtime.py (Apache-2.0). Page scrolls, zoom,
 * "press" and "again" follow the grammar of OpenSkydive's instant.py (MIT,
 * Copyright (c) 2026 Open Skydive contributors).
 */
import { endsHere } from "./mac-cancel";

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
	| {
			type: "action";
			name: string;
			action: MacCommandAction;
			/**
			 * Scrolling, moving around and looking. The main process may then do
			 * it without a review, if all its own checks agree. Anything that can
			 * change or lose something is offered for review.
			 */
			routine: boolean;
	  };

export type PreferredApps = { browser?: string; editor?: string };

/** What this Mac's app bundles say about themselves, by their names in `apps`. */
export interface DiscoveredApps {
	/** Localized and bundle names of an app, beside the name it is installed as. */
	spoken: Readonly<Record<string, readonly string[]>>;
	/** Apps that declare web addresses. */
	browsers: ReadonlyArray<{ name: string; bundle: string }>;
	/** Apps that declare they edit plain text. */
	editors: readonly string[];
}

/** Installed names, as `open -a` takes them. The list may carry what was found. */
export type InstalledApps = readonly string[] & {
	readonly discovered?: DiscoveredApps;
};

/** The screen planner never works in these, so they are not opened here. */
const NEVER_OPEN = /terminal|iterm|keychain|schlüsselbund|passwords|tedix/i;

export function appChoices(installed: InstalledApps) {
	const choices = (usual: string[], found: readonly string[] = []) =>
		[...new Set([...usual, ...[...found].sort()])].filter(
			(name) => installed.includes(name) && !NEVER_OPEN.test(name),
		);
	return {
		browser: choices(
			["Safari", "Google Chrome"],
			installed.discovered?.browsers.map((app) => app.name),
		),
		editor: choices(["TextEdit", "Pages"], installed.discovered?.editors),
	};
}

const lower = (name: string) => name.normalize("NFC").toLowerCase();

/** The installed apps that go by this name: as installed, or as they say. */
function called(said: string, apps: InstalledApps) {
	const exact = apps.filter((name) => lower(name) === said);
	if (exact.length) return exact;
	const spoken = apps.discovered?.spoken;
	return apps.filter(
		(name) =>
			spoken &&
			Object.hasOwn(spoken, name) &&
			spoken[name]!.some((other) => lower(other) === said),
	);
}

/**
 * The name to look for. A name that an installed or visible app has counts
 * before the hints, which only say what people tend to call some apps.
 */
function appName(
	name: string,
	preferred?: PreferredApps,
	apps: InstalledApps = [],
) {
	if (name === "browser" && preferred?.browser) return preferred.browser;
	if ((name === "text editor" || name === "texteditor") && preferred?.editor)
		return preferred.editor;
	if (called(name, apps).length) return name;
	return Object.hasOwn(APP_NAMES, name) ? APP_NAMES[name]! : name;
}

export interface MacCommandContext {
	preferred?: PreferredApps;
	apps: InstalledApps;
	/** The bundle id of the app the action would go to. */
	bundle?: string;
	/** From the same foreground snapshot as bundle, only for whole-display control. */
	frontApp?: string;
}

const PAGE = 600;
const LITTLE = 200;
/** The most that one scroll action may move. */
const A_LOT = 1500;
const FOLLOW_UP_MS = 15_000;
/** The live voice session answers later than this Mac hears. */
const HEARD_TWICE_MS = 6_000;

const BROWSERS = new Set([
	"com.apple.Safari",
	"com.google.Chrome",
	"com.microsoft.edgemac",
	"com.brave.Browser",
	"company.thebrowser.Browser",
	"org.mozilla.firefox",
]);
/**
 * Command+[ means Back here, Command+T a new tab and Command+N a new window.
 * In an editor the same keys move text, show the fonts or start a document.
 */
const HAS_BACK = new Set([...BROWSERS, "com.apple.finder"]);

/** Hints: what people call some apps, in English and German. */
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

const BACK = /^(?:go back|back|geh zurück|gehe zurück|zurück)$/;
const UNDO =
	/^(?:undo|undo that|undo it|rückgängig|rückgängig machen|mach das rückgängig|mache das rückgängig)$/;
/** After a scroll: a little further the same way. */
const MORE =
	/^(?:a (?:little|bit|little bit|tiny bit) more|more|noch (?:ein bisschen|ein wenig|etwas)|weiter)$/;
/** After a routine command: the same once more. */
const AGAIN =
	/^(?:again|once more|one more time|same again|(?:do )?(?:that|it) again|keep going|keep scrolling|scroll more|noch ?mal|noch einmal|nochmals)$/;
const SCROLL = [
	/^scroll (?<way>up|down)(?:(?<little> a (?:little|bit|little bit))|(?<lot> a lot)|(?: by)?(?: (?<half>half)(?: of)? a| (?<two>two|2)| a| one| 1)(?: full| whole)? (?:page|screen)s?)?(?: (?:more|again))?$/,
	/^page (?<way>up|down)$/,
	/^scroll(?:e|en)?(?<little> (?:ein bisschen|ein wenig|etwas))?(?: (?:weiter|nochmal))? (?:nach )?(?<way>unten|oben|runter|hoch|rauf)$/,
	/^(?<little>(?:ein bisschen|ein wenig|etwas) )?(?:weiter )?(?:nach )?(?<way>unten|oben|runter|hoch) scrollen$/,
	/^(?:scroll(?:e|en)? )?(?:(?<half>eine halbe)|(?<two>zwei|2)|eine|1) seiten? (?:weiter )?(?:nach )?(?<way>unten|oben|runter|hoch|rauf)(?: scrollen)?$/,
];

/** Where a key command means what its words say. */
type Where = "browser" | "tabs" | "back" | "front";
/**
 * Whole sentences that are one key press. Keys mean something else in
 * another kind of app (Command+T shows the fonts in a text editor), so each
 * names where it counts. The last entry says whether it is routine there.
 */
const KEYS: ReadonlyArray<
	readonly [RegExp, name: string, keys: string, Where, routine: boolean]
> = [
	[
		/^(?:(?:open|create|make) (?:a )?new tab|new tab|(?:öffne (?:einen )?)?neuen tab|neuer tab)$/,
		"open a new tab",
		"cmd+t",
		"tabs",
		true,
	],
	[
		/^(?:(?:(?:go|switch|move) to (?:the )?)?next tab|nächster tab|(?:wechsle |wechsel )?zum nächsten tab)$/,
		"next tab",
		"ctrl+tab",
		"front",
		true,
	],
	[
		/^(?:(?:(?:go|switch|move) (?:back )?to (?:the )?)?(?:previous|prev) tab|vorheriger tab|(?:wechsle |wechsel )?zum vorherigen tab)$/,
		"previous tab",
		"ctrl+shift+tab",
		"front",
		true,
	],
	[
		/^(?:reopen|restore) (?:the |that |my )?(?:last |closed |last closed )?tab$|^(?:den |das )?(?:letzten |geschlossenen )?tab wieder ?(?:öffnen|herstellen)$/,
		"reopen the closed tab",
		"cmd+shift+t",
		"browser",
		true,
	],
	[
		/^(?:(?:open|create|make) (?:a )?new window|new window|(?:öffne (?:ein )?)?neues fenster)$/,
		"open a new window",
		"cmd+n",
		"tabs",
		true,
	],
	[
		/^(?:(?:(?:focus|select|go to) (?:the )?)?address bar|adressleiste|adressleiste auswählen)$/,
		"focus the address bar",
		"cmd+l",
		"browser",
		true,
	],
	[
		/^(?:(?:find|search) (?:on|in) (?:this |the )?page|search (?:this|the) page|auf (?:dieser |der )?seite suchen)$/,
		"find on page",
		"cmd+f",
		"browser",
		true,
	],
	[
		/^(?:zoom in|make (?:it|this|the page) (?:bigger|larger)|(?:hinein|rein|heran|ran)zoomen)$/,
		"zoom in",
		"cmd+=",
		"browser",
		true,
	],
	[
		/^(?:zoom out|make (?:it|this|the page) smaller|(?:heraus|raus|weg)zoomen)$/,
		"zoom out",
		"cmd+-",
		"browser",
		true,
	],
	[
		/^(?:reset (?:the )?zoom|actual size|zoom (?:zurücksetzen|to 100 percent|to 100%)|originalgröße)$/,
		"reset the zoom",
		"cmd+0",
		"browser",
		true,
	],
	// A reload can send a form again or lose what was typed into it.
	[
		/^(?:reload|refresh)(?: (?:the|this) (?:page|tab|site))?$|^(?:(?:die )?seite )?(?:neu laden|aktualisieren)$/,
		"reload the page",
		"cmd+r",
		"browser",
		false,
	],
	[
		/^(?:go forward|forward|geh vorwärts|gehe vorwärts|vorwärts)$/,
		"go forward",
		"cmd+]",
		"back",
		false,
	],
	[
		/^(?:(?:scroll|go|jump) (?:(?:all the way|back|up|right) )*to the (?:very )?top(?: of (?:the|this) (?:page|document|list))?|(?:scroll )?all the way up|back to (?:the )?top|(?:scroll(?:e|en)? )?(?:nach )?ganz (?:nach )?oben(?: scrollen)?|(?:zum|an den) seitenanfang)$/,
		"scroll to the top",
		"home",
		"front",
		true,
	],
	[
		/^(?:(?:scroll|go|jump) (?:(?:all the way|down|right) )*to the (?:very )?bottom(?: of (?:the|this) (?:page|document|list))?|(?:scroll )?all the way down|(?:scroll(?:e|en)? )?(?:nach )?ganz (?:nach )?unten(?: scrollen)?|(?:zum|ans) seitenende)$/,
		"scroll to the bottom",
		"end",
		"front",
		true,
	],
	[
		/^(?:select all|select everything|alles (?:auswählen|markieren))$/,
		"select all",
		"cmd+a",
		"front",
		true,
	],
	[
		/^(?:redo|redo that|redo it|wiederherstellen)$/,
		"redo",
		"cmd+shift+z",
		"front",
		false,
	],
	[
		/^(?:copy|copy that|copy this|copy it|copy the selection|kopieren|kopiere das)$/,
		"copy",
		"cmd+c",
		"front",
		false,
	],
	[
		/^(?:paste|paste that|paste it|paste here|einfügen|füge das ein)$/,
		"paste",
		"cmd+v",
		"front",
		false,
	],
];

/** What people call a key, and what the action calls it. */
const KEY_NAMES: Record<string, string> = {
	command: "cmd",
	cmd: "cmd",
	befehl: "cmd",
	control: "ctrl",
	ctrl: "ctrl",
	strg: "ctrl",
	option: "option",
	alt: "option",
	shift: "shift",
	umschalt: "shift",
	enter: "enter",
	return: "return",
	eingabe: "enter",
	escape: "escape",
	esc: "escape",
	tab: "tab",
	tabulator: "tab",
	space: "space",
	spacebar: "space",
	"space bar": "space",
	leertaste: "space",
	delete: "delete",
	backspace: "backspace",
	home: "home",
	end: "end",
	"page up": "pageup",
	"page down": "pagedown",
	up: "up",
	down: "down",
	left: "left",
	right: "right",
	plus: "=",
	minus: "-",
};
const MODIFIERS = new Set(["cmd", "ctrl", "option", "shift"]);
/** Said alone, these are no label of a button: "press delete", "press home". */
const BARE_KEYS =
	/^(?:enter|return|escape|tab|space|up|down|left|right|pageup|pagedown|f\d\d?)$/;
/** These only move around. */
const MOVING_KEYS = /^(?:tab|up|down|left|right|pageup|pagedown|home|end)$/;
const OPEN = [
	/^(?:open|open up|launch|start) (?:the )?(?<app>.+?)(?: app)?$/,
	/^(?:öffne|oeffne|starte) (?:den |die |das )?(?<app>.+?)$/,
	/^(?:den |die |das )?(?<app>.+?) (?:öffnen|starten)$/,
];

/**
 * Whether the words work a thing or an app on the screen: open, quit, switch to,
 * press, click, select or type it.
 */
export function worksScreen(text: string) {
	const said = spoken(text).replace(/\?+$/, "");
	return (
		OPEN.some((pattern) => pattern.test(said)) ||
		!!requestedWindow(said) ||
		!!keyCommand(said) ||
		/^(?:(?:double|right)[- ]?)?(?:get|quit|click|tap|select|choose|type|write|klick\p{L}*|tipp\p{L}*|wähl\p{L}*|schreib\p{L}*)(?![\p{L}\p{N}])/u.test(
			said,
		)
	);
}

/** What a recognizer may put after a name that is called. */
const PAUSE = String.raw`(?:(?: ?[,.:;!?…]| ?[—–]| -)+ |[—–])`;
/**
 * "Tedix," or "Hey Tedix,". A sound-alike only counts after a greeting. "Tedi"
 * is also an agent that takes jobs, so without a greeting it needs the pause:
 * "Tedi soll …" gives it a job.
 */
const ADDRESS = String.raw`(?:(?:tedix|(?:hey|ok|okay),? (?:tedix|tedi|teddics|tedx))(?:${PAUSE}| )|tedi${PAUSE})`;
const OPENERS = new RegExp(
	`^(?:${ADDRESS}|(?:please|bitte|hey|ok|okay|no|nope|nein|nee|actually|sorry|instead|stattdessen)[,.!]? )+`,
	"i",
);
const CLOSERS =
	/(?:(?:[,.!]?| ?[—–]| -) (?:please|bitte)|[,.!] (?:thanks|thank you|danke(?: schön| dir)?)|(?:[,.:;!?…—–]| -)+ ?(?:tedix|tedi))+$/i;

/** Without what people say before a request that does not change it. */
export const withoutOpeners = (said: string) => said.replace(OPENERS, "");

/** The same, also without what they add after it: "…, please." */
export const withoutAddress = (said: string) =>
	withoutOpeners(said).replace(CLOSERS, "");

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
			.replace(new RegExp(`^${ADDRESS}`), "")
			.replace(/^(?:please|bitte)[,.!]? /, "")
			.replace(/[,.!]? (?:please|bitte)$/, "")
			.replace(/ bitte /, " ")
			.trim()
	);
}

/** Somebody in a hurry says it more than once: "Stop, stop, stop!" */
export const once = (text: string) =>
	text.replace(/^(\p{L}+)(?:[\s\p{P}]+\1)+$/u, "$1");

function act(
	name: string,
	action: MacCommandAction["action"],
	text: string,
	routine = false,
	scroll = 0,
) {
	return {
		type: "action" as const,
		name,
		action: { action, x: 500, y: 500, x2: 0, y2: scroll, text },
		routine,
	};
}

/**
 * A page or less has the plain name, so that the first words of "scroll down
 * a little" already say it. More than a page is another command.
 */
const scrollBy = (pixels: number, size = "") =>
	act(
		(pixels < 0 ? "scroll up" : "scroll down") + size,
		"scroll",
		"",
		true,
		pixels,
	);

/**
 * "Press Command F", "hit the escape key". A word that is also on buttons
 * needs the word "key" or a modifier: "press delete" may mean a button.
 */
function pressCommand(said: string) {
	const found =
		/^(?:press|hit|drücke|drück) (?:the |die )?(?<keys>.+?)(?<key> keys?|[ -]taste)?$/u.exec(
			said,
		)?.groups;
	if (!found?.keys) return;
	const words = found.keys
		.replace(
			/\barrow (up|down|left|right)\b|\b(up|down|left|right) arrow\b/g,
			"$1$2",
		)
		.replace(/\bpage (up|down)\b/g, "page_$1")
		.replace(/\bspace bar\b/g, "spacebar")
		.split(/[ +]+|(?<=\p{L})-(?=\p{L})/u)
		.map((word) => word.replace("_", " "));
	const keys = words.map((word) =>
		Object.hasOwn(KEY_NAMES, word)
			? KEY_NAMES[word]!
			: /^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/.test(word)
				? word
				: "",
	);
	const key = keys.at(-1);
	const held = keys.slice(0, -1);
	if (
		!key ||
		MODIFIERS.has(key) ||
		held.length > 4 ||
		new Set(held).size !== held.length ||
		!held.every((word) => MODIFIERS.has(word)) ||
		!(held.length || found.key || BARE_KEYS.test(key))
	)
		return;
	const text = [...held, key].join("+");
	return act("press " + text, "press", text, MOVING_KEYS.test(text));
}

/** One installed app by this name, or none: two of them are not guessed. */
function openApp(said: string, apps: InstalledApps, preferred?: PreferredApps) {
	const wanted = lower(appName(said, preferred, apps));
	const [app, second] = called(wanted, apps);
	return app &&
		!second &&
		![app, ...(apps.discovered?.spoken[app] ?? [])].some((name) =>
			NEVER_OPEN.test(name),
		)
		? act(`open ${app}`, "open_app", app)
		: undefined;
}

/** Partial speech can end mid-word ("Open Ch"). Only delay speculative
 * planning. Never use a prefix to authorize or execute an action. */
export function pendingMacCommand(text: string) {
	const said = spoken(text);
	if (!said || keyCommand(text) || requestedWindow(text)) return true;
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

/**
 * The key press that this whole sentence asks for, whatever app is in front.
 * macCommand decides whether it counts there.
 */
export function keyCommand(text: string) {
	const said = spoken(text);
	const known = KEYS.find(([words]) => words.test(said));
	if (!known) return pressCommand(said);
	const [, name, keys, , routine] = known;
	return act(name, "press", keys, routine);
}

/**
 * "Click the Notes window" means focus only. Never match a control inside it.
 * Without the word "window", "focus the search field" or "switch to dark
 * mode" may name anything. Given the installed and visible app names, such a
 * request counts only if one of them has that name.
 */
export function requestedWindow(
	text: string,
	known?: InstalledApps,
	preferred?: PreferredApps,
) {
	const said = spoken(text);
	// "Switch to the next tab" and "neues Fenster" name no app.
	if (KEYS.some(([words]) => words.test(said))) return;
	const window = (
		/^(?:click (?:on )?|select |focus |activate |show (?:me )?|(?:switch|go|jump|move)(?: back| over)? to |bring (?:up|back) )(?:the )?([\p{L}\p{N} .()-]+?) window$/u.exec(
			said,
		) ??
		/^(?:(?:wechsle|wechsel|gehe?|zurück) (?:zum|zur|zu|ins|in das) |zeige? (?:mir )?(?:das )?)([\p{L}\p{N} .()-]+?)[ -]fenster(?: zeigen| öffnen)?$/u.exec(
			said,
		)
	)?.[1];
	const app =
		window ??
		(
			/^(?:switch(?: back| over)? to|focus|activate|bring (?:up|back)) (?:the )?([\p{L}\p{N} .()-]+)$/u.exec(
				said,
			) ??
			/^(?:wechsle|wechsel) (?:zurück )?(?:zum|zur|zu) ([\p{L}\p{N} .()-]+)$/u.exec(
				said,
			) ??
			/^(?:zum|zur|zu) ([\p{L}\p{N} .()-]+) wechseln$/u.exec(said)
		)?.[1];
	// "Switch to Notes and write a list" names a window and a task. The
	// model gets all of it.
	if (!app || /(?:^| )(?:and|then|und|dann) |\. /.test(app)) return;
	const wanted = appName(app, preferred, known)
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

/**
 * Recognize both clauses even when speech arrives in a single chunk. The
 * second one only looks or moves around in a browser: a tab, the address
 * bar, the zoom.
 */
export function browserFocus(text: string, preferred?: PreferredApps) {
	const pair = /^(.+?),? (?:and(?: then)?|then|und(?: dann)?|dann) (.+)$/.exec(
		spoken(text),
	);
	if (!pair) return;
	const app = requestedWindow(pair[1]!, undefined, preferred);
	const navigation = KEYS.some(
		([words, , keys, where, routine]) =>
			routine &&
			(where !== "front" || keys.endsWith("tab")) &&
			words.test(pair[2]!),
	);
	if (app && navigation) return { app, focus: pair[1]!, navigation: pair[2]! };
}

/** The command that this whole sentence says, or nothing. */
export function macCommand(
	text: string,
	{ apps, bundle, frontApp, preferred }: MacCommandContext,
): MacCommand | undefined {
	const said = spoken(text);
	if (endsHere(once(said)) === "stop") return { type: "stop" };
	const pair = frontApp && browserFocus(text, preferred);
	// The app named first is in front, so only the second clause is left.
	const left =
		pair && pair.app === frontApp?.toLowerCase() ? pair.navigation : said;
	const known = KEYS.find(([words]) => words.test(left));
	// An app that only says it is a browser gets the keys after a review.
	const declared = !!apps.discovered?.browsers.some(
		(app) => app.bundle === bundle,
	);
	if (known) {
		const [, name, keys, where, routine] = known;
		if (
			!bundle ||
			(where === "browser" && !BROWSERS.has(bundle) && !declared) ||
			(where !== "front" && !HAS_BACK.has(bundle) && !declared)
		)
			return undefined;
		// Any app may have tabs. Only where Control+Tab is known to switch
		// them does it go without a review.
		return act(
			name,
			"press",
			keys,
			routine &&
				(HAS_BACK.has(bundle) || (where === "front" && !keys.endsWith("tab"))),
		);
	}
	if (BACK.test(said))
		return bundle && (HAS_BACK.has(bundle) || declared)
			? act("go back", "press", "cmd+[")
			: undefined;
	if (UNDO.test(said)) return act("undo", "press", "cmd+z");
	const press = pressCommand(said);
	if (press) return bundle ? press : undefined;
	for (const pattern of SCROLL) {
		const found = pattern.exec(said)?.groups;
		if (found) {
			const way = /^(?:up|oben|hoch|rauf)$/.test(found.way ?? "") ? -1 : 1;
			return found.lot
				? scrollBy(way * A_LOT, " a lot")
				: found.two
					? scrollBy(way * 2 * PAGE, " two pages")
					: scrollBy(
							way * (found.little ? LITTLE : found.half ? PAGE / 2 : PAGE),
						);
		}
	}
	for (const pattern of OPEN) {
		const app = pattern.exec(said)?.groups?.app;
		const command = app && openApp(app, apps, preferred);
		if (command) return command;
	}
	return undefined;
}

/** The complete local commands that can go through the partial-speech checks. */
export function earlyMacCommand(text: string, context: MacCommandContext) {
	const command = macCommand(text, context);
	if (command?.type !== "action" || command.action.action === "press") return;
	// "Open Notion" may still become "Open Notion Calendar".
	if (command.action.action === "open_app") {
		const app = command.action.text;
		const names = context.apps.discovered?.spoken;
		const begun = [app, ...(names?.[app] ?? [])].map(
			(name) => lower(name) + " ",
		);
		const longer = context.apps
			.flatMap((other) => [other, ...(names?.[other] ?? [])])
			.some((other) => begun.some((prefix) => lower(other).startsWith(prefix)));
		if (longer) return;
	}
	return command;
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
	/** The last routine command, to say "again" or "a little more" to. */
	let last:
		| {
				at: number;
				pixels: number;
				again: (context: MacCommandContext) => MacCommand | undefined;
		  }
		| undefined;
	let ran: Array<{
		at: number;
		name: string;
		by: HeardBy;
		said: string;
		pixels: number;
	}> = [];

	return {
		/**
		 * This Mac and the live session hear the same words. What one of them did
		 * is not done again for the other; saying it twice still does it twice.
		 */
		hear(text: string, context: MacCommandContext, by: HeardBy = "mac"): Heard {
			const at = now();
			const said = spoken(text);
			const recent = last && at - last.at < FOLLOW_UP_MS ? last : undefined;
			const little =
				recent?.pixels && MORE.test(said)
					? Math.sign(recent.pixels) * LITTLE
					: 0;
			// The same words in the app that is in front now: a key that meant
			// "next tab" a moment ago may mean something else there.
			const again = little
				? () => scrollBy(little)
				: recent && AGAIN.test(said)
					? recent.again
					: (to: MacCommandContext) => macCommand(text, to);
			let command = again(context);
			if (!command) {
				last = undefined;
				return { do: "ask_model" };
			}
			const name = command.type === "stop" ? "stop" : command.name;
			ran = ran.filter((heard) => at - heard.at < HEARD_TWICE_MS);
			const other = ran.findIndex(
				(heard) => heard.name === name && heard.by !== by,
			);
			if (other >= 0) {
				ran.splice(other, 1);
				return { do: "nothing" };
			}
			const pixels =
				command.type === "action" && command.action.action === "scroll"
					? command.action.y2
					: 0;
			// "Scroll down" was done at these words already, and the sentence
			// went on: "scroll down two pages". Only the rest is still to do.
			const begun = ran.find(
				(heard) =>
					heard.by === by &&
					said.startsWith(heard.said + " ") &&
					Math.sign(heard.pixels) === Math.sign(pixels) &&
					Math.abs(heard.pixels) < Math.abs(pixels),
			);
			if (begun && command.type === "action")
				command = {
					...command,
					action: { ...command.action, y2: pixels - begun.pixels },
				};
			ran.push({ at, name, by, said, pixels });
			last =
				command.type === "action" &&
				command.routine &&
				command.action.action !== "open_app"
					? { at, pixels, again }
					: undefined;
			return { do: "run", command };
		},
		/** A command did not work, so it is not done and nothing follows it. */
		failed() {
			last = undefined;
			ran.pop();
		},
	};
}
