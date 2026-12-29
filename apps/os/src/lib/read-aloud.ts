import { toast } from "@/components/kumo/toast";
import { speakablePieces } from "@/lib/read-aloud-text";

/**
 * Reads one reply at a time with the device's own voices. Only voices that run
 * on the device are used, so the reply text never leaves it.
 */
export const READ_ALOUD_SPEEDS = [0.75, 1, 1.25, 1.5] as const;

const SPEED_KEY = "tedix-os:read-aloud-speed";

export type ReadAloudState = {
	/** The reply being read; `null` when nothing is. */
	id: string | null;
	paused: boolean;
	speed: number;
};

function storedSpeed(): number {
	try {
		const speed = Number(globalThis.localStorage?.getItem(SPEED_KEY));
		return READ_ALOUD_SPEEDS.find((known) => known === speed) ?? 1;
	} catch {
		return 1;
	}
}

let state: ReadAloudState = {
	id: null,
	paused: false,
	speed: storedSpeed(),
};
const listeners = new Set<() => void>();

/** The word being said. `at` is `null` until the voice reports one. */
export type ReadAloudPosition = { piece: number; at: number | null };
const positionListeners = new Set<() => void>();
let position: ReadAloudPosition = { piece: 0, at: null };

function moveTo(piece: number, at: number | null) {
	position = { piece, at };
	for (const listener of positionListeners) listener();
}

let pieces: string[] = [];
let index = 0;
/** Where in the current piece the voice started, and the last word it reached. */
let from = 0;
let reached = 0;
/** Events of an utterance that was cancelled or replaced are ignored. */
let generation = 0;
// Held so the browser cannot collect an utterance before it reports its end.
let speaking: SpeechSynthesisUtterance | null = null;

function update(change: Partial<ReadAloudState>) {
	state = { ...state, ...change };
	for (const listener of listeners) listener();
}

export function canReadAloud(): boolean {
	return (
		typeof window !== "undefined" &&
		"speechSynthesis" in window &&
		"SpeechSynthesisUtterance" in window
	);
}

/** The person's own system voice when it runs on the device, else one near their language. */
function deviceVoice(voices: SpeechSynthesisVoice[]) {
	const local = voices.filter((voice) => voice.localService);
	const language = navigator.language;
	return (
		local.find((voice) => voice.default) ??
		local.find((voice) => voice.lang === language) ??
		local.find((voice) => voice.lang.startsWith(language.slice(0, 2))) ??
		local[0]
	);
}

/** Browsers load their voice list late; ask early so it is there on the first press. */
export function loadReadAloudVoices() {
	if (canReadAloud()) window.speechSynthesis.getVoices();
}

function silence() {
	generation += 1;
	speaking = null;
	window.speechSynthesis.cancel();
}

function fail(message: string) {
	silence();
	update({ id: null, paused: false });
	toast.error(message);
}

function speak() {
	const run = generation;
	const synth = window.speechSynthesis;
	const voices = synth.getVoices();
	if (voices.length === 0) {
		const ready = () => {
			synth.removeEventListener("voiceschanged", ready);
			clearTimeout(timer);
			if (run !== generation) return;
			if (synth.getVoices().length) speak();
			else fail("This device has no voice to read with.");
		};
		const timer = setTimeout(ready, 2000);
		synth.addEventListener("voiceschanged", ready);
		return;
	}
	const voice = deviceVoice(voices);
	if (!voice) return fail("This device has no voice of its own to read with.");
	const piece = pieces[index];
	if (piece === undefined) {
		update({ id: null, paused: false });
		return;
	}
	const utterance = new SpeechSynthesisUtterance(piece.slice(from));
	utterance.voice = voice;
	utterance.lang = voice.lang;
	utterance.rate = state.speed;
	const startedAt = from;
	reached = from;
	moveTo(index, from > 0 ? from : null);
	utterance.onboundary = (event) => {
		if (run !== generation || event.name === "sentence") return;
		reached = startedAt + event.charIndex;
		moveTo(index, reached);
	};
	utterance.onend = () => {
		if (run !== generation) return;
		index += 1;
		from = 0;
		speak();
	};
	utterance.onerror = () => {
		if (run === generation) fail("The device's voice stopped unexpectedly.");
	};
	speaking = utterance;
	synth.speak(speaking);
}

export const readAloud = {
	subscribe(listener: () => void) {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	},
	getSnapshot: () => state,
	/** Word by word, apart from `subscribe` so buttons do not redraw. */
	subscribePosition(listener: () => void) {
		positionListeners.add(listener);
		return () => {
			positionListeners.delete(listener);
		};
	},
	getPosition: () => position,
	getPieces: (): readonly string[] => pieces,
	/** Reads a reply, from its start or from one of its words. */
	start(id: string, markdown: string, begin?: { piece: number; from: number }) {
		if (!canReadAloud()) return;
		silence();
		pieces = speakablePieces(markdown);
		index = begin?.piece ?? 0;
		from = begin?.from ?? 0;
		if (!pieces.length)
			return fail("This reply has nothing to read besides code.");
		update({ id, paused: false });
		speak();
	},
	/**
	 * Pausing stops the voice and remembers the word it reached: the browser's
	 * own pause is not dependable across engines.
	 */
	pause() {
		if (!state.id || state.paused) return;
		from = reached;
		silence();
		update({ paused: true });
	},
	resume() {
		if (!state.id || !state.paused) return;
		update({ paused: false });
		speak();
	},
	/** Continues from another word of the reply being read. */
	jump(piece: number, at: number) {
		if (!state.id) return;
		silence();
		index = piece;
		from = at;
		update({ paused: false });
		speak();
	},
	/** Stops reading; with an id, only when that reply is the one being read. */
	stop(id?: string) {
		if (!state.id || (id !== undefined && state.id !== id)) return;
		silence();
		update({ id: null, paused: false });
	},
	/** A voice keeps one speed, so a new speed starts again at the current word. */
	setSpeed(speed: number) {
		try {
			globalThis.localStorage?.setItem(SPEED_KEY, String(speed));
		} catch {
			// Reading still works when the choice cannot be kept.
		}
		const restart = state.id !== null && !state.paused;
		if (restart) {
			from = reached;
			silence();
		}
		update({ speed });
		if (restart) speak();
	},
};

// A browser keeps speaking after the page that asked is closed or reloaded.
if (canReadAloud()) window.addEventListener("pagehide", () => readAloud.stop());
