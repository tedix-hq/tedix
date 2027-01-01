/**
 * Asks before this Mac downloads a language for speech recognition, and
 * remembers a "Not now".
 */
import { readFile, writeFile } from "node:fs/promises";
import type { MessageBoxOptions } from "electron";
import type { macSpeech } from "./mac-listener";

const ASK_AGAIN_MS = 14 * 24 * 60 * 60_000;

/** How speech works while the language is missing. */
export type SpeechUntilThen =
	/** Tedix Cloud turns the recording into text. */
	| "cloud"
	/** Another speech program on this Mac does. */
	| "local";

export function languageQuestion(
	name: string,
	until: SpeechUntilThen,
): MessageBoxOptions {
	// The first language of the Mac is also the one the question is asked in.
	const german = name.split("-")[0] === "de";
	const language =
		new Intl.DisplayNames([german ? "de" : "en"], { type: "language" }).of(
			name.split("-")[0]!,
		) ?? name;
	if (german)
		return {
			type: "question",
			message: `${language} laden, damit dieser Mac dich ohne Internet versteht?`,
			detail:
				"Die Sprache kommt von Apple und bleibt auf diesem Mac. Apple nennt die Größe nicht. Du kannst Control Mac während des Ladens nutzen. " +
				"Danach wird deine Sprache hier in Text umgewandelt, und kurze Befehle wirken sofort.\n\n" +
				(until === "cloud"
					? `Bis dahin läuft ${language} über Tedix Cloud: Was du bei eingeschaltetem Mikrofon sagst, wird dorthin gesendet und in Text umgewandelt.`
					: `Bis dahin braucht ${language} ein Spracherkennungsprogramm, das du selbst auf diesem Mac ausführst.`),
			buttons: ["Laden", "Nicht jetzt"],
			defaultId: 0,
			cancelId: 1,
		};
	return {
		type: "question",
		message: `Download ${language} so this Mac understands you without the internet?`,
		detail:
			"The language comes from Apple and stays on this Mac. Apple does not say how large it is. You can use Control Mac while it downloads. " +
			"After that, your speech is turned into text here, and short commands work at once.\n\n" +
			(until === "cloud"
				? `Until then, ${language} works through Tedix Cloud: what you say while the microphone is on is sent there and turned into text.`
				: `Until then, ${language} needs a speech program that you run on this Mac yourself.`),
		buttons: ["Download", "Not now"],
		defaultId: 0,
		cancelId: 1,
	};
}

export type LanguageOffer =
	/** The language works on this Mac, now or since before. */
	| "ready"
	/** Not now, or asked less than two weeks ago. */
	| "later"
	| "failed"
	/** Apple has no recognition for it, or it is already on its way. */
	| "unavailable";

export async function offerLanguage(input: {
	speech: Pick<ReturnType<typeof macSpeech>, "languages" | "install">;
	/** The first language of the Mac, such as "de-DE". */
	name: string;
	until: SpeechUntilThen;
	/** Where the "Not now" is kept. */
	file: string;
	/** Shows the question; nothing when this is no moment to ask. */
	ask: (
		question: MessageBoxOptions,
	) => Promise<{ response: number } | undefined>;
	/** From 0 to 1, after a yes. */
	progress: (fraction: number) => void;
	/** The person asked for the language themselves, so ask in any case. */
	wanted?: boolean;
	signal?: AbortSignal;
}): Promise<LanguageOffer> {
	const { speech, name, file, signal } = input;
	const state = (await speech.languages([name], signal))[name];
	if (state === "ready") return "ready";
	if (state !== "needs_download") return "unavailable";
	const declined: Record<string, number> = await readFile(file, "utf8")
		.then((text) => JSON.parse(text))
		.catch(() => ({}));
	if (!input.wanted && Date.now() - (declined[name] ?? 0) < ASK_AGAIN_MS)
		return "later";
	const answer = await input.ask(languageQuestion(name, input.until));
	if (!answer || signal?.aborted) return "later";
	if (answer.response !== 0) {
		await writeFile(file, JSON.stringify({ ...declined, [name]: Date.now() }), {
			mode: 0o600,
		});
		return "later";
	}
	// Closing Control Mac does not end the download.
	return (await speech.install(name, input.progress)) ? "ready" : "failed";
}
