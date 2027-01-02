/**
 * What the Mac itself reports about the control a step would use, read right
 * before the input. `label` is the name of a button, menu item or link.
 */
export interface StepTarget {
	/** "unknown" when the Mac could not identify the control. */
	fingerprint: string;
	label?: string;
	/** The accessibility role, like AXTextArea. */
	role?: string;
	/** The control sits in the app's own save panel. */
	savePanel?: boolean;
	/** The window shows a saved document. */
	document?: boolean;
	bundle?: string;
	/** The model called this step routine. It can only add a question. */
	routine: boolean;
}

// Names that send, remove, replace, spend, install, share or let someone in.
// A name in another language is not known here: unnamed and unknown controls
// ask, and so does the model's own doubt.
const risky = new RegExp(
	"(?<!\\p{L})(?:" +
		[
			"send",
			"sent",
			"post",
			"publish",
			"submit",
			"reply",
			"forward",
			"tweet",
			"delete",
			"remove",
			"trash",
			"erase",
			"discard",
			"don['’]?t save",
			"revert",
			"overwrite",
			"replace",
			"empty",
			"reset",
			"pay",
			"buy",
			"purchase",
			"order",
			"checkout",
			"check out",
			"subscribe",
			"donate",
			"transfer",
			"install",
			"uninstall",
			"update",
			"upgrade",
			"download",
			"upload",
			"share",
			"invite",
			"sign in",
			"sign up",
			"sign out",
			"log in",
			"log out",
			"login",
			"logout",
			"password",
			"allow",
			"authorize",
			"authorise",
			"grant",
			"accept",
			"agree",
			"confirm",
			"run",
			"execute",
			"unlock",
			"quit",
			"senden",
			"absenden",
			"antworten",
			"weiterleiten",
			"veröffentlichen",
			"löschen",
			"entfernen",
			"papierkorb",
			"verwerfen",
			"nicht sichern",
			"nicht speichern",
			"ersetzen",
			"überschreiben",
			"zurücksetzen",
			"bezahlen",
			"zahlen",
			"kaufen",
			"bestellen",
			"abonnieren",
			"installieren",
			"aktualisieren",
			"laden",
			"hochladen",
			"teilen",
			"freigeben",
			"einladen",
			"anmelden",
			"abmelden",
			"passwort",
			"erlauben",
			"zulassen",
			"akzeptieren",
			"zustimmen",
			"bestätigen",
			"ausführen",
			"beenden",
		].join("|") +
		")(?!\\p{L})",
	"iu",
);

const text = new Set(["AXTextArea", "AXTextField", "AXComboBox"]);
// Clicking these puts a cursor, selects or scrolls. Nothing is committed.
const inert = new Set([
	...text,
	"AXScrollArea",
	"AXScrollBar",
	"AXStaticText",
	"AXSlider",
	"AXTabGroup",
	"AXSplitter",
	"AXRow",
	"AXCell",
	"AXOutline",
	"AXTable",
	"AXList",
	"AXLayoutArea",
	"AXRuler",
]);
// Space works these as a click does. So it may where the Mac gives no kind.
const pressable = new Set([
	"",
	"AXUnknown",
	"AXButton",
	"AXCheckBox",
	"AXRadioButton",
	"AXMenuButton",
	"AXPopUpButton",
	"AXMenuItem",
	"AXMenuBarItem",
	"AXDisclosureTriangle",
	"AXLink",
]);
const modifiers = ["alt", "cmd", "ctrl", "shift"];
/** One spelling per shortcut: modifiers first, in a fixed order. */
function keys(combo: string) {
	const parts = combo
		.toLowerCase()
		.split("+")
		.map((key) =>
			key
				.trim()
				.replace(/^command$/, "cmd")
				.replace(/^option$/, "alt")
				.replace(/^control$/, "ctrl"),
		);
	return [
		...modifiers.filter((key) => parts.includes(key)),
		...parts.filter((key) => !modifiers.includes(key)),
	].join("+");
}
const moves =
	/^(?:(?:alt|cmd|shift)\+)*(?:left|right|up|down|home|end|pageup|pagedown)$/;
