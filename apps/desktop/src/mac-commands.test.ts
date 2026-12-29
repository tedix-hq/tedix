import { describe, expect, test } from "bun:test";
import { macCommand, macCommands } from "./mac-commands";
import { macTurn } from "./mac-turns";

const safari = {
	apps: ["Safari", "Notes", "Calculator", "Google Chrome", "Terminal"],
	bundle: "com.apple.Safari",
};
const name = (text: string, context = safari) => {
	const command = macCommand(text, context);
	return command?.type === "action" ? command.name : command?.type;
};

describe("short spoken Mac commands", () => {
	test("whole English and German sentences are known", () => {
		const said: Array<[string, string]> = [
			["Scroll down.", "scroll down"],
			["Scroll up a little", "scroll up"],
			["Scrolle bitte nach unten", "scroll down"],
			["Nach oben scrollen!", "scroll up"],
			["Scroll runter", "scroll down"],
			["Open Safari, please.", "open Safari"],
			["open the notes app", "open Notes"],
			["Öffne den Taschenrechner", "open Calculator"],
			["Chrome starten", "open Google Chrome"],
			["Go back", "go back"],
			["Zurück.", "go back"],
			["Undo that", "undo"],
			["Mach das rückgängig", "undo"],
			["Stop, stop, stop!", "stop"],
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

	test("a command done from partial words does not run again", () => {
		const talk = macCommands(() => 0);
		const hear = (id: number, text: string, final = false) => {
			const heard = talk.hear(id, text, final, safari);
			return heard.do === "run" && heard.command.type === "action"
				? heard.command.name
				: heard;
		};
		expect(hear(1, "scroll")).toEqual({ do: "wait" });
		expect(hear(1, "scroll down")).toBe("scroll down");
		expect(hear(1, "scroll down")).toEqual({ do: "nothing" });
		expect(hear(1, "Scroll down.", true)).toEqual({ do: "nothing" });
		// Saying it again is a new request.
		expect(hear(2, "Scroll down.", true)).toBe("scroll down");
		// The final words can correct the first ones.
		expect(hear(3, "open notes")).toBe("open Notes");
		expect(hear(3, "Open Calculator.", true)).toBe("open Calculator");
		// The model hears what was already done.
		expect(hear(4, "open safari")).toBe("open Safari");
		expect(hear(4, "Open Safari and search for trains.", true)).toEqual({
			do: "ask_model",
			done: "open Safari",
		});
		// A longer sentence would change what these do.
		expect(hear(5, "undo")).toEqual({ do: "wait" });
		expect(hear(5, "Undo the last two changes.", true)).toEqual({
			do: "ask_model",
		});
	});

	test("what this Mac did is not done again for the live voice session", () => {
		let time = 0;
		const talk = macCommands(() => time);
		talk.hear(1, "scroll down", false, safari);
		expect(talk.alreadyDone("Scroll down.", safari)).toBe(true);
		expect(talk.alreadyDone("Scroll down.", safari)).toBe(false);
		talk.hear(2, "scroll down", true, safari);
		expect(talk.alreadyDone("Scroll down to the end", safari)).toBe(false);
		time = 7_000;
		expect(talk.alreadyDone("Scroll down.", safari)).toBe(false);
		talk.hear(3, "open notes", true, safari);
		talk.failed();
		expect(talk.alreadyDone("Open Notes", safari)).toBe(false);
	});

	test("new words replace the running task unless they come afterwards", () => {
		expect(macTurn("Nein.")).toBe("stop");
		expect(macTurn("Then open the mail")).toBe("after");
		expect(macTurn("Und dann speichern")).toBe("after");
		expect(macTurn("No, the blue one")).toBe("replace");
		expect(macTurn("Andrea anrufen")).toBe("replace");
	});

	test("a little more follows only a recent scroll", () => {
		let time = 0;
		const talk = macCommands(() => time);
		const more = (id: number) =>
			talk.hear(id, "Noch ein bisschen", true, safari);
		expect(more(1)).toEqual({ do: "ask_model" });
		talk.hear(2, "scroll up", true, safari);
		expect(more(3)).toMatchObject({ command: { action: { y2: -200 } } });
		time = 16_000;
		expect(more(4)).toEqual({ do: "ask_model" });
	});
});
