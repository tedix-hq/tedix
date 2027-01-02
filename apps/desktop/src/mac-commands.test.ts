import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionWindow } from "./mac-audio";
import {
	appChoices,
	browserFocus,
	earlyMacCommand,
	pendingMacCommand,
	macCommand,
	macCommands,
	requestedWindow,
	focusTarget,
} from "./mac-commands";
import { requestedDestination } from "./mac-control";
import { installedMacApps } from "./mac-installed-apps";
import {
	macHeard,
	macTurn,
	spokenWords,
	startsStop,
	stopsWatching,
} from "./mac-turns";

const safari = {
	apps: ["Safari", "Notes", "Calculator", "Google Chrome", "Terminal"],
	bundle: "com.apple.Safari",
};
const name = (text: string, context = safari) => {
	const command = macCommand(text, context);
	return command?.type === "action" ? command.name : command?.type;
};

test("only generic app requests use installed preferences", () => {
	const apps = [...safari.apps, "Pages", "TextEdit"];
	const preferred = { browser: "Google Chrome", editor: "Pages" };
	const context = { ...safari, apps, preferred };
	expect(appChoices(["Terminal", "Pages"])).toEqual({
		browser: [],
		editor: ["Pages"],
	});
	expect(name("open the browser")).toBe("open Safari");
	expect(name("open the browser", context)).toBe("open Google Chrome");
	expect(name("open Safari", context)).toBe("open Safari");
	expect(name("Texteditor öffnen", context)).toBe("open Pages");
	expect(name("open TextEdit", context)).toBe("open TextEdit");
	expect(name("open the text editor and type yes", context)).toBeUndefined();
	expect(requestedWindow("switch to the browser", apps, preferred)).toBe(
		"google chrome",
	);
	expect(
		browserFocus("focus the browser and open a new tab", preferred)?.app,
	).toBe("google chrome");
});

test("only uninterrupted quiet shortens the pause before an automatic action", async () => {
	async function elapsed(levels: number[], pending = false) {
		let time = 0;
		const guard = correctionWindow(
			() => time,
			async (ms) => {
				const end = time + ms;
				while (levels.length && time + 64 <= end) {
					time += 64;
					guard.observe(levels.shift()!);
				}
				time = end;
			},
		);
		while (time < 576) {
			time += 64;
			guard.observe(0);
		}
		const start = time;
		await guard.beforeAction(
			() => true,
			() => pending,
		);
		return time - start;
	}
	expect(await elapsed([0, 0, 0])).toBe(192);
	expect(await elapsed([0, 0.05, 0])).toBe(450);
	expect(await elapsed([0, 0])).toBe(450);
	expect(await elapsed([])).toBe(450);
	expect(await elapsed([0, 0, 0], true)).toBe(450);
});