const edits = new Set(
	[
		"tab",
		"shift+tab",
		"escape",
		"esc",
		"space",
		"cmd+a",
		"cmd+c",
		"cmd+v",
		"cmd+x",
		"cmd+z",
		"cmd+shift+z",
		"cmd+b",
		"cmd+i",
		"cmd+u",
		"cmd+f",
		"cmd+g",
		"cmd+s",
		"cmd+=",
		"cmd+-",
		"cmd+0",
	].map(keys),
);

export interface StepRisk {
	/** For the log: never a name, a title or anything from the screen. */
	kind: string;
	/** For the person, on the card. */
	reason: string;
}
const risk = (kind: string, reason: string): StepRisk => ({ kind, reason });

/** What clicking a control asks for. Its name was checked before. */
function clickRisk(target: StepTarget): StepRisk | undefined {
	if (target.label)
		return target.routine
			? undefined
			: risk("model-doubt", "The model was not sure this step is routine.");
	return inert.has(target.role ?? "")
		? undefined
		: risk("unnamed-control", "Tedix couldn't tell what this control does.");
}

/**
 * Why this step needs its own question even inside an approved task, or
 * undefined when it belongs to the task. Decided here from what the Mac
 * reports, never from words on the screen. Whatever it cannot tell, asks.
 */
export function stepRisk(
	action: { action: string; text: string },
	target: StepTarget,
): StepRisk | undefined {
	if (action.action === "open_app")
		return risk("open-app", "Opening another app needs approval.");
	if (target.fingerprint.startsWith("dialog:") && !target.savePanel)
		return risk("dialog", "This is a dialog.");
	if (target.fingerprint === "unknown" || !target.fingerprint)
		return risk("unknown-control", "Tedix couldn't verify the control.");
	if (target.label && risky.test(target.label.normalize("NFKC")))
		return risk("risky-name", `“${target.label}” needs approval.`);
	const role = target.role ?? "";
	switch (action.action) {
		case "move":
		case "scroll":
			return;
		case "type":
			// A line break in a single-line field submits it.
			if (/[\r\n]/.test(action.text) && role !== "AXTextArea")
				return risk(
					"return",
					"This text ends with Return, which can send or confirm.",
				);
			// A typed space presses a focused button.
			return action.text.includes(" ") && pressable.has(role)
				? clickRisk(target)
				: undefined;
		case "press": {
			const combo = keys(action.text);
			if (combo === "space" && pressable.has(role)) return clickRisk(target);
			if (moves.test(combo) || edits.has(combo)) return;
			if (combo === "backspace" || combo === "delete")
				return text.has(role)
					? undefined
					: risk("delete-key", "Delete outside a text field.");
			if (combo === "return" || combo === "enter")
				return target.savePanel || (role === "AXTextArea" && target.document)
					? undefined
					: risk("return", "Return can send or confirm here.");
			return risk("shortcut", "This key combination needs approval.");
		}
		case "drag":
			if (target.bundle === "com.apple.finder")
				return risk(
					"finder-drag",
					"Dragging in Finder can move or delete files.",
				);
		// Falls through: a drag starts on a control like a click does.
		default:
			return clickRisk(target);
	}
}

type Sent = { action: string; text?: string };
const saves = new Set(["cmd+s", "cmd+shift+s", "alt+cmd+shift+s"].map(keys));
const pressed = (step: Sent) =>
	step.action === "press" ? keys(step.text ?? "") : undefined;
/** The keys of a shortcut, for the log. They are never typed text. */
export const shortcutName = (step: Sent) => pressed(step) ?? "";

/**
 * Without approval cards nobody catches a step that does the last one again.
 * Saving twice makes a copy, sending twice sends twice. Such a step is held
 * back once, so the planner looks at a new picture and can say the task is
 * done. Moving the cursor, Tab, Escape, scrolling and typing repeat freely.
 */
export function repeatNeedsLook(previous: Sent, next: Sent, same: boolean) {
	const before = pressed(previous),
		now = pressed(next);
	if (before !== undefined && now !== undefined) {
		if (saves.has(before) && saves.has(now)) return true;
		if (!same) return false;
		return (
			!moves.test(now) &&
			!["tab", "shift+tab", "escape", "esc", "space"].includes(now)
		);
	}
	return same && /click$|^hold$/.test(next.action);
}
