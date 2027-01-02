/**
 * The lifecycle decisions of the Control Mac page: which request is current,
 * when a pause may go on, what an event of the live voice means and which steps
 * already went out. It touches no screen, page or IPC, and grants nothing: the
 * main process still decides what may run.
 */
import {
	closesOpenNote,
	leadsOn,
	macHeard,
	mayCallOff,
	readPiece,
	sentenceClosed,
	startsStop,
	stopInOpenNote,
} from "./mac-turns";

/** Live voice heard or answered something and no request arrived. */
export type MacMissingDelegation = "replyWithoutDelegation" | "noDelegation";

export type MacTaskEvent =
	| { type: "spokenStop" }
	/** The person called the task off; live voice may send no request for it. */
	| { type: "spokenCancel"; revision: number }
	| { type: "unsureCancel"; revision: number }
	| { type: "stopInDoubt"; revision: number }
	| { type: "abandonedNote"; revision: number }
	| { type: "voiceReply"; text: string }
	| {
			type: "missingDelegation";
			reason: MacMissingDelegation;
			/** What was heard and not yet delegated. Only for the screen, never a log. */
			heard: string;
	  };

/** Where a transcript fragment falls on the live session's own timeline. */
export type MacSpokenAt = { start?: number; end?: number };

/** The same events come from Tedix Cloud and from Azure directly. */
export type MacLiveSignal =
	| { type: "error" }
	| ({ type: "heard"; delta: string } & MacSpokenAt)
	| ({ type: "said"; delta: string } & MacSpokenAt)
	| { type: "delegation"; id: string };

/** Nothing for events that ask for nothing here, including other targets. */
export function macLiveSignal(event: unknown): MacLiveSignal | undefined {
	if (!event || typeof event !== "object") return;
	const { type, delta, delegation, start_ms, end_ms } = event as {
		type?: unknown;
		delta?: unknown;
		start_ms?: unknown;
		end_ms?: unknown;
		delegation?: { id?: unknown; target?: unknown };
	};
	if (type === "error") return { type: "error" };
	if (typeof delta === "string" && delta) {
		const at: MacSpokenAt = {
			start: typeof start_ms === "number" ? start_ms : undefined,
			end: typeof end_ms === "number" ? end_ms : undefined,
		};
		if (type === "session.input_transcript.delta")
			return { type: "heard", delta, ...at };
		if (type === "session.output_transcript.delta")
			return { type: "said", delta, ...at };
	}
	if (type !== "session.delegation.created") return;
	const id = delegation?.id;
	if (typeof id !== "string" || !id) return;
	if (delegation?.target && delegation.target !== "client") return;
	return { type: "delegation", id };
}

export type MacTakeover =
	| { type: "ignore" | "stop" | "unavailable" | "expired" | "quiet" }
	| { type: "paused"; manual: boolean; newRevision: boolean };

export type MacDelegation =
	| { type: "ignore"; reason: "duplicate" | "late" }
	/** `unsure`: the words were held for asking, not taken for a call-off. */
	| { type: "cancelled"; id: string; unsure?: boolean }
	/** Nobody said anything: the session heard the Mac itself. */
	| { type: "unasked"; id: string }
	| { type: "turn"; id: string; words: string };

/** This long without more words or voice, and a live sentence is over. */
export const SENTENCE_END_MS = 1200;
/**
 * How long sound alone can keep a sentence open after its last words, how long
 * a "Stop" the recognizer has not closed waits for the rest, and how long words
 * are held for a sound note that goes on past a new onset.
 */
const SENTENCE_LIMIT_MS = 3000;
/** How long after the last word a request may still arrive unremarked. */
export const DELEGATION_WAIT_MS = 5000;
/**
 * A reply that resumes within this of where it was when the person spoke is
 * still the same reply. Fragments name no response, so only time ties them.
 */
const SAME_REPLY_MS = 1000;
/** The longest request a live session may collect. */
const MAX_WORDS = 2000;

/**
 * The "stop" that words held for an unclosed note end in, or nothing. No event
 * says whether the words before it were sound, and ending is the safe reading.
 */