describe("short spoken Mac commands", () => {
	test("an unfinished voice command waits without authorizing the fragment", () => {
		for (const words of [
			"Please",
			"Hey TedED",
			"Open Ch",
			"Open calculatorculator",
			"Open a new",
			"Switch to",
			"Click on the R2",
		]) {
			expect(pendingMacCommand(words)).toBe(true);
			expect(name(words)).toBeUndefined();
			expect(requestedWindow(words)).toBeUndefined();
		}
		expect(pendingMacCommand("Click the blue button")).toBe(false);
	});
	test("a completed focus clause leaves only a whole browser command", () => {
		const chrome = {
			...safari,
			bundle: "com.google.Chrome",
			frontApp: "Google Chrome",
		};
		const task = "Switch to Google Chrome and open a new tab.";
		expect(browserFocus(task)?.focus).toBe("switch to google chrome");
		expect(
			browserFocus("Focus Safari and open a new tab and send it"),
		).toBeUndefined();
		expect(name(task, chrome)).toBe("open a new tab");
		const active = { ...safari, frontApp: "Safari" };
		expect(name("Focus Safari, then find on this page.", active)).toBe(
			"find on page",
		);
		expect(name(task, active)).toBeUndefined();
		expect(name(task, safari)).toBeUndefined();
		expect(
			name("Switch to Chrome and open a new tab and send it", chrome),
		).toBeUndefined();
	});
	test("new tabs are browser commands and window focus never targets a control", () => {
		expect(
			name("Open a new tab.", { ...safari, bundle: "com.google.Chrome" }),
		).toBe("open a new tab");
		expect(
			name("new tab", { ...safari, bundle: "example.writer" }),
		).toBeUndefined();
		expect(name("open a new tab and send it")).toBeUndefined();
		expect(name("Hey, Teddics. Open a new tab.")).toBe("open a new tab");
		expect(name("TEDX. Open a new tab.")).toBeUndefined();
		expect(name("Open a new tab. Please.")).toBe("open a new tab");
		expect(name("Please. Open a new tab.")).toBe("open a new tab");
		expect(name("Open a new tab. Please send it.")).toBeUndefined();
		expect(requestedWindow("Click on the R2 window. Please.")).toBe("r2");
		const editor = { app: "R2 Editor (Beta)", bundle: "example.editor" };
		expect(requestedWindow("Click on the R2 window.")).toBe("r2");
		expect(focusTarget("r2", [editor])).toBe(editor);
		expect(
			focusTarget("r2", [
				editor,
				{ app: "R2 Viewer", bundle: "example.viewer" },
			]),
		).toBeUndefined();
		expect(requestedWindow("click on the R2 window and run")).toBeUndefined();
		// A window and a task in one sentence are the model's.
		for (const words of [
			"Switch to Notes and write a shopping list",
			"Bring up Safari and search for trains",
			"Focus Notes then paste",
			"Switch to the R2 window and run",
			"Switch to Notes. Write hello.",
		]) {
			expect(requestedWindow(words)).toBeUndefined();
			expect(pendingMacCommand(words)).toBe(false);
		}
		expect(requestedWindow("Bring up Safari.")).toBe("safari");
		for (const words of [
			"Switch back to Safari",
			"Go to the Safari window",
			"Show me the Safari window",
			"Wechsle zu Safari",
			"Zu Safari wechseln",
			"Wechsle zum Safari-Fenster",
		])
			expect(requestedWindow(words, safari.apps)).toBe("safari");
		// Without the word "window", these may be a place on a page.
		for (const words of [
			"Go to Notes",
			"Show Notes",
			"Switch to the next tab",
			"Neues Fenster",
			"Wechsle zum nächsten Tab",
		])
			expect(requestedWindow(words, safari.apps)).toBeUndefined();
	});
	test("a general command is a window request only for an installed or visible app", () => {
		const known = [...safari.apps, "R2 Editor (Beta)"];
		for (const words of [
			"Focus the search field",
			"Switch to dark mode",
			"Bring up the menu",
			"Switch to Note",
		])
			expect(requestedWindow(words, known)).toBeUndefined();
		expect(requestedWindow("Switch to Notes", known)).toBe("notes");
		expect(requestedWindow("Focus Chrome", known)).toBe("google chrome");
		expect(requestedWindow("Bring up R2", known)).toBe("r2");
		expect(requestedWindow("Bring up the Notes window", known)).toBe("notes");
		// A window named in so many words is refused when it is missing.
		expect(requestedWindow("Bring up the Photoshop window", known)).toBe(
			"photoshop",
		);
		expect(requestedWindow("Focus the search field window", [])).toBe(
			"search field",
		);
	});
	test("browser navigation uses only the current browser and a complete request", () => {
		for (const [words, keys] of [
			["Focus the address bar", "cmd+l"],
			["Adressleiste auswählen", "cmd+l"],
			["Find on this page", "cmd+f"],
			["Auf dieser Seite suchen", "cmd+f"],
			["Zoom in", "cmd+="],
			["Rauszoomen", "cmd+-"],
			["Reopen the closed tab", "cmd+shift+t"],
		] as const) {
			expect(macCommand(words, safari)).toMatchObject({
				action: { action: "press", text: keys },
				routine: true,
			});
			// Command+L makes an alias in the Finder, Command+minus deletes
			// cells in a spreadsheet.
			for (const bundle of ["com.apple.finder", "com.microsoft.Excel", ""])
				expect(name(words, { ...safari, bundle })).toBeUndefined();
		}
		expect(name("Next tab and send")).toBeUndefined();
		expect(name("Focus the address bar and submit")).toBeUndefined();
		expect(name("Zoom in on the map")).toBeUndefined();
	});
	test("a key goes without a review only where it is known to move around", () => {
		const routine = (text: string, bundle: string) => {
			const command = macCommand(text, { ...safari, bundle });
			return command?.type === "action" ? command.routine : undefined;
		};
		// The Finder has tabs and windows like a browser. An editor has other
		// uses for the same keys, so the model looks at the screen.
		for (const words of ["New tab", "Open a new window", "Neues Fenster"]) {
			expect(routine(words, "com.apple.finder")).toBe(true);
			expect(routine(words, "com.apple.TextEdit")).toBeUndefined();
		}
		// Any app may have tabs. Where that is not known, a person agrees first.
		for (const words of ["Switch to the next tab", "Previous tab, please."]) {
			expect(routine(words, "com.apple.finder")).toBe(true);
			expect(routine(words, "com.apple.TextEdit")).toBe(false);
			expect(routine(words, "")).toBeUndefined();
		}
		for (const words of ["Scroll to the top", "Ganz nach unten", "Select all"])
			expect(routine(words, "com.apple.TextEdit")).toBe(true);
		// These can lose or change something.
		for (const words of ["Reload the page", "Go forward", "Go back"])
			expect(routine(words, "com.apple.Safari")).toBe(false);
		for (const words of ["Paste", "Copy that", "Redo", "Undo"])
			expect(routine(words, "com.apple.TextEdit")).toBe(false);
		// Closing and saving stay with the model, and so does the last tab,
		// which may be the previous one or the one at the end.
		for (const words of [
			"Close this tab",
			"Close the window",
			"Save",
			"Last tab",
		])
			expect(name(words)).toBeUndefined();
	});
	test("a spoken key is pressed as said, and a word on a button is not a key", () => {
		const pressed = (text: string) => {
			const command = macCommand(text, safari);
			return command?.type === "action"
				? [command.action.text, command.routine]
				: undefined;
		};
		expect(pressed("Press Command Shift T.")).toEqual(["cmd+shift+t", false]);
		expect(pressed("Press Cmd-F")).toEqual(["cmd+f", false]);
		expect(pressed("Hit escape")).toEqual(["escape", false]);
		expect(pressed("Press enter")).toEqual(["enter", false]);
		expect(pressed("Press the down arrow")).toEqual(["down", true]);
		expect(pressed("Press page down")).toEqual(["pagedown", true]);
		expect(pressed("Press the delete key")).toEqual(["delete", false]);
		expect(pressed("Drücke die Eingabe-Taste")).toEqual(["enter", false]);
		for (const words of [
			"Press delete",
			"Press home",
			"Press X",
			"Press play",
			"Press the blue button",
			"Press command",
			"Press shift shift A",
			"Press enter and submit",
		])
			expect(pressed(words)).toBeUndefined();
		expect(name("Press enter", { ...safari, bundle: "" })).toBeUndefined();
	});
	test("whole English and German sentences are known", () => {
		const said: Array<[string, string]> = [
			["Scroll down.", "scroll down"],
			["Scroll up a little", "scroll up"],
			["Scrolle bitte nach unten", "scroll down"],
			["Nach oben scrollen!", "scroll up"],
			["Scroll runter", "scroll down"],
			["Page down", "scroll down"],
			["Scroll up half a page", "scroll up"],
			["Eine Seite nach unten", "scroll down"],
			["Scroll down two pages", "scroll down two pages"],
			["Scroll up a lot", "scroll up a lot"],
			["Go to the top", "scroll to the top"],
			["Scroll down to the bottom of the page", "scroll to the bottom"],
			["Open Safari, please.", "open Safari"],
			["open the notes app", "open Notes"],
			["Öffne den Taschenrechner", "open Calculator"],
			["Chrome starten", "open Google Chrome"],
			["Go back", "go back"],
			["Zurück.", "go back"],
			["Undo that", "undo"],
			["Mach das rückgängig", "undo"],
			["Stop, stop, stop!", "stop"],
			["Please stop sharing.", "stop"],
			["End the session", "stop"],
			["Stopp", "stop"],
		];
		expect(said.map(([text]) => name(text))).toEqual(
			said.map(([, expected]) => expected),
		);
	});

	test("anything else is left to the model", () => {
		for (const text of [
			"Don't scroll down",
			"Scroll down to the comments",
			"Scroll down to the end",
			"Scroll down three pages",
			"Go to the top result",
			"Should I open Safari?",
			"Open Safari and search for trains",
			"Open Photoshop",
			"Open Terminal",
			"Undo the last two changes",
			"Stop the music",
			"Öffne die Datei Rechnung",
			"I want to go back",
		])
			expect(name(text)).toBeUndefined();
		// The same keys move text in an editor.
		expect(
			name("Go back", { ...safari, bundle: "com.microsoft.VSCode" }),
		).toBeUndefined();
	});

	test("early local commands cannot press keys or pick an ambiguous app", () => {
		for (const text of ["scroll", "undo", "stop", "go back", "Open a new tab"])
			expect(earlyMacCommand(text, safari)).toBeUndefined();
		expect(earlyMacCommand("Scroll down", safari)?.action.action).toBe(
			"scroll",
		);
		const apps = ["Notion", "Notion Calendar", "Notes"];
		expect(earlyMacCommand("Open Notion", { apps })).toBeUndefined();
		expect(earlyMacCommand("Open Notion Calendar", { apps })?.action.text).toBe(
			"Notion Calendar",
		);
	});

	test("what this Mac or the live session did is not done again by the other", () => {
		let time = 0;
		const talk = macCommands(() => time);
		const hear = (text: string, by?: "live") => talk.hear(text, safari, by).do;
		expect(hear("scroll down")).toBe("run");
		expect(hear("Scroll down.", "live")).toBe("nothing");
		expect(hear("Scroll down.", "live")).toBe("run");
		expect(hear("Scroll down.")).toBe("nothing");
		// Said twice, done twice.
		expect([hear("scroll down"), hear("scroll down")]).toEqual(["run", "run"]);
		expect([
			hear("scroll down", "live"),
			hear("scroll down", "live"),
			hear("scroll down", "live"),
		]).toEqual(["nothing", "nothing", "run"]);
		expect(hear("Scroll down to the end", "live")).toBe("ask_model");
		time = 7_000;
		expect(hear("Scroll down.")).toBe("run");
		expect(hear("open notes")).toBe("run");
		talk.failed();
		expect(hear("Open Notes", "live")).toBe("run");
	});

	test("new words replace the running task unless they come afterwards", () => {
		expect(macTurn("Nein.")).toBe("stop");
		expect(macTurn("Then open the mail")).toBe("after");
		expect(macTurn("Next tab, please.")).toBe("replace");
		expect(macTurn("Next, open the mail.")).toBe("after");
		expect(macTurn("Und dann speichern")).toBe("after");
		expect(macTurn("Select the pear too")).toBe("after");
		expect(macTurn("Öffne auch die Einstellungen")).toBe("after");
		expect(macTurn("Could you open Settings as well, please?")).toBe("after");
		expect(macTurn("Zusätzlich, öffne die Einstellungen.")).toBe("after");
		expect(macTurn('Click "Send too"')).toBe("replace");
		expect(macTurn('Open "Help in addition"')).toBe("replace");
		expect(macTurn("Type me too")).toBe("replace");
		expect(macTurn("Tippe ich komme noch dazu")).toBe("replace");
		expect(macTurn("Is the door open too?")).toBe("replace");
		expect(macTurn("No, the blue one")).toBe("replace");
		expect(macTurn("Also click the orange instead")).toBe("replace");
		expect(macTurn("Wähle auch die Orange stattdessen")).toBe("replace");
		expect(macTurn("Klick noch einmal auf die Birne")).toBe("replace");
		expect(macTurn("Klick noch nicht auf die Birne")).toBe("replace");
		expect(macTurn("Andrea anrufen")).toBe("replace");
	});

	test("an exclusion wins over addition outside quoted or named targets", () => {
		for (const text of [
			"Also open the ledger not the calendar",
			"Also open the ledger and skip the calendar",
			"Then choose the room in place of the lobby",
			"Also pick the pear instead of the apple",
			"Also, disregard the apple and click the pear",
			"Also select the frame, ignoring the thumbnail",
			"Also select the frame without the thumbnail",
			"Also grab the folder but leave the document out",
			'Also click the button named "Next", not the one named "Back"',
		])
			expect([text, macTurn(text)]).toEqual([text, "replace"]);

		for (const text of [
			"Also click the skip button",
			"Also open the ledger, but not until tomorrow",
			"Also choose the room, not only the lobby",
			"Also select the frame without scrolling",
			"Then type tea instead of coffee",
			'Also click the button named "Ignore the apple"',
			'Also click the button named "Skip, not Next"',
			"Also open the room named Hall in Place of Street",
		])
			expect([text, macTurn(text)]).toEqual([text, "after"]);
	});

	test("a negative object of an agent activity clause asks for nothing", () => {
		for (const text of [
			"Stoppe nichts von dem, was Codex gerade macht",
			"Bitte halt nichts von all dem, was Codex momentan tut, an.",
			"Was Claude Code da tut – davon bitte nichts abbrechen!",
			"Brich bitte nichts von allem ab, was Codex aktuell macht.",
			"Stopp nichts, was Codex gerade tut.",
		])
			expect([text, macHeard(text)]).toEqual([text, "noise"]);

		for (const text of [
			'Type "Stoppe nichts von dem, was Codex gerade macht"',
			"Zeig nichts von dem, was Codex gerade macht.",
			"Stoppe nichts außer dem, was Codex gerade macht.",
			"Stopp nichts, was Codex gerade tut, und öffne Mail.",
			"Brich ab, was Codex gerade tut.",
		])
			expect([text, macHeard(text)]).toEqual([text, "unclear"]);
	});

	test("only words settle what happens to the running task", () => {
		const cases: [string, ReturnType<typeof macHeard>][] = [
			["", "noise"],
			["[BLANK_AUDIO]", "noise"],
			[" (wind blowing) [Music] ♪", "noise"],
			["Stop.", "stop"],
			["(stop)", "stop"],
			["[BLANK_AUDIO] Stop.", "stop"],
			["Nein.", "cancel"],
			["Stop watching", "stop_watching"],
			["Then send it", "follow_up"],
			["No, the blue one", "redirect"],
			["I think lunch is ready", "unclear"],
		];
		for (const [words, heard] of cases)
			expect([words, macHeard(words)]).toEqual([words, heard]);
		// A sound's name alone never confirms a held interruption.
		expect(spokenWords("[BLANK_AUDIO]")).toBe("");
	});

	test("the recognizer's sentence breaks neither lose nor invent a correction", () => {
		const cases: [string, ReturnType<typeof macHeard>][] = [
			["No,", "cancel"],
			["- No.", "cancel"],
			["No, never mind.", "cancel"],
			["Wait... never mind.", "cancel"],
			["Stop,", "stop"],
			["(music) Stop,", "stop"],
			["No. Stop.", "stop"],
			["Actually, stop.", "stop"],
			["No. The blue one.", "redirect"],
			["Actually. Open Notes instead.", "redirect"],
			["No, don't stop", "noise"],
			["Then. Open the mail.", "follow_up"],
			// Quoted words are dictation, not talk about the task.
			['Type "do that again" into the chat', "unclear"],
			["Type “no, stop” in the field", "unclear"],
		];
		for (const [words, heard] of cases)
			expect([words, macHeard(words)]).toEqual([words, heard]);
		// Partial speech asks this before it plans a step.
		expect(macTurn("[BLANK_AUDIO] No. [BLANK_AUDIO]")).toBe("stop");
	});

	test("a final full stop does not make other words", () => {
		expect(spokenWords("Make the title bold")).toBe(
			spokenWords("Make the title bold."),
		);
		expect(spokenWords("Make the title bold")).not.toBe(
			spokenWords("Make the title bold and red."),
		);
	});

	test("a call-off said to Control Mac by name is read as one", () => {
		const cases: [string, ReturnType<typeof macHeard>][] = [
			["Tedi, stop", "stop"],
			["Tedi stop", "stop"],
			["Tedi... Stop.", "stop"],
			["Hey, Tedi — stopp!", "stop"],
			["No, Tedi, stop", "stop"],
			["Stop, Tedi.", "stop"],
			["Tedi; wait", "cancel"],
			["Tedix, never mind", "cancel"],
			["Vergiss es, Tedi", "cancel"],
			["Tedi, stop watching", "stop_watching"],
			["Tedi: hör bitte auf zu beobachten", "stop_watching"],
			["Tedi, stop the music", "unclear"],
			['Type "Tedi, stop"', "unclear"],
		];
		for (const [words, heard] of cases)
			expect([words, macHeard(words)]).toEqual([words, heard]);
	});

	test("punctuation and politeness do not turn a call-off into a request", () => {
		const cases: [string, ReturnType<typeof macHeard>][] = [
			["nevermind", "cancel"],
			["Never-mind.", "cancel"],
			["Never mind — thanks.", "cancel"],
			["No, thank you.", "cancel"],
			["Stop - please", "stop"],
			["Stop – please.", "stop"],
			["Please — stop.", "stop"],
			["Stop, would you?", "stop"],
			["Could you stop?", "stop"],
			["Could you stop, please?", "stop"],
			["Tedi, would you just cancel that please?", "stop"],
			["Kannst du bitte aufhören?", "stop"],
			["Könnten Sie das abbrechen?", "stop"],
			["Stop watching — please", "stop_watching"],
			["Could you stop watching?", "stop_watching"],
			["Could you stop the dev server?", "unclear"],
			["Could you stop Codex?", "unclear"],
			["Could you not stop?", "noise"],
			["Why did you stop?", "unclear"],
			["Could you wait?", "unclear"],
			["Could you type stop?", "unclear"],
			["Don't stop - please", "noise"],
			['"Could you stop?"', "unclear"],
			['Type "nevermind"', "unclear"],
			["Thanks.", "unclear"],
		];
		for (const [words, heard] of cases)
			expect([words, macHeard(words)]).toEqual([words, heard]);
		// A step waits while the words can still become a Stop.
		for (const words of ["Could you st", "Please — st", "Stop, would you"])
			expect([words, startsStop(words)]).toEqual([words, true]);
	});

	test("every ending verb works on this Mac's task, and an object makes it a request", () => {
		const cases: [string, ReturnType<typeof macHeard>][] = [
			["Abort", "stop"],
			["Tedi, abort", "stop"],
			["Could you call it off?", "stop"],
			["Brich das bitte ab", "stop"],
			["(abort)", "stop"],
			["Tedi, vergiss das", "cancel"],
			["Forget about it", "cancel"],
			// The task is named, so the session goes on.
			["Cancel the task", "cancel"],
			["Brich die Aufgabe ab", "cancel"],
			["Abort the watch", "stop_watching"],
			// A job is not this Mac's to drop.
			["Abort the job", "unclear"],
			["Abort Codex", "unclear"],
			["Cancel the run", "unclear"],
			["Don't abort", "noise"],
			["Brich nicht ab", "noise"],
			["Vergiss das nicht", "unclear"],
			['"Abort"', "unclear"],
			["Abort the download", "unclear"],
			["Brich den Download ab", "unclear"],
			["Call Anna", "unclear"],
			["Forget this network", "unclear"],
			// Also a button.
			["Skip it", "unclear"],
			["End it", "unclear"],
		];
		for (const [words, heard] of cases)
			expect([words, macHeard(words)]).toEqual([words, heard]);
		for (const words of ["Could you abo", "Call it o", "Brich das a"])
			expect([words, startsStop(words)]).toEqual([words, true]);
	});

	test("only the watching is stopped when the person says so", () => {
		for (const text of [
			"Stop watching.",
			"Hey Tedix, stop watching",
			"No, stop watching",
			"Okay, could you please stop watching, thank you?",
			"Hör auf zu warten",
			"Tedix, hör bitte auf, zu beobachten.",
			"Nein, könntest du bitte aufhören zu beobachten?",
		])
			expect([text, macHeard(text)]).toEqual([text, "stop_watching"]);
		for (const text of [
			"Stop",
			"Stop watching the video and close it",
			"No, don't stop watching",
			"Nein, nicht aufhören zu beobachten",
			'Tedix, "stop watching"',
			"Type stop watching, please",
		])
			expect([text, stopsWatching(text)]).toEqual([text, false]);
	});

	test("a longer sentence scrolls only what its first words did not", () => {
		const talk = macCommands(() => 0);
		const moved = (text: string) => {
			const heard = talk.hear(text, safari);
			return heard.do === "run" && heard.command.type === "action"
				? heard.command.action.y2
				: heard.do;
		};
		expect(moved("scroll down")).toBe(600);
		expect(moved("Scroll down 2 pages.")).toBe(600);
		// Said as a new sentence, it is all of it.
		expect(moved("Scroll up a lot")).toBe(-1500);
	});

	test("again repeats a routine command in the app that is in front now", () => {
		let time = 0;
		const talk = macCommands(() => time);
		const said = (text: string, bundle = safari.bundle) => {
			const heard = talk.hear(text, { ...safari, bundle });
			return heard.do === "run" && heard.command.type === "action"
				? heard.command.action.text || heard.command.action.y2
				: heard.do;
		};
		expect(said("Again")).toBe("ask_model");
		expect(said("Scroll down two pages")).toBe(1200);
		expect(said("Once more")).toBe(1200);
		expect(said("A little more")).toBe(200);
		expect(said("Nochmal")).toBe(200);
		expect(said("Next tab")).toBe("ctrl+tab");
		expect(said("Again")).toBe("ctrl+tab");
		expect(said("Zoom in")).toBe("cmd+=");
		// The same key does something else in the app that came to the front.
		expect(said("Again", "com.microsoft.Excel")).toBe("ask_model");
		// What needed a review is not repeated on a word.
		expect(said("Reload the page")).toBe("cmd+r");
		expect(said("Again")).toBe("ask_model");
		expect(said("Scroll up")).toBe(-600);
		time = 16_000;
		expect(said("Again")).toBe("ask_model");
	});

	test("a little more follows only a recent scroll", () => {
		let time = 0;
		const talk = macCommands(() => time);
		const more = () => talk.hear("Noch ein bisschen", safari);
		expect(more()).toEqual({ do: "ask_model" });
		talk.hear("scroll up", safari);
		expect(more()).toMatchObject({ command: { action: { y2: -200 } } });
		time = 16_000;
		expect(more()).toEqual({ do: "ask_model" });
	});
});

