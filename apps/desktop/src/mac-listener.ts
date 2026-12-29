import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Speech recognition on this Mac, without a network: native/mac-speech. */

export type SpeechEvent =
	| { type: "ready" }
	| { type: "speech_started"; utterance: number }
	| { type: "partial"; utterance: number; text: string; language: string }
	/** The whole sentence. Empty when the sound had no words. */
	| { type: "final"; utterance: number; text: string; language: string }
	/** The helper ended. `code` is missing after a normal close. */
	| { type: "closed"; code?: string };

export type SpeechLanguage =
	| "ready"
	| "downloading"
	/** Ask the person first, then call `install`. */
	| "needs_download"
	| "unsupported";

export interface MacListener {
	/** 16 kHz, 16-bit, mono. Any length, as soon as it is recorded. */
	write(sound: Uint8Array): void;
	close(): void;
}

export function macSpeech(root: string) {
	const helper = join(
		root.replace(/\.asar$/, ".asar.unpacked"),
		"out",
		"mac-speech",
		process.arch,
	);
	// The recognizer serves one listener at a time. A second one waits forever.
	let current: MacListener | undefined;

	function start(
		args: string[],
		receive: (event: Record<string, unknown>) => void,
		signal?: AbortSignal,
	) {
		const child = spawn(helper, args, {
			stdio: ["pipe", "pipe", "ignore"],
			signal,
		});
		let code: string | undefined;
		createInterface({ input: child.stdout }).on("line", (line) => {
			const event = JSON.parse(line) as Record<string, unknown>;
			if (event.type === "error") code = String(event.code);
			else receive(event);
		});
		child.stdin.on("error", () => {});
		const closed = new Promise<string | undefined>((resolve) => {
			child.once("error", () => resolve(code ?? "unavailable"));
			child.once("close", (exit) =>
				resolve(code ?? (exit ? "unavailable" : undefined)),
			);
		});
		return { child, closed };
	}

	return {
		/** Which of these languages, such as "de-DE", work now. */
		async languages(
			names: string[],
			signal?: AbortSignal,
		): Promise<Record<string, SpeechLanguage>> {
			let found: Record<string, SpeechLanguage> = {};
			const { closed } = start(
				["check", ...names],
				(event) => {
					found = event.languages as typeof found;
				},
				signal,
			);
			await closed;
			return Object.fromEntries(
				names.map((name) => [name, found[name] ?? "unsupported"]),
			);
		},

		/** Downloads a language from Apple. Only after the person said yes. */
		async install(
			name: string,
			progress: (fraction: number) => void,
			signal?: AbortSignal,
		): Promise<boolean> {
			let installed = false;
			const { closed } = start(
				["install", name],
				(event) => {
					if (event.type === "progress") progress(Number(event.fraction));
					if (event.type === "installed") installed = true;
				},
				signal,
			);
			await closed;
			return installed;
		},

		/**
		 * Listens until `close`. The first language that is ready is enough; with
		 * two, each sentence is taken in the one that fits better.
		 */
		listen(
			names: string[],
			receive: (event: SpeechEvent) => void,
		): MacListener {
			current?.close();
			let open = true;
			const { child, closed } = start(["listen", ...names], (event) => {
				if (open) receive(event as SpeechEvent);
			});
			const listener: MacListener = {
				write(sound) {
					if (open) child.stdin.write(sound);
				},
				close() {
					if (!open) return;
					open = false;
					child.kill("SIGKILL");
					if (current === listener) current = undefined;
					receive({ type: "closed" });
				},
			};
			void closed.then((code) => {
				if (!open) return;
				open = false;
				if (current === listener) current = undefined;
				receive({ type: "closed", code });
			});
			current = listener;
			return listener;
		},
	};
}

// Drain events on the next microphone frame. Closing discards unfinished
// sentences, including any result still queued when the person muted.
export function macSpeechFrames(root: string) {
	const speech = macSpeech(root);
	let names: string[] = [];
	let listener: MacListener | undefined;
	let events: SpeechEvent[] = [];
	function close() {
		listener?.close();
		listener = undefined;
		events = [];
	}
	return {
		close,
		async selectLanguages(preferred: string[], signal: AbortSignal) {
			const languages = [...new Set([...preferred, "en-US", "de-DE"])];
			const available = await speech.languages(
				languages,
				AbortSignal.any([signal, AbortSignal.timeout(3000)]),
			);
			if (signal.aborted || available[languages[0]!] !== "ready") return false;
			names = languages
				.filter((name) => available[name] === "ready")
				.filter(
					(name, i, all) =>
						all.findIndex(
							(other) => other.split("-")[0] === name.split("-")[0],
						) === i,
				)
				.slice(0, 2);
			return true;
		},
		write(data: unknown) {
			if (data === null) {
				close();
				return [];
			}
			if (
				!names.length ||
				!(data instanceof Uint8Array) ||
				data.byteLength !== 2048
			)
				throw Error("Invalid microphone frame");
			listener ??= speech.listen(names, (event) => events.push(event));
			listener.write(data);
			const pending = events;
			events = [];
			return pending;
		},
	};
}