function endingStop(held: string) {
	for (const { index } of held.matchAll(/(?<![\p{L}\p{N}'’])[\p{L}\p{N}]/gu)) {
		const rest = held.slice(index);
		if (macHeard(rest) === "stop" && !leadsOn(held.slice(0, index)))
			return rest;
	}
	return "";
}

type Timer = ReturnType<typeof setTimeout>;

export function macTaskController({
	emit,
	words,
	pending,
	setTimer = (run: () => void, ms: number) => setTimeout(run, ms),
	clearTimer = (timer: Timer) => clearTimeout(timer),
}: {
	emit: (event: MacTaskEvent) => void;
	/** Words without punctuation, empty for a noise. */
	words: (text: string) => string;
	/** A task, card, plan or watch that a call-off could still end. */
	pending: () => boolean;
	setTimer?: (run: () => void, ms: number) => Timer;
	clearTimer?: (timer: Timer) => void;
}) {
	let revision = 0;
	/** A cancelled turn can answer late delegations until fresh speech. */
	let cancelledRevision = -1;
	/** The last cancellation held words that may not have been a call-off. */
	let unsureCancel = false;
	/** The revision the last interrupt made. A takeover does not move it. */
	let interrupted = 0;
	let stopped = false;
	let muted = false;
	let tookOver = -1;
	/** Older requests cannot come back after a replacement or cancellation. */
	let latestCorrection = -1;
	let pause: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
	/** The revision that speech now being heard belongs to. */
	let speechRevision = 0;
	// A loud microphone frame is only a candidate correction. Keep the current
	// task until the recognizer supplies words, even before a final result.
	let onset: { start: () => void; note: string } | undefined;
	// Only a fresh microphone onset opens another turn after a delegation.
	let delegated = false;
	let liveRevision: number | undefined;
	let heard = "";
	/** A note accepted at expiry cannot contribute words to a later onset. */
	let heardAfterNoteExpiry = false;
	let said = "";
	let missed = false;
	// On the session timeline: where the words end, where the voice last was and
	// where the reply that was already going when the person spoke has reached.
	let heardUntil: number | undefined;
	let saidUntil: number | undefined;
	let earlierUntil: number | undefined;
	/** A new turn whose words have not been written down yet. */
	let awaitingWords = false;
	/** The buffered transcript held words rather than a sound note. */
	let transcriptHasWords = false;
	let replied = false;
	/** A reply came before that turn, so a fragment may be the rest of it. */
	let mayResume = false;
	const seen = new Set<string>();
	let gapTimer: Timer | undefined;
	let gapReported = false;
	// The sentence being spoken, whether or not a request may still come of it.
	let sentence = "";
	/** What was heard and not yet delegated when this sentence began. */
	let earlier = "";
	/** This sentence began while a handed-off request could still act. */
	let checkingFollowUp = false;
	/** Live voice answered before the follow-up was judged. */
	let heldReply = "";
	let sentenceTimer: Timer | undefined;
	let sentenceEnd:
		| ReturnType<typeof Promise.withResolvers<boolean>>
		| undefined;
	/** A request that arrived while the words could still be a Stop. */
	let waiting:
		| { id: string; resolve: (delegation: MacDelegation) => void }
		| undefined;
	// A sound note still being written, and whether one was heard since the
	// quiet timer last looked.
	let openNote = "";
	let openNoteTimer: Timer | undefined;
	let noted = false;
	/** The last piece of transcript held nothing but a sound note. */
	let noteOnly = false;
	/**
	 * The revision a note ran out unannounced at: a request may still come for
	 * its words until something else is said, typed or started.
	 */
	let droppedNote = -1;
	type AcceptLiveWords = (said: string) => void;
	/** Words after a renewed onset may still be the inside of the open note. */
	let possibleSpeech:
		| {
				text: string;
				speaking: () => boolean;
				accept: AcceptLiveWords;
				/** Pieces restart the quiet timer, but cannot hold words past this. */
				limit: Timer;
				/** A held "Stop" waits from when it was heard, not from its release. */
				stop?: Timer;
				delegation?: {
					id: string;
					resolve: (delegation: MacDelegation | Promise<MacDelegation>) => void;
				};
		  }
		| undefined;
	/** Removes the held words and their limit; the caller answers for them. */
	const takePossibleSpeech = () => {
		const piece = possibleSpeech;
		if (piece) clearTimer(piece.limit);
		possibleSpeech = undefined;
		return piece;
	};
	const discardPossibleSpeech = () => {
		const piece = takePossibleSpeech();
		if (piece?.stop !== undefined) clearTimer(piece.stop);
		piece?.delegation?.resolve(late);
	};

	const holdNote = (open: string) => {
		if (openNoteTimer !== undefined) clearTimer(openNoteTimer);
		openNote = open;
		// A note that is never closed must not swallow later words.
		openNoteTimer = open
			? setTimer(() => {
					if (possibleSpeech && finishPossibleSpeech()) return;
					if (inDoubt()) return settle(true);
					const wentOn = takeOpenWords();
					if (!wentOn && abandonsWords()) return;
					holdNote("");
					if (wentOn) endSentence(true);
					else clearDoubt();
				}, SENTENCE_END_MS)
			: undefined;
	};
	/**
	 * A note still unclosed after an unclosed "Stop" may be the rest of the
	 * sentence, as in "Stop (watching": read it as words before judging.
	 */
	const takeOpenWords = () => {
		if (
			!(pendingStop() || pendingCancel()) ||
			sentenceClosed(sentence) ||
			!words(openNote)
		)
			return false;
		sentence += openNote;
		openNote = "";
		return true;
	};
	/**
	 * A note still open that has words in it. Nothing says whether they are the
	 * sound's name or speech, so no input goes out until it closes or runs out.
	 */
	const unreadNote = () => !!words(openNote);
	/** Words not yet handed off and a request that waits are pending too. */
	const nothingPending = () => !pending() && !waiting && !words(heard);
	/**
	 * Cancels out loud for words that a note ran out on, never planning them.
	 * With nothing to cancel it stays quiet, so live voice's reply is shown.
	 */
	const abandonsWords = () => {
		if (muted || pendingStop() || !unreadNote()) return false;
		if (nothingPending()) {
			droppedNote = revision;
			return false;
		}
		cancelSpeech("abandonedNote");
		return true;
	};
	const clearGapTimer = () => {
		if (gapTimer !== undefined) clearTimer(gapTimer);
		gapTimer = undefined;
	};
	const reportGap = (reason: MacMissingDelegation) => {
		clearGapTimer();
		if (gapReported) return;
		gapReported = true;
		emit({ type: "missingDelegation", reason, heard: heard.trim() });
	};
	const beginUndelegatedReply = () => {
		reportGap("replyWithoutDelegation");
		said = "";
		missed = true;
		heard = "";
	};
	const forgetSentence = (finished = false) => {
		if (sentenceTimer !== undefined) clearTimer(sentenceTimer);
		sentenceTimer = undefined;
		sentence = "";
		checkingFollowUp = false;
		heldReply = "";
		sentenceEnd?.resolve(finished);
		sentenceEnd = undefined;
		const request = waiting;
		waiting = undefined;
		// Taken now: speech that ended this sentence may replace the words next.
		request?.resolve(finished && listening() ? handoff(request.id) : late);
	};
	const pendingStop = () => !!sentence && macHeard(sentence) === "stop";
	/** Words from before this sentence that a late request could still plan. */
	const unsent = () => !!words(earlier) && heard.startsWith(earlier);
	/** "Take" may still become a call-off or another instruction. */
	const openContinuation = () =>
		!!sentence &&
		unsent() &&
		!sentenceClosed(sentence) &&
		!leadsOn(earlier) &&
		macHeard(earlier) !== "cancel";
	const handedOff = () =>
		delegated &&
		liveRevision !== undefined &&
		liveRevision >= interrupted &&
		pending();
	// Even the first fragment may go on to call off the request. Use the same
	// sentence boundary for both the old action and a new live delegation.
	const followUpOpen = () => checkingFollowUp && !!words(sentence);
	// With nothing to cancel, "No." may just answer live voice's own question.
	const pendingCancel = () =>
		!!sentence &&
		macHeard(sentence) === "cancel" &&
		(checkingFollowUp || pending() || unsent());
	/** A sentence that may take back a request, even after it was handed off. */
	const pendingDoubt = () =>
		!!sentence &&
		(checkingFollowUp || (unsent() && !leadsOn(earlier))) &&
		// A clear Stop or call-off keeps its own meaning.
		["unclear", "redirect"].includes(macHeard(sentence)) &&
		mayCallOff(sentence);
	const mayStop = () =>
		pendingStop() || pendingCancel() || pendingDoubt() || startsStop(sentence);
	/** The words so far cannot be judged: more of the sentence may follow. */
	const unfinished = () =>
		(followUpOpen() || mayStop()) && !sentenceClosed(sentence);
	const untilSentenceEnds = () =>
		(sentenceEnd ??= Promise.withResolvers<boolean>()).promise;
	/** "[noi Stop.": a Stop or not, until the note is closed or runs out. */
	const inDoubt = () => stopInOpenNote(sentence + openNote);
	const waitForStop = () =>
		followUpOpen() ||
		mayStop() ||
		waiting ||
		inDoubt() ||
		possibleSpeech ||
		unreadNote()
			? untilSentenceEnds()
			: undefined;
	const endSentence = (finished = false) => {
		takeOpenWords();
		const stop = !stopped && !muted && pendingStop();
		if (finished && !stop && leadsOn(sentence)) {
			// Keep "Please don't" so that a "stop" after the pause is read with it.
			if (sentenceTimer !== undefined) clearTimer(sentenceTimer);
			sentenceTimer = setTimer(() => forgetSentence(), DELEGATION_WAIT_MS);
			return;
		}
		// A lone "Don't" may still lead on to what it negates.
		if (!stopped && !muted && pendingCancel() && !leadsOn(sentence))
			return cancelSpeech("spokenCancel");
		// Not planned and not taken for a call-off: the person is asked again.
		if (!stopped && !muted && pendingDoubt() && !leadsOn(sentence))
			return cancelSpeech("unsureCancel");
		// A delegation received during the hold owns these words.
		const reply =
			finished && !stop && listening() && !waiting && !unreadNote() && heard
				? heldReply
				: "";
		forgetSentence(finished && !stop);
		if (stop) emit({ type: "spokenStop" });
		if (reply) {
			beginUndelegatedReply();
			said = reply;
			emit({ type: "voiceReply", text: said });
		}
	};
	/**
	 * Judges the sentence. A Stop still in doubt does not end the session, but
	 * the step planned before it must not go out either.
	 */
	const settle = (finished = false) => {
		if (possibleSpeech) return;
		if (muted || !inDoubt()) return endSentence(finished);
		cancelSpeech("stopInDoubt", () => endSentence(finished));
	};
	const cancelSpeech = (
		type: "spokenCancel" | "unsureCancel" | "stopInDoubt" | "abandonedNote",
		finish = forgetSentence,
	) => {
		const request = waiting;
		waiting = undefined;
		finish();
		holdNote("");
		if (stopped) {
			request?.resolve(late);
			return;
		}
		// A mic onset can precede the timeout while its words arrive after it.
		const next = onset?.note ? onset : undefined;
		interrupt("stop-in-doubt");
		onset = next;
		cancelledRevision = speechRevision = revision;
		// Words in doubt drop only what waits. A watch made earlier still acts.
		if (type !== "unsureCancel") latestCorrection = revision;
		forgetWords();
		delegated = true;
		unsureCancel = type === "unsureCancel";
		if (request) request.resolve(cancelled(request.id));
		emit({ type, revision });
	};
	/** The note was closed or went on, so input need not wait for it. */
	const clearDoubt = () => {
		if (followUpOpen() || mayStop() || inDoubt() || unreadNote()) return;
		if (waiting && openContinuation()) return;
		if (waiting) forgetSentence(true);
		sentenceEnd?.resolve(true);
		sentenceEnd = undefined;
	};
	const forgetWords = () => {
		heard = said = "";
		transcriptHasWords = false;
		droppedNote = -1;
		heardAfterNoteExpiry = false;
		missed = false;
	};
	const dismissPause = () => {
		pause?.resolve(false);
		pause = undefined;
	};
	/** Makes all queued work out of date, before any round trip. */
	const interrupt = (source: string) => {
		discardPossibleSpeech();
		onset = undefined;
		if (source === "speech-onset") {
			clearGapTimer();
			gapReported = false;
		} else if (source !== "draft-revision") clearGapTimer();
		if (source !== "draft-revision") heldReply = "";
		dismissPause();
		interrupted = ++revision;
	};
	const current = (version: number, fromKeyboard = false) =>
		!stopped &&
		(!muted || fromKeyboard) &&
		revision === version &&
		// After words in doubt, only their own delegation is refused.
		(version !== cancelledRevision || unsureCancel);
	// Cancelling a step must still let speech confirm the next onset.
	const listening = () => !stopped && !muted && revision === speechRevision;
	const late = { type: "ignore", reason: "late" } as const;

	const handoff = (id: string): MacDelegation => {
		const request = heard.trim();
		heard = "";
		if (!request) return { type: "unasked", id };
		delegated = true;
		// After a completed handoff, a standalone Stop need not have a local onset.
		if (!leadsOn(sentence)) forgetSentence();
		clearGapTimer();
		return { type: "turn", id, words: request };
	};
	/** False while a sound has not yet turned out to be words. */
	const confirmOnset = (text: string) => {
		if (!onset) return true;
		if (!words(readPiece(openNote + text).said)) return false;
		const { start } = onset;
		onset = undefined;
		start();
		return true;
	};
	const cancelled = (id: string): MacDelegation => ({
		type: "cancelled",
		id,
		...(unsureCancel && { unsure: true }),
	});
	const delegate = (id: string): MacDelegation | Promise<MacDelegation> => {
		if (!stopped && revision === cancelledRevision) return cancelled(id);
		// Nothing came after the dropped note, so this asks for its words.
		if (!stopped && droppedNote === revision && nothingPending()) {
			cancelSpeech("abandonedNote");
			return { type: "cancelled", id };
		}
		if (stopped || delegated || waiting) return late;
		if (
			followUpOpen() ||
			mayStop() ||
			inDoubt() ||
			unreadNote() ||
			openContinuation()
		)
			return new Promise<MacDelegation>((resolve) => {
				waiting = { id, resolve };
			});
		return handoff(id);
	};

	const controller = {
		get revision() {
			return revision;
		},
		get stopped() {
			return stopped;
		},
		get muted() {
			return muted;
		},
		set muted(value: boolean) {
			muted = value;
		},
		get tookOver() {
			return tookOver;
		},
		get latestCorrection() {
			return latestCorrection;
		},
		get speechRevision() {
			return speechRevision;
		},
		get liveRevision() {
			return liveRevision;
		},
		get delegated() {
			return delegated;
		},
		get heard() {
			return heard;
		},
		get pause() {
			return pause;
		},
		get pendingOnset() {
			return onset?.start;
		},
		current,
		/**
		 * True if only takeovers moved the revision since this one: the request
		 * was paused or ended by them, and nothing newer took its place. For
		 * reporting its result only, never for sending input.
		 */
		sameRequest(version: number) {
			return (
				!stopped &&
				!muted &&
				version >= interrupted &&
				version !== cancelledRevision
			);
		},
		waitForStop,
		followUpOpen,
		/** True only the first time. Nothing is current afterwards. */
		stop() {
			if (stopped) return false;
			stopped = true;
			discardPossibleSpeech();
			onset = undefined;
			forgetWords();
			clearGapTimer();
			forgetSentence();
			holdNote("");
			dismissPause();
			return true;
		},
		interrupt,
		holdCallOff() {
			cancelSpeech("unsureCancel");
		},
		/** A typed correction replaces everything asked before it. */
		corrected() {
			latestCorrection = revision;
			return revision;
		},
		followSpeech() {
			speechRevision = revision;
		},

		takeover(version: number, reason?: string): MacTakeover {
			if (stopped) return { type: "ignore" };
			// Stop is never out of date. This page counts its own interrupts before
			// the main process hears of them, so a Stop can carry a lower number.
			if (reason === "stop") return { type: "stop" };
			if (version < revision || version === cancelledRevision)
				return { type: "ignore" };
			if (
				reason === "unavailable" ||
				reason === "expired" ||
				reason === "quiet"
			)
				return { type: reason };
			if (version !== tookOver) dismissPause();
			const newRevision = version > revision;
			revision = tookOver = version;
			if (reason) pause ??= Promise.withResolvers<boolean>();
			return { type: "paused", manual: reason === "manual", newRevision };
		},
		dismissPause,
		/**
		 * Goes on only if the same pause still waits after every question was
		 * answered. The main process decides whether the window still fits.
		 */
		async resume(
			settled: () => Promise<unknown> | undefined,
			allowed: (revision: number) => Promise<boolean>,
		): Promise<"resumed" | "held" | "stale"> {
			const wait = pause;
			if (!wait) return "stale";
			const version = revision;
			await settled();
			for (let hold; wait === pause && (hold = waitForStop());) await hold;
			if (version !== revision || wait !== pause) return "stale";
			const yes = await allowed(version);
			if (version !== revision || wait !== pause) return "stale";
			if (!yes) return "held";
			wait.resolve(true);
			return "resumed";
		},

		/** Waits for words when a task or a live sound note is open. */
		onset(start: () => void, busy: boolean) {
			// Held words wait on: a breath must not drop the start of a sentence.
			onset = busy || openNote ? { start, note: openNote } : undefined;
			if (!onset) start();
		},
		confirmOnset,
		livePiece(text: string, speaking: () => boolean, accept: AcceptLiveWords) {
			if (stopped || muted) return;
			const held = possibleSpeech;
			if (held) text = held.text + text;
			const combined = openNote + text;
			if (
				// A note already open, and the mic's sound still unresolved.
				onset &&
				openNote &&
				openNote.startsWith(onset.note) &&
				!closesOpenNote(combined)
			) {
				if (stopInOpenNote(sentence + combined) && !inDoubt()) {
					// A first Stop inside the note is still in doubt, even after a mic onset.
					if (onset.note) onset = undefined;
				} else if (
					!mayStop() &&
					!leadsOn(sentence) &&
					(possibleSpeech || words(readPiece(text).said))
				) {
					if (possibleSpeech?.stop !== undefined)
						clearTimer(possibleSpeech.stop);
					possibleSpeech = {
						stop: endingStop(text)
							? setTimer(() => settle(true), SENTENCE_LIMIT_MS)
							: undefined,
						text: text.slice(0, MAX_WORDS + 1),
						speaking,
						accept,
						limit:
							possibleSpeech?.limit ??
							setTimer(finishPossibleSpeech, SENTENCE_LIMIT_MS),
						delegation: possibleSpeech?.delegation,
					};
					holdNote(openNote);
					return;
				}
			}
			discardPossibleSpeech();
			// A takeover moves the revision past the speech one. New words must
			// still open their turn, or nothing said over a pause is ever heard.
			confirmOnset(text);
			acceptPiece(text, speaking, accept);
			if (held) clearDoubt();
		},
		/** New speech starts a new turn; words not yet answered are kept. */
		newTurn(live: boolean) {
			// The onset starts a new revision, but its words may still call off
			// the handoff it interrupted.
			const version = revision;
			const followsHandoff = live && (handedOff() || checkingFollowUp);
			const continuing = unfinished();
			const overtaken = followUpOpen() && !continuing;
			// Keep an unfinished follow-up across a second onset. If it was
			// closed, judge it but do not hand it off into the new revision.
			if (!continuing) endSentence(!overtaken);
			if (stopped) return;
			if (version === revision && followsHandoff) checkingFollowUp = true;
			if (
				!waiting &&
				(overtaken ||
					!live ||
					liveRevision === revision ||
					heardAfterNoteExpiry)
			)
				forgetWords();
			delegated = false;
			if (!awaitingWords) transcriptHasWords = false;
			awaitingWords = live;
			mayResume = replied;
			earlierUntil = saidUntil;
		},
		/** Forgets the speech being heard; only a new onset opens a live turn. */
		resetSpeech() {
			discardPossibleSpeech();
			onset = undefined;
			forgetWords();
			forgetSentence();
			holdNote("");
			delegated = true;
		},
		/** The live session is gone. */
		disconnected() {
			if (possibleSpeech) finishPossibleSpeech();
			settle();
			if (stopped) return;
			abandonsWords();
			holdNote("");
			forgetWords();
			delegated = false;
			liveRevision = undefined;
			awaitingWords = replied = false;
			// The next session counts its own time.
			saidUntil = earlierUntil = undefined;
		},
		/** False once the person spoke, stopped or corrected since. */
		listening,
		canReceiveDelegation: () => listening() || !!possibleSpeech,

		/**
		 * Live voice marks no transcript as final and may send no request for
		 * "Stop". Keep the whole sentence so "Stop watching" and quoted words
		 * do not end the session. Mute and disconnect also end the sentence.
		 */
		overhear(delta: string, speaking: () => boolean) {
			noteOnly = false;
			if (stopped || muted) return;
			const doubted = inDoubt() || unreadNote();
			const piece = readPiece(openNote + delta);
			holdNote(piece.open);
			noted = piece.note || !!piece.open;
			// A sound note neither extends a pending Stop nor opens its sentence again.
			if (piece.note) {
				noteOnly = true;
				transcriptHasWords = false;
				if (doubted) clearDoubt();
				return;
			}
			if (sentenceTimer !== undefined) clearTimer(sentenceTimer);
			if (!sentence) {
				// A call-off that had nothing to cancel is no part of what follows.
				// An unclosed "Wait" may be how what follows begins.
				if (
					words(piece.said) &&
					sentenceClosed(heard) &&
					macHeard(heard) === "cancel"
				)
					forgetWords();
				earlier = heard;
				checkingFollowUp ||= handedOff();
			}
			if (words(piece.said)) transcriptHasWords = true;
			sentence = (sentence + piece.said).slice(0, MAX_WORDS);
			if (doubted) clearDoubt();
			// "Stop" with no full stop may go on: "Stop … watching".
			if (pendingStop() && !sentenceClosed(sentence)) {
				sentenceTimer = setTimer(() => settle(true), SENTENCE_LIMIT_MS);
				return piece.said;
			}
			const wait = (remaining: number) => {
				const delay = Math.min(SENTENCE_END_MS, remaining);
				sentenceTimer = setTimer(() => {
					// Half a "Stop" also outlasts a quiet gap that had a sound note.
					const more = speaking() || (noted && startsStop(sentence));
					noted = false;
					if (remaining > delay && more) return wait(remaining - delay);
					settle(true);
				}, delay);
			};
			wait(SENTENCE_LIMIT_MS);
			return piece.said;
		},
		endSentence,
		/** What the person said, as the live session writes it down. */
		hear(delta: string, { end }: MacSpokenAt = {}) {
			if (delegated || revision === cancelledRevision) return "ignore" as const;
			if (heard.length + delta.length > MAX_WORDS) return "tooLong" as const;
			const first = !heard;
			if (first) {
				if (noteOnly || !words(delta)) return "ignore" as const;
				said = "";
				droppedNote = -1;
				missed = false;
				heardUntil = undefined;
				awaitingWords = false;
			}
			if (words(delta)) heldReply = "";
			heard += delta;
			heardUntil = end ?? heardUntil;
			return first ? ("first" as const) : ("more" as const);
		},
		/**
		 * The live session answers aloud. Answering words it did not delegate
		 * means nothing ran. Nothing is returned for the answer to a request, or
		 * for the rest of an earlier reply, which cannot answer newer words.
		 */
		say(delta: string, { start, end }: MacSpokenAt = {}) {
			saidUntil = end ?? saidUntil;
			replied = true;
			if (
				revision === cancelledRevision ||
				liveRevision === revision ||
				mayStop() ||
				inDoubt() ||
				possibleSpeech ||
				waiting
			)
				return;
			if (start !== undefined) {
				if (
					earlierUntil !== undefined &&
					start - earlierUntil <= SAME_REPLY_MS
				) {
					earlierUntil = end ?? start;
					return;
				}
				earlierUntil = undefined;
				// Said while the person was still talking.
				if (heard && heardUntil !== undefined && start < heardUntil) return;
			}
			if (awaitingWords) {
				// A sound may never get words, so its answer need not wait for them.
				// Without a time, an earlier reply cannot be told from this one.
				if (transcriptHasWords || !nothingPending()) return;
				if (mayResume && start === undefined) return;
				awaitingWords = false;
				said = "";
				missed = false;
			}
			if (followUpOpen()) {
				if (heard) heldReply = (heldReply + delta).slice(-MAX_WORDS);
				return;
			}
			if (heard) beginUndelegatedReply();
			said = (said + delta).slice(-2000);
			return { text: said, missed };
		},
		delegate(id: string): MacDelegation | Promise<MacDelegation> {
			if (seen.has(id)) return { type: "ignore", reason: "duplicate" };
			seen.add(id);
			if (!possibleSpeech) return delegate(id);
			if (possibleSpeech.delegation) return late;
			const { promise, resolve } = Promise.withResolvers<MacDelegation>();
			possibleSpeech.delegation = { id, resolve };
			return promise;
		},
		/** The delegated request now runs at this revision. */
		running() {
			liveRevision = revision;
			return revision;
		},
		/** Only observes the gap: it never submits audio or changes a task. */
		speechEnded() {
			if (stopped || muted || delegated || gapReported) return;
			clearGapTimer();
			gapTimer = setTimer(() => {
				gapTimer = undefined;
				if (!stopped && !muted && !delegated) reportGap("noDelegation");
			}, DELEGATION_WAIT_MS);
		},
	};
	const acceptPiece = (
		text: string,
		speaking: () => boolean,
		accept: AcceptLiveWords,
	) => {
		const said = controller.overhear(text, speaking);
		if (said && listening()) accept(said);
	};
	/**
	 * The note was never closed, so the held words may be sound or speech. They
	 * are not planned, and the step planned before them is cancelled out loud:
	 * it must not go on past words that may correct it. Only a Stop is kept.
	 */
	const finishPossibleSpeech = () => {
		const next = onset;
		if (!possibleSpeech || !next || stopped || muted) {
			discardPossibleSpeech();
			clearDoubt();
			return false;
		}
		const piece = takePossibleSpeech()!;
		const stop = endingStop(piece.text);
		if (!stop && !inDoubt() && !piece.delegation && nothingPending()) {
			onset = undefined;
			droppedNote = revision;
			holdNote("");
			clearDoubt();
			return true;
		}
		// Without a Stop, only a fresh onset may open a turn.
		if (!stop) onset = undefined;
		cancelSpeech(inDoubt() ? "stopInDoubt" : "abandonedNote");
		if (stop) {
			next.start();
			heardAfterNoteExpiry = true;
			acceptPiece(stop, piece.speaking, piece.accept);
			if (piece.stop !== undefined) {
				if (sentenceTimer !== undefined) clearTimer(sentenceTimer);
				sentenceTimer = piece.stop;
			}
		}
		piece.delegation?.resolve(delegate(piece.delegation.id));
		return true;
	};
	return controller;
}

/**
 * Records a step whose input went out, before asking whether the task is still
 * current: a pause or a correction during dispatch must not lose it, or the
 * next plan repeats it.
 */
export function commitStep(
	progress: { lastDelivery: string; sent?: string[] },
	{
		description,
		outcome,
		delivered,
		unconfirmed,
		partial,
	}: {
		description: string;
		outcome: string;
		/** Input was sent, even if the outcome could not be confirmed. */
		delivered: boolean;
		/** Input may have been sent: the helper did not say either way. */
		unconfirmed?: boolean;
		partial?: string[];
	},
) {
	const confirmed = /^Action sent\b/.test(outcome);
	if (!confirmed && !delivered && !unconfirmed) return false;
	const said = confirmed
		? outcome.slice("Action sent.".length).trim()
		: outcome;
	if (confirmed) partial?.push(description + "\n" + outcome);
	progress.sent?.push(description + "\n" + outcome);
	progress.lastDelivery = description + (said && "\n" + said);
	return true;
}