test.skipIf(process.platform !== "darwin")(
	"apps nobody listed are known by what their bundles say, without guessing",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "mac-unseen-"));
		const dict = (entries: Record<string, string>) =>
			Object.entries(entries)
				.map(([name, value]) => `<key>${name}</key>${value}`)
				.join("");
		const text = (value: string) => `<string>${value}</string>`;
		const add = async (
			app: string,
			id: string,
			info: Record<string, string> = {},
			resources: Record<string, string> = {},
		) => {
			const contents = join(root, app + ".app", "Contents");
			await Bun.write(
				join(contents, "Info.plist"),
				`<plist version="1.0"><dict>${dict({ CFBundleIdentifier: text(id), ...info })}</dict></plist>`,
			);
			for (const [file, body] of Object.entries(resources))
				await Bun.write(join(contents, "Resources", file), body);
		};
		try {
			await add(
				"Quillon",
				"example.quillon",
				{},
				{
					"de.lproj/InfoPlist.strings": '"CFBundleDisplayName" = "Federkiel";',
				},
			);
			await add(
				"Abacus Pro",
				"example.abacus",
				{ CFBundleName: text("Abacus") },
				{
					"InfoPlist.loctable": `<plist version="1.0"><dict><key>de</key><dict>${dict({ CFBundleDisplayName: text("Rechenbrett") })}</dict></dict></plist>`,
				},
			);
			await add("Ledger One", "example.one", { CFBundleName: text("Ledger") });
			await add("Ledger Two", "example.two", { CFBundleName: text("Ledger") });
			await add("Word", "example.word");
			await add("Pine", "example.pine");
			await add("Pine Studio", "example.pinestudio");
			await add("Microsoft Word", "com.microsoft.Word");
			await add("Shellbox", "example.terminal", {
				CFBundleName: text("Helper"),
			});
			await add("Vault", "example.vault", {
				CFBundleDisplayName: text("Passwords"),
			});
			await add("Drifter", "example.drifter", {
				CFBundleURLTypes: `<array><dict><key>CFBundleURLSchemes</key><array>${text("http")}${text("https")}</array></dict></array>`,
			});
			await add("Scrivet", "example.scrivet", {
				CFBundleDocumentTypes: `<array><dict>${dict({ CFBundleTypeRole: text("Editor"), LSItemContentTypes: `<array>${text("public.plain-text")}</array>` })}</dict></array>`,
			});

			const { names: apps, resolve } = await installedMacApps([root]);
			const context = { apps, bundle: "example.drifter" };
			const opens = (words: string) => {
				const command = macCommand(words, context);
				return command?.type === "action" ? command.action.text : undefined;
			};
			expect(opens("Open Quillon")).toBe("Quillon");
			expect(opens("Öffne Federkiel")).toBe("Quillon");
			expect(opens("Open Abacus")).toBe("Abacus Pro");
			expect(opens("Rechenbrett öffnen")).toBe("Abacus Pro");
			// Two apps by one name, a protected one, and a hint an installed name beats.
			expect(opens("Open Ledger")).toBeUndefined();
			expect(await resolve("Ledger", "Open Ledger")).toBeUndefined();
			expect(opens("Open Passwords")).toBeUndefined();
			expect(opens("Open Vault")).toBeUndefined();
			expect(await resolve("Vault", "Open Vault")).toBeUndefined();
			expect(await resolve("Helper", "Open Helper")).toBeUndefined();
			expect(opens("Open Word")).toBe("Word");

			// A name that begins another: the longer one must be refused.
			for (const words of [
				"Put it in Pine. Do not open Pine Studio.",
				"Put it in Pine, not Pine Studio.",
				"Do not open Pine Studio, but put it in Pine.",
				"Open Pine, but not Pine Studio.",
				"Put it in Pine and leave Word alone.",
			]) {
				const pine = await resolve("Pine", words);
				expect(
					requestedDestination(pine, words, false, false, true)?.bundle,
					words,
				).toBe("example.pine");
			}
			for (const words of [
				"Put it in Pine Studio.",
				"Put it in Pine Studio. Do not use Pine.",
				"Put it in Pine or Pine Studio.",
				"Open Pine and Pine Studio.",
				"Put it in Pine Studio, not Pine.",
				"Do not open Pine Studio.",
				"Do not put it in Pine. Do not open Pine Studio.",
			])
				expect(await resolve("Pine", words), words).toBeUndefined();
			const asked = "Do not open Pine, but put it in Pine Studio.";
			expect(await resolve("Pine", asked)).toBeUndefined();

			const quillon = await resolve("Federkiel", "Öffne Federkiel");
			expect(quillon?.bundle).toBe("example.quillon");
			expect(
				requestedDestination(quillon, "Öffne Federkiel und schreibe", false),
			).toMatchObject({ bundle: "example.quillon" });
			// A mere mention of another name does not launch without review.
			expect(
				requestedDestination(
					quillon,
					"write about Federkiel",
					false,
					false,
					true,
				),
			).toBeUndefined();
			expect(await resolve("Abacus", "Open Abacus Pro and add")).toBeDefined();

			expect(appChoices(apps)).toEqual({
				browser: ["Drifter"],
				editor: ["Scrivet"],
			});
			// A browser only by its own word: its keys are offered, never run alone.
			for (const words of ["New tab", "Focus the address bar", "Go back"])
				expect(macCommand(words, context)).toMatchObject({ routine: false });
			expect(
				macCommand("New tab", { apps, bundle: "example.scrivet" }),
			).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
