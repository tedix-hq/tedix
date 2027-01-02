import { macTurnTiming, type MacPlanTiming } from "./mac-turn-timing";
import {
	clickedWords,
	macReport,
	noVisibleChange,
	type MacReport,
	type MacRun,
	reportText,
	showRecent,
	showReport,
} from "./mac-steps";
import {
	firstVisibleChange,
	latestPictures,
	screenFrames,
	type FrameTarget,
	type MacDelivery,
	type Reaction,
} from "./mac-frames";
import {
	approvalDeclined,
	frameTimedOut,
	reviewTimedOut,
	stoppedByPerson,
	turnResult,
	typingAdjustment,
} from "./mac-assist-result";
import type { SpeechEvent } from "./mac-listener";
import {
	macHeard,
	macPendingHeard,
	macTurn,
	pendingMacTurn,
	spokenPronounAddition,
	spokenRedirect,
	refersToPriorTurn,
	spokenWords,
	stopsWatching,
} from "./mac-turns";
import { waitForStep, nextStepQuestion, without, type Area } from "./mac-show";
import {
	screenQuestion,
	suggestQuestion,
	noteRequest,
	summaryPrompt,
} from "./mac-suggest";
import { earlyMacCommand, macCommand, pendingMacCommand } from "./mac-commands";
import { correctionWindow, listenLocally } from "./mac-audio";
import { withSound } from "./mac-sound";
import {
	glance,
	type Glance,
	type Heading,
	headingTo,
	keepParts,
	macGuard,
	changedBox,
	picturePixels,
	proposalPictureState,
	touching,
	largestDifference,
	type Place,
} from "./mac-picture";
import { inGerman, stepInGerman, unmarked } from "./mac-german";
import { follow, followedPosition, type Follow } from "./mac-follow";
import { keepPointing } from "./mac-teach";
import {
	macWatch,
	startsWatchRequest,
	waitsForTaskCompletion,
	waitForRegion,
	watchIntent,
	type WatchRequest,
	watchResult,
} from "./mac-watch";
import {
	commitStep,
	macLiveSignal,
	macTaskController,
	type MacTaskEvent,
	SENTENCE_END_MS,
} from "./mac-task-controller";
import type { NumberedStops, StopOutcome } from "./mac-handoff";
/** What happened to a job, and the job to open. */
type JobNews = { text: string; job?: string; stops?: StopOutcome };
declare const macVoice: {
	remember: (text: string, keep: boolean, secrets: string[]) => Promise<void>;
	clearRecent: () => Promise<void>;
	desktopName: string;
	/** This copy's Control Mac modifier keys, as symbols. */
	keys: string;
	/** This copy acts on the person's own requests without asking first. */
	acts: boolean;
	pcm: (data: Uint8Array | null) => Promise<SpeechEvent[]>;
	tour: (task?: string) => Promise<void>;
	openTedix: () => Promise<void>;
	access: (request: boolean) => Promise<boolean>;
	screenRefused: () => Promise<boolean>;
	/** Alongside: the task goes on, and no input is sent before the answer. */
	waitForScreenAlert: (alongside?: boolean) => Promise<boolean>;
	/** Opens the Screen Recording page. */
	screenSettings: () => Promise<void>;
	/** The names of hidden windows if the pictures come through `picture`. */
	share: (config: object) => Promise<boolean | string[]>;
	save: (config: object) => Promise<boolean>;
	windows: () => Promise<[string, string, boolean][]>;
	ink: (enabled: boolean) => Promise<void>;
	guideFocus: (callback: (panelInFront: boolean) => void) => void;
	eraseDrawings: () => Promise<unknown>;
	drawings: (callback: (count: number) => void) => void;
	/**
	 * Moves the callout of the shown step, or removes it without a place.
	 * Answers where Control Mac is in the picture by now.
	 */
	aim: (place?: Place) => Promise<Area[] | undefined>;
	guideWindowChanged: () => Promise<boolean>;
	done: () => Promise<void>;
	timing: (report: unknown) => Promise<void>;
	stale: (numbers: number[]) => Promise<void>;
	draft: (text: string) => Promise<boolean>;
	takeover: (cb: (revision: number, reason?: string) => void) => void;
	/** Input arrived while nothing acted. */
	waitingInput: (cb: (move: boolean) => void) => void;
	/** True: a takeover follows. False: input ends the task here. */
	hold: (move: boolean, revision: number) => Promise<boolean>;
	continueTask: (revision: number, manual: boolean) => Promise<boolean>;
	hideable: () => Promise<[string, string][]>;
	/** Empty if nothing changed, missing if the pictures ended. */
	picture: (cb: (picture?: Uint8Array) => void) => void;
	findModels: () => Promise<{ models: string[]; offer?: ModelOffer }>;
	getOllama: () => Promise<void>;
	/** "done", "cancelled" or what went wrong. */
	download: () => Promise<string | undefined>;
	cancelDownload: () => Promise<void>;
	downloading: (cb: (part: number) => void) => void;
	/** The person clicked or typed while a step is being pointed at. */
	acted: (cb: () => void) => void;
	notice: (cb: (text: string) => void) => void;
	listen: (wav: Uint8Array) => Promise<string>;

	resume: (text: string) => Promise<void>;
	compact: (
		typed: boolean,
	) => Promise<{ ready: boolean | "wrongWindow" | "gone"; stillMs: number }>;
	focusPrompt: () => Promise<void>;
	focusCorrection: (open: boolean) => Promise<boolean>;
	revise: (cb: () => void) => void;
	height: (pixels: number, width?: number) => void;
	planStep: (
		input: unknown,
		revision: number,
	) => Promise<{
		timing: MacPlanTiming;
		/** The planner declared that the person wants to be shown. */
		show?: boolean;
		request:
			| {
					ticket: string;
					/** The step in plain words, and private text to leave out of them. */
					did: string;
					secret?: string;
					description: string;
					automatic: boolean;
					reviewReason?: string;
					fixedAppLaunch?: boolean;
					/** Whether the card can approve the whole task or this step only. */
					offer?: "task" | "once";
					/** The window this ticket is bound to. */
					aim?: FrameTarget;
					/** The same as the step before. */
					repeated: boolean;
					cycleMs?: number;
					app?: string;
					places?: Place[];
					/** Where Control Mac itself is in the picture by now. */
					own: Area[];
					/** Where the pointer was and is. It is not part of the screen. */
					pointers?: Area[];
					/**
					 * The reviewed window in a picture of the whole display. Other
					 * windows and the menu bar change on their own.
					 */
					scope?: Area;
			  }
			| {
					message: string;
					wait?: { region: Area; deadline: number };
					wrongTarget?: boolean;
					/** The window is the same but no longer as planned. Plan again. */
					stale?: boolean;
					/** What the planner is told when a step was held back. */
					hint?: string;
			  }
			| { guide: string; hide: Area[]; place?: Place }
			| undefined;
	}>;
	waitFocus: (taskId: string) => Promise<boolean>;
	approve: (
		ticket: string,
		decision: "automatic" | "once" | "task",
		place?: Heading,
	) => Promise<{
		outcome: string;
		delivery?: MacDelivery;
		unconfirmed?: boolean;
	}>;
	drop: (ticket: string, expired?: boolean) => Promise<void>;
	/** In a lesson no job is posted: a request to start one is "held". */
	handoff: (
		text: string,
		lesson: boolean,
		asked: number,
	) => Promise<JobNews | { held: true } | undefined>;
	isHandoff: (text: string) => Promise<boolean | undefined>;
	/** For the ended panel: what is known of stops, and what is still out. */
	keepStops: (notes: NumberedStops[], out: number[]) => Promise<void>;
	/** How many stop outcomes the ended session has. */
	lateStops: () => Promise<number>;
	/** One of them. Missing: no job was stopped. Null: no more. */
	unstopped: (index: number) => Promise<NumberedStops | null | undefined>;
	told: (cb: (news: JobNews) => void) => void;
	showJob: (id: string) => Promise<void>;
	look: (input: object) => Promise<string | undefined>;
	options: () => Promise<{
		hasShortcut: boolean;
		hasReviseShortcut: boolean;
		task?: string;
		retryText?: string;
		recent?: string[];
		result?: string;
		recap?: string;
		continuingJobs?: boolean;
		report?: MacReport;
		previousWindow?: string;
		cloud: boolean;
		needsSignIn: boolean;
		models: string[];
		offer?: ModelOffer;
		resource: string;
		model: string;
		teach: boolean;
		routineWindow: boolean;
		slower: boolean;
		browser: string;
		editor: string;
		choices: { browser: string[]; editor: string[] };
		/** This Mac recognizes speech without another program. */
		hears: boolean;
		speak: boolean;
		deviceControl: boolean;
		/** The live voice also hears what this Mac plays. */
		sound: boolean;
		/** Keys and names of what stays out of the picture. */
		hidden?: [string, string][];
		/** Empty with a single display. The main one has no id. */
		displays?: { id?: number; name: string; chosen: boolean }[];
		pickWindow?: boolean;
		previousApp?: string;
		app?: string;
	}>;
	connect: (
		sdp: string | null,
		model?: string,
		automatic?: boolean,
	) => Promise<{
		sdp?: string;
		error?: string;
		onDevice?: boolean;
		apps?: string[];
		live?: boolean;
	}>;
	live: (sdp: string) => Promise<{ sdp?: string; error?: string }>;
	disconnect: () => Promise<void>;
	liveEnded: (cb: (reason: string, message: string) => void) => void;
	/** Starts or ends hearing what this Mac plays. */
	hear: (on: boolean) => Promise<boolean>;
	/** Without a part it ended by itself. */
	sound: (cb: (part?: Uint8Array) => void) => void;
	/** After speech, the first reply of a task may still arrive. */
	cancelActions: (
		speech: boolean,
		cancelledRevision?: number,
	) => Promise<number>;
	/** Whether the first reply for this task declared a lesson, if one came. */
	declared: (taskId: string) => Promise<boolean | undefined>;
	finder: (action: string, revision: number) => Promise<string>;
	end: (message: string, recap?: string, report?: MacReport) => Promise<void>;
	stop: () => void;
};

/** No model on this Mac reads pictures. Who could download one? */
export interface ModelOffer {
	from: "ollama" | "lmstudio" | "nobody";
	name: string;
	size: string;
}

const setup = document.getElementById("setup")!;
const german = navigator.language.split("-")[0] === "de";
function wording(en: string, de: string) {
	return german ? de : en;
}
/** Messages stay English inside; only what goes on screen is translated. */
const onScreen = (text: string) => {
	if (!german) return unmarked(text);
	if (text.startsWith(`${stoppedByPerson}\n`))
		return `${inGerman(stoppedByPerson)}${text.slice(stoppedByPerson.length)}`;
	return inGerman(text);
};
const shownStep = (step: string) => (german ? stepInGerman(step) : step);
const withoutMark = (result: string) =>
	onScreen(result).replace(/^(done|blocked):\s*/, "");
if (german) {
	setup.lang = "de";
	document.querySelector<HTMLInputElement>("#resource")!.placeholder =
		"Name aus Azure AI Foundry";
	document
		.getElementById("prompt")!
		.setAttribute(
			"aria-label",
			"Aufgabe für den Mac. Eingabetaste sendet, Umschalt+Eingabetaste fügt eine neue Zeile ein.",
		);
	for (const node of document.querySelectorAll<HTMLElement>("[data-de]")) {
		node.lang = "de";
		node.textContent = node.dataset.de!;
	}
	document
		.getElementById("hide")!
		.setAttribute("aria-label", "App oder Fenster ausblenden");
	for (const [id, attribute, text] of [
		["mute", "title", "Mikrofon stummschalten"],
		["mute", "aria-label", "Mikrofon stummschalten"],
		["stop", "title", "Freigabe beenden"],
		["stop", "aria-label", "Freigabe beenden"],
		["handoff", "aria-label", "Entwurf für den Chat"],
		["offerBar", "aria-label", "Download"],
	] as const)
		document.getElementById(id)!.setAttribute(attribute, text);
}
const label = document.getElementById("label")!;
const caption = document.getElementById("caption")!;
let clarification = "";
const openJob = document.querySelector<HTMLButtonElement>("#open-job")!;
let shownJob: string | undefined;
/** Offers to open this job in Tedix, or takes the offer away. */
function offerJob(id?: string) {
	shownJob = id;
	openJob.hidden = !id;
}
openJob.onclick = () => shownJob && void macVoice.showJob(shownJob);
function state(name: "listening" | "thinking" | "acting" | "needs-you") {
	document.body.dataset.state = name;
}
function stateIsWorking() {
	const current = document.body.dataset.state;
	return !!current && current !== "listening";
}
/** Keep the question above transient captions from the still-running task. */
function showCaption(text: string) {
	caption.textContent =
		clarification && text !== clarification
			? [clarification, text].filter(Boolean).join("\n")
			: text;
}
function forgetClarification() {
	if (!clarification) return;
	clarification = "";
	showCaption("");
}
function clearCaption() {
	delete caption.dataset.finished;
	showCaption("");
	offerJob();
}
caption.addEventListener("animationend", (event) => {
	if (event.animationName === "dismissCaption" && caption.dataset.finished)
		clearCaption();
});
/** Tells the window how tall it has to be. Setup scrolls if that is too tall. */
function fit() {
	if (correction.hidden && (!review.hidden || !lesson.hidden)) return;
	const pixels = setup.hidden
		? document.body.offsetHeight + 16
		: setup.offsetTop +
			setup.offsetHeight +
			setup.scrollHeight -
			setup.clientHeight +
			8;
	const width = capsuleWidth();
	if (width) macVoice.height(pixels, width);
	else macVoice.height(pixels);
}
/** The window width of the idle personal composer; undefined for other views. */
function capsuleWidth() {
	const home = document.getElementById("home")!;
	const prompt = document.querySelector<HTMLTextAreaElement>("#prompt")!;
	if (
		document.body.dataset.state ||
		setup.hidden ||
		home.hidden ||
		prompt.hidden ||
		!home.classList.contains("ready")
	)
		return;
	// A result or the opened details need room to be read.
	if (
		document.body.classList.contains("expanded") ||
		!document.getElementById("last-result")!.hidden
	)
		return 450;
	const measure = document.getElementById("measure")!;
	measure.textContent =
		prompt.value.split("\n").sort((a, b) => b.length - a.length)[0] ?? "";
	// The one button, the padding around the text and the window's margins,
	// with room for the caret. The widest capsule is 430 points.
	return Math.min(450, Math.max(260, (measure.offsetWidth || 0) + 84));
}
const sizes = new ResizeObserver(fit);
for (const part of [document.body, ...setup.children]) sizes.observe(part);

const mute = document.querySelector<HTMLButtonElement>("#mute")!;
const review = document.getElementById("review")!;
const mutedStatus = wording(
	"Muted · Screen shared",
	"Stummgeschaltet · Bildschirm geteilt",
);
// null means the review expired; false is an explicit denial or interruption.
type ReviewAnswer = "once" | "task" | false | null;
let decide: ((allow: ReviewAnswer) => void) | undefined;
function ask(
	ticket: string,
	description: string,
	task: string,
	app?: string,
	reason?: string,
	offer: "task" | "once" = "once",
) {
	document.getElementById("intent")!.textContent = task;
	// One approval for the task in its window, or one for a single step
	// that sends, removes, replaces or leaves the window.
	const whole = offer === "task" && !!app;
	document.getElementById("task")!.hidden = !whole;
	document.getElementById("allow")!.hidden = whole;
	document.getElementById("scope")!.textContent = whole
		? wording(
				`Allow task lets Tedix work on this request in this ${app} window until it is done or you press Stop. It still asks before it sends, deletes, replaces or pays, and before it leaves this window.`,
				`Mit „Aufgabe erlauben“ arbeitet Tedix in diesem Fenster von ${app} an der Anfrage, bis sie erledigt ist oder du Stopp drückst. Vor dem Senden, Löschen, Ersetzen, Bezahlen und vor dem Verlassen des Fensters fragt es trotzdem.`,
			)
		: onScreen(reason ?? "");
	document.getElementById("description")!.textContent = shownStep(description);
	review.hidden = false;
	return new Promise<ReviewAnswer>((resolve) => {
		const timer = setTimeout(() => {
			void macVoice.drop(ticket, true).catch(() => {});
			decide?.(null);
		}, 30000);
		decide = (allowed) => {
			clearTimeout(timer);
			decide = undefined;
			review.hidden = true;
			resolve(allowed);
		};
	});
}
document.getElementById("task")!.onclick = () => decide?.("task");
document.getElementById("allow")!.onclick = () => decide?.("once");
document.getElementById("deny")!.onclick = () => decide?.(false);
let resetSpeech: (() => void) | undefined;
mute.onclick = () => {
	if (!session.muted) session.endSentence();
	if (session.stopped) return;
	session.muted = !session.muted;
	const muted = session.muted;
	for (const stream of streams)
		for (const track of stream.getAudioTracks()) track.enabled = !session.muted;
	mute.setAttribute("aria-pressed", String(session.muted));
	mute.title = session.muted
		? wording("Unmute microphone", "Mikrofon einschalten")
		: wording("Mute microphone", "Mikrofon stummschalten");
	mute.setAttribute("aria-label", mute.title);
	label.textContent = session.muted
		? mutedStatus
		: onScreen("Listening · Screen shared");
	state(session.muted ? "needs-you" : "listening");
	hearMac(!session.muted);
	if (session.muted) {
		resetSpeech?.();
		clearCaption();
		document.body.style.setProperty("--level", "0");
		// Before the task is set aside with them.
		if (giveUpPendingJobs()) tell(pendingJobCancelled);
		void interrupt("mute");
	}
};
const run = document.querySelector<HTMLButtonElement>("#run")!;
const prompt = document.querySelector<HTMLTextAreaElement>("#prompt")!;
const recentBox = document.getElementById("recent")!;
let recent: string[] = [];
/** Run again is the same start as typing the request and choosing Run text. */
function listRecent(allowed: boolean, changed: () => void) {
	const fill = (text: string) => {
		prompt.value = text;
		changed();
	};
	showRecent(recentBox, recent, wording, {
		blocked: !allowed,
		run: (text) => {
			fill(text);
			void share(text);
		},
		edit: (text) => {
			fill(text);
			void macVoice
				.focusPrompt()
				.catch(() => {})
				.then(() => prompt.focus());
		},
		clear: () => {
			recent = [];
			listRecent(allowed, changed);
			void macVoice.clearRecent().catch(() => {});
		},
	});
}
prompt.addEventListener("pointerdown", (event) => {
	if (
		!event.isTrusted ||
		event.button !== 0 ||
		prompt.readOnly ||
		prompt.disabled
	)
		return;
	void macVoice.focusPrompt().catch(() => {});
});
prompt.addEventListener("keydown", (event) => {
	// A read-only field holds another program's request: only its button runs it.
	// Return during composition confirms a Japanese, Chinese or Korean word.
	if (
		event.key !== "Enter" ||
		event.shiftKey ||
		event.isComposing ||
		prompt.readOnly
	)
		return;
	event.preventDefault();
	// Does nothing while Run is off: an empty field or a running task.
	run.click();
});

let cloud = false;
const model = document.querySelector<HTMLSelectElement>("#model")!;
const background = document.querySelector<HTMLInputElement>("#background")!;
const capture = document.querySelector<HTMLSelectElement>("#capture")!;
const resource = document.querySelector<HTMLInputElement>("#resource")!;
const teach = document.querySelector<HTMLInputElement>("#teach")!;
const routineWindow =
	document.querySelector<HTMLInputElement>("#routineWindow")!;
const slower = document.querySelector<HTMLInputElement>("#slower")!;
const browser = document.querySelector<HTMLSelectElement>("#browser")!;
const editor = document.querySelector<HTMLSelectElement>("#editor")!;
const aloud = document.querySelector<HTMLInputElement>("#speak")!;
const sound = document.querySelector<HTMLInputElement>("#sound")!;
let hears = false;
let mixed: ReturnType<typeof withSound> | undefined;
/** The live session is hearing what this Mac plays. */
let hearing = false;
/** The latest start was answered: parts of an earlier one have all arrived. */
let heardAnew = false;
let hearingTurn = 0;
let hearingEnds: ReturnType<typeof setTimeout> | undefined;
/** A film must not keep the live session open after the person has left. */
const HEARING_MS = 2 * 60_000;
/** What the live session writes down later than this was not said by a person. */
const SPOKE_MS = 3_000;
/** Goes on for a while after each request, and only in a live session. */
function hearMac(on: boolean) {
	clearTimeout(hearingEnds);
	const wanted =
		on && !!mixed && !!connection && !session.muted && !session.stopped;
	if (wanted) hearingEnds = setTimeout(() => hearMac(false), HEARING_MS);
	if (wanted === hearing) return;
	hearing = wanted;
	heardAnew = false;
	const turn = ++hearingTurn;
	if (!wanted) mixed?.cut();
	document.getElementById("sound-on")!.hidden = !hearing;
	void macVoice
		.hear(hearing)
		.catch(() => false)
		.then((hears) => {
			if (turn !== hearingTurn || !wanted) return;
			if (hears) heardAnew = true;
			else hearMac(false);
		});
}
macVoice.sound((part) => {
	if (!part) {
		hearMac(false);
		const note = document.getElementById("sound-note")!;
		note.textContent = wording(
			"The sound stopped. Check in System Settings that Tedix may record the screen and system audio.",
			"Der Ton ist weg. Prüfe in den Systemeinstellungen, ob Tedix Bildschirm und Systemaudio aufnehmen darf.",
		);
		note.hidden = false;
	} else if (heardAnew) mixed?.play(part);
});
let spokenLanguage = navigator.language;
let speaking = false;
/**
 * Reads an answer with a voice of this Mac. The microphone would hear it as
 * the next request, so listening waits until it ends.
 */
function sayAloud(text: string) {
	if (!aloud.checked || connection || session.stopped || session.muted || !text)
		return;
	const said = new SpeechSynthesisUtterance(text.slice(0, 400));
	const [language] = spokenLanguage.split("-", 1);
	const voices = speechSynthesis
		.getVoices()
		.filter((voice) => voice.localService && voice.lang.startsWith(language!));
	// Never a voice from the network.
	const voice = voices.find((one) => one.default) ?? voices[0];
	if (!voice) return;
	said.voice = voice;
	said.lang = voice.lang;
	said.onstart = () => {
		speaking = true;
	};
	said.onend = said.onerror = () => {
		speaking = false;
	};
	speechSynthesis.cancel();
	speechSynthesis.speak(said);
}
function hush() {
	speechSynthesis.cancel();
	speaking = false;
}
const lesson = document.getElementById("lesson")!;
const draw = document.getElementById("draw")!;
const handoff = document.querySelector<HTMLTextAreaElement>("#handoff")!;
let previousApp: string | undefined;
/** A program's request asks before it acts, also where the person's don't. */
const acts = () => macVoice.acts && !agent;
let agent = false,
	inking = false,
	goal = "",
	answer = "";
let cleanup: (() => void) | undefined, nextStep: (() => void) | undefined;
let requestNextStep: (() => void) | undefined;
let panelInFront = false;
let guideInterruptedAt = -Infinity;
macVoice.guideFocus((inFront) => {
	panelInFront = inFront;
	guideInterruptedAt = performance.now();
});
function setInk(enabled: boolean) {
	inking = enabled;
	guideInterruptedAt = performance.now();
	draw.textContent = onScreen(inking ? "Clear drawing" : "Draw");
	return macVoice.ink(inking);
}
draw.onclick = () => void setInk(!inking);
document.getElementById("next")!.onclick = () => requestNextStep?.();
const erase = document.getElementById("erase-drawings")!;
erase.onclick = () => void macVoice.eraseDrawings();
macVoice.drawings((count) => {
	erase.hidden = !count;
});
document.getElementById("draft")!.onclick = async () => {
	if (!(await macVoice.draft(handoff.value)))
		statusMessage.textContent = onScreen(
			"Could not fill chat. Copy this draft into a new conversation.",
		);
};
const runList = document.getElementById("did")!;
const settings = document.getElementById("settings")!;
const tour = document.querySelector<HTMLButtonElement>("#tour")!;
tour.onclick = () => void macVoice.tour();
let checkingScreen = false;
const home = document.getElementById("home")!;
const hint = document.getElementById("hint")!;
const modelError = document.getElementById("model-error")!;
const customize = document.querySelector<HTMLButtonElement>("#customize")!;
const save = document.querySelector<HTMLButtonElement>("#save")!;
const offerBox = document.getElementById("offer")!;
const offerText = document.getElementById("offerText")!;
const offerButton = document.querySelector<HTMLButtonElement>("#offerGo")!;
const offerBar = document.querySelector<HTMLProgressElement>("#offerBar")!;
let downloading = false;
/** Says how to get a model that reads pictures while there is none. */
function offerModel(offer?: ModelOffer) {
	offerBox.hidden = !offer;
	offerBar.hidden = true;
	if (!offer) return;
	const { from, name, size } = offer;
	offerText.textContent = {
		ollama: wording(
			`Control Mac needs a local model that can read images. Download ${name} (${size}) in Ollama to continue.`,
			`Control Mac braucht ein lokales Modell, das Bilder lesen kann. Lade dafür ${name} (${size}) in Ollama herunter.`,
		),
		lmstudio: wording(
			`Control Mac needs a local model that can read images. Download ${name} in LM Studio, then return to Control Mac.`,
			`Control Mac braucht ein lokales Modell, das Bilder lesen kann. Lade ${name} in LM Studio herunter und kehre dann zu Control Mac zurück.`,
		),
		nobody: wording(
			`To work without internet, Control Mac needs Ollama, a free app that runs models on your Mac. Install and open it, then come back to download ${name} (${size}).`,
			`Installiere und öffne die kostenlose App Ollama, um offline zu arbeiten. Lade anschließend hier ${name} herunter (${size}).`,
		),
	}[from];
	offerButton.hidden = from === "lmstudio";
	offerButton.textContent =
		from === "ollama"
			? wording("Download", "Herunterladen")
			: wording("Get Ollama", "Ollama holen");
	offerButton.onclick = () =>
		from === "ollama" ? void download(offer) : void macVoice.getOllama();
}
async function download(offer: ModelOffer) {
	downloading = true;
	offerBar.value = 0;
	offerBar.hidden = false;
	offerText.textContent = wording(
		`Downloading ${offer.name} · 0 % of ${offer.size}. Keep Control Mac open.`,
		`${offer.name} wird geladen · 0 % von ${offer.size}. Lass Control Mac geöffnet.`,
	);
	offerButton.textContent = wording("Cancel", "Abbrechen");
	offerButton.onclick = () => void macVoice.cancelDownload();
	const result = await macVoice.download().catch(() => "Try again.");
	downloading = false;
	offerModel(offer);
	if (result === "cancelled") return;
	if (result !== "done") {
		offerText.textContent = onScreen(
			`The download did not finish. ${result ?? "Try again."}`,
		);
		return;
	}
	await findModels();
	hint.textContent = model.value
		? wording(`${offer.name} is ready.`, `${offer.name} ist bereit.`)
		: "";
}
macVoice.downloading((part) => {
	if (!downloading) return;
	offerBar.value = part;
	offerText.textContent = offerText.textContent!.replace(
		/\d+ %/,
		`${Math.round(part * 100)} %`,
	);
});
/** Looks again after the person installed an app or a model. */
async function findModels() {
	const { models, offer } = await macVoice.findModels();
	offerModel(offer);
	if (!models.length) return;
	for (const id of models)
		if (![...model.options].some((one) => one.value === id))
			model.add(new Option(id, id));
	model.value ||= models[0]!;
	hint.textContent = "";
	await access(false);
}
addEventListener("focus", () => {
	if (!offerBox.hidden && !downloading) void findModels().catch(() => {});
});
function clearModelError() {
	modelError.textContent = "";
}
model.addEventListener("change", clearModelError);
resource.addEventListener("input", clearModelError);

function revealModelError() {
	let field: HTMLInputElement | HTMLSelectElement = model;
	if (model.value) {
		modelError.textContent = wording(
			"Start your local model and reopen Control Mac, or choose another model.",
			"Starte dein lokales Modell und öffne Control Mac erneut oder wähle ein anderes Modell.",
		);
	} else if (model.options.length > 1 && !resource.value.trim()) {
		modelError.textContent = wording(
			"Choose a local vision model or enter your Azure resource name.",
			"Wähle ein lokales Modell mit Bilderkennung oder gib deinen Azure-Ressourcennamen ein.",
		);
	} else {
		field = resource;
		modelError.textContent = resource.value.trim()
			? wording(
					"Enter your Azure resource name using lowercase letters, numbers, or hyphens.",
					"Gib deinen Azure-Ressourcennamen mit Kleinbuchstaben, Zahlen oder Bindestrichen ein.",
				)
			: wording(
					"No local vision model is available. Start one or enter your Azure resource name.",
					"Kein lokales Modell mit Bilderkennung ist verfügbar. Starte eines oder gib deinen Azure-Ressourcennamen ein.",
				);
	}
	if (field === model) model.before(modelError);
	else resource.parentElement!.prepend(modelError);
	field.focus({ preventScroll: true });
	modelError.scrollIntoView({ block: "start" });
}

function configure() {
	home.hidden =
		statusMessage.hidden =
		document.getElementById("scopeChoice")!.hidden =
			true;
	settings.hidden = false;
	if (hide.size)
		document.querySelector<HTMLDetailsElement>("#hiding")!.open = true;
	void listHideable();
	hint.textContent = "";
	clearModelError();
	screenSettings.hidden = true;
	capture.focus();
	setup.scrollTop = 0;
}
customize.onclick = configure;
save.onclick = async () => {
	setup.scrollTop = 0;
	hint.textContent = "";
	clearModelError();
	if (capture.disabled || capture.value === "pick") {
		hint.textContent = wording(
			"Select a window or display.",
			"Wähle ein Fenster oder einen Bildschirm.",
		);
		return;
	}
	save.disabled = true;
	const saveError = wording(
		"Could not save your settings.",
		"Die Einstellungen konnten nicht gespeichert werden.",
	);
	try {
		if (
			!(await macVoice.save({
				model: model.value,
				resource: resource.value.trim(),
				teach: teach.checked,
				routineWindow: routineWindow.checked,
				slower: slower.checked,
				browser: browser.value,
				editor: editor.value,
				speak: aloud.checked,
				sound: sound.checked,
				display: sharedWindow() ? "window" : sharedDisplay(),
				hide: [...hide.keys()],
			}))
		) {
			if (cloud) hint.textContent = saveError;
			else revealModelError();
			return;
		}
		settings.hidden = true;
		home.hidden = statusMessage.hidden = false;
		document.getElementById("scopeChoice")!.hidden =
			!document.getElementById("scopeName")!.textContent;
		await access(false);
	} catch {
		hint.textContent = saveError;
	} finally {
		save.disabled = false;
	}
};
const hide = new Map<string, string>();
const hidePicker = document.querySelector<HTMLSelectElement>("#hide")!;
function showHidden() {
	document.getElementById("kept")!.replaceChildren(
		...[...hide].map(([key, name]) => {
			const button = document.createElement("button");
			button.textContent = `${name} ✕`;
			button.setAttribute(
				"aria-label",
				wording(
					`Show ${name} in the picture again`,
					`${name} wieder einblenden`,
				),
			);
			button.onclick = () => {
				hide.delete(key);
				showHidden();
			};
			return button;
		}),
	);
	for (const option of [...hidePicker.options].slice(1))
		option.hidden = hide.has(option.value);
}
hidePicker.onchange = () => {
	const [chosen] = hidePicker.selectedOptions;
	if (chosen?.value) hide.set(chosen.value, chosen.textContent!);
	hidePicker.value = "";
	showHidden();
};
async function listHideable() {
	const found = await macVoice.hideable().catch(() => []);
	for (const option of [...hidePicker.options].slice(1)) option.remove();
	for (const [key, name] of found) hidePicker.add(new Option(name, key));
	showHidden();
}
/** Displays have values of their own, so that a window id is a window. */
const DISPLAY = "display:";
const sharedWindow = () =>
	capture.value.startsWith(DISPLAY) ? "" : capture.value;
const sharedDisplay = () =>
	capture.value.startsWith(DISPLAY)
		? Number(capture.value.slice(DISPLAY.length))
		: undefined;
function updateBackground() {
	// A single shared window shows nothing else anyway.
	document.getElementById("hiding")!.hidden = !!sharedWindow();
	const available =
		!!sharedWindow() && capture.value !== "pick" && !teach.checked;
	background.parentElement!.hidden = !available;
	if (!available) background.checked = false;
}
const screenSettings =
	document.querySelector<HTMLButtonElement>("#screen-settings")!;
screenSettings.onclick = () => void macVoice.screenSettings().catch(() => {});
const screenSetup = document.querySelector<HTMLButtonElement>("#screen-setup")!;
/** What to do after macOS refused, with the button for it below `place`. */
async function screenRefusal(place: HTMLElement) {
	if (!(await macVoice.screenRefused())) return;
	place.after(screenSettings);
	screenSettings.hidden = false;
	const name = macVoice.desktopName;
	return wording(
		`Allow Screen Recording for ${name} in System Settings, then reopen ${name}.`,
		`Erlaube ${name} die Bildschirmaufnahme in den Systemeinstellungen und öffne ${name} dann erneut.`,
	);
}
background.onchange = () => void access(false);
capture.onchange = () => {
	if (capture.value === "refresh") capture.value = "pick";
	void chooseCapture();
};
async function chooseCapture(previousWindow?: string) {
	background.checked = false;
	screenSettings.hidden = screenSetup.hidden = true;
	updateBackground();
	if (capture.value !== "pick") {
		void access(false);
		hint.textContent = "";
		return;
	}
	capture.disabled = true;
	try {
		const options = await macVoice.windows();
		for (const option of [...capture.options])
			if (option.value && !option.value.startsWith(DISPLAY)) option.remove();
		const prompt = new Option(
			wording("Choose a window…", "Fenster auswählen…"),
			"pick",
		);
		prompt.disabled = true;
		capture.add(prompt);
		capture.add(
			new Option(
				wording("Refresh window list…", "Fensterliste aktualisieren…"),
				"refresh",
			),
		);
		for (const [id, title] of options) capture.add(new Option(title, id));
		if (
			previousWindow &&
			options.some(([id, , same]) => same && id === previousWindow)
		) {
			capture.value = previousWindow;
			capture.disabled = false;
			updateBackground();
			return access(false);
		}
		capture.value = "pick";
		hint.textContent = options.length
			? wording("Choose a window to share.", "Wähle ein Fenster zum Teilen.")
			: ((await screenRefusal(hint)) ??
				wording("No windows available.", "Keine Fenster verfügbar."));
	} catch {
		hint.textContent =
			(await screenRefusal(hint).catch(() => undefined)) ??
			wording(
				"Could not list windows. Reopen Control Mac and try again.",
				"Die Fenster konnten nicht geladen werden. Öffne Control Mac erneut.",
			);
	} finally {
		capture.disabled = false;
	}
}
let activeFrames: ReturnType<typeof screenFrames> | undefined;
let stopScreenWait: (() => void) | undefined;
const continueButton = document.querySelector<HTMLButtonElement>("#continue")!;
function dismissPause() {
	session.dismissPause();
	continueButton.hidden = true;
}
async function continuePaused(manual: boolean) {
	const result = await session.resume(
		() => correctionEdit?.promise,
		(version) => macVoice.continueTask(version, manual),
	);
	if (result === "resumed") {
		continueButton.hidden = true;
		const waiting = running ?? parked;
		if (waiting) waiting.held = false;
		// No run is there to take up the pause of a task behind words.
		if (waiting?.waits) {
			dismissPause();
			state("thinking");
			label.textContent = wording("Listening", "Hört zu");
		}
	} else if (result === "held" && manual)
		label.textContent = wording(
			"Still paused · Bring the task's window to the front, then select Continue.",
			"Weiter pausiert · Hole das Fenster der Aufgabe nach vorne und wähle „Fortsetzen“.",
		);
}
continueButton.onclick = () => void continuePaused(true);
macVoice.takeover((v, reason) => {
	const takeover = session.takeover(v, reason);
	if (takeover.type !== "paused") {
		if (takeover.type === "stop") stopRequest();
		else if (takeover.type === "unavailable")
			finish(
				wording(
					"Stopped · Input Monitoring unavailable",
					"Gestoppt · Eingabeüberwachung nicht verfügbar",
				),
				true,
			);
		else if (takeover.type === "expired")
			finish(
				wording("Stopped · Pause timed out", "Gestoppt · Pause abgelaufen"),
				true,
			);
		else if (takeover.type === "quiet") void continuePaused(false);
		return;
	}
	if (takeover.newRevision) traceEvent("takeover");
	// Without a reason the takeover ended the task. Movement alone resumes it.
	const waiting = running ?? parked;
	if (waiting && (takeover.manual || !reason)) waiting.held = true;
	if (speechDraft) speechDraft.active = false;
	activeFrames?.stop();
	stopScreenWait?.();
	nextStep?.();
	decide?.(false);
	continueButton.hidden = !takeover.manual;
	showHold();
});
/** Says why the task is held, and leaves Continue as it is. */
function showHold() {
	state("needs-you");
	label.textContent = continueButton.hidden
		? wording(
				"Paused · You moved the pointer",
				"Pausiert · Du bewegst den Mauszeiger",
			)
		: wording(
				"Paused · Input or target changed. Select Continue.",
				"Pausiert · Eingabe oder Ziel geändert. Wähle „Fortsetzen“.",
			);
}
macVoice.waitingInput(async (move) => {
	const waiting = running ?? parked;
	// Doing the steps of a lesson is what its input is for.
	if (!waiting?.waits || waiting.held || waiting.show || teach.checked) return;
	const version = session.revision;
	if (await macVoice.hold(move, version)) return;
	if (version !== session.revision || (running ?? parked) !== waiting) return;
	waiting.held = true;
	showHold();
});
let actedAt: number | undefined;
macVoice.acted(() => {
	actedAt = performance.now();
});
macVoice.notice((text) => {
	label.textContent = label.title = onScreen(text);
});
const start = document.querySelector<HTMLButtonElement>("#start")!;
const revise = document.querySelector<HTMLButtonElement>("#revise")!;
const correction = document.querySelector<HTMLInputElement>("#correction")!;
const correctionLabel = wording("Type a correction", "Korrektur eingeben");
if (german) revise.lang = correction.lang = "de";
revise.title = correctionLabel;
revise.setAttribute("aria-label", correctionLabel);
correction.setAttribute("aria-label", correctionLabel);
correction.placeholder = wording(
	"Correction · Return to send, Esc to close",
	"Korrektur · Eingabe zum Senden, Esc zum Schließen",
);
let correctionEdit: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let correctionReleaseKey: string | undefined;
// Typed words still being read for a watch or job command. A watch from before
// them waits: they may stop it or take the request's place.
let correcting: { version: number; done: Promise<void> } | undefined;
/** A typed command took a task off the screen, so its first caller ends nothing. */
let correctionHeld = false;
// A correction left unsent when the window lost the keyboard. It belongs to the
// request it was typed for: whatever replaces or ends that request drops it.
let unsentCorrection = "";
let requestAge = 0;
let correctionAge = 0;
function keepCorrection(text: string) {
	unsentCorrection = text.trim() ? text : "";
	const name = unsentCorrection
		? wording("Open unsent correction", "Nicht gesendete Korrektur öffnen")
		: correctionLabel;
	revise.title = name;
	revise.setAttribute("aria-label", name);
	revise.toggleAttribute("data-draft", !!unsentCorrection);
}
function forgetCorrection() {
	requestAge++;
	keepCorrection("");
}
let typedSession = false;
const statusMessage = document.querySelector<HTMLParagraphElement>("#status")!;

let connection: RTCPeerConnection | undefined;
let events: RTCDataChannel | undefined;
let liveDelegation:
	| { id: string; channel: RTCDataChannel | undefined }
	| undefined;
const cancelledTurn = "Cancelled. Wait for a new request.";
const notStarted = "I didn't start that. Say it again if you still want it.";
/** Held words also called off what was watched for: say so. */
const cancelledWatch =
	"Cancelled, and stopped watching. Wait for a new request.";
let sharing = false;
/** macOS 27 gave the Accessibility page in Privacy & Security a new name. */
let deviceControl = false;
const session = macTaskController({
	emit: onTaskEvent,
	words: spokenWords,
	pending: () =>
		!!(running ?? parked ?? teaching ?? unanswered ?? liveDelegation) ||
		// A command's answer is still due, or its request is yet to be planned.
		unheard.size > 0 ||
		!!clarification ||
		hasWatch() ||
		stateIsWorking(),
});
/** A sound is no new turn until it is words, while something waits on one. */
function onSpeech(start: () => void) {
	return () =>
		session.onset(
			start,
			!!(running ?? parked) ||
				// A command's answer is still due, with or without a task behind it.
				unheard.size > 0 ||
				(session.delegated && stateIsWorking()),
		);
}
let advancing = Promise.resolve();
const streams: MediaStream[] = [];
function send(event: object) {
	if (events?.readyState === "open") events.send(JSON.stringify(event));
}

function replyToDelegation(
	id: string,
	channel: RTCDataChannel | undefined,
	content: string,
) {
	if (channel !== events) return;
	send({
		type: "session.thinking.append",
		delegation_id: id,
		content,
	});
}

/** `asked`: the person ended it, so nothing more is told. */
function finish(message?: string, ready = false, asked = false) {
	if (!session.stop()) return;
	if (!asked && giveUpPendingJobs())
		message = [message && onScreen(message), pendingJobCancelled]
			.filter(Boolean)
			.join("\n");
	// A session can end by itself, perhaps before a stop has answered. The
	// ended panel, which may be a fresh page, still tells a failed one.
	const owed = !asked;
	// Ending takes the caption, which may be all that told a refusal.
	if (owed) warnCaptionStops();
	if (owed) void macVoice.keepStops(knownStops(), [...unheard]).catch(() => {});
	running = parked = teaching = unanswered = undefined;
	forgetCorrection();
	correction.hidden = true;
	correction.value = "";
	correctionEdit?.resolve();
	correctionEdit = undefined;
	dismissPause();
	activeFrames?.stop();
	stopPictures?.();
	speechDraft = undefined;
	early = undefined;
	hush();
	forgetClarification();
	clearCaption();
	delete document.body.dataset.state;
	cleanup?.();
	hearMac(false);
	mixed?.close();
	dropWatch();
	stopScreenWait?.();
	nextStep?.();
	if (!owed) stopNote.hidden = true;
	settings.hidden = home.hidden = true;
	statusMessage.hidden = false;
	let report: MacReport | undefined;
	if (!agent && goal) {
		message ??= "Session stopped.";
		if (currentRun) {
			currentRun.endedAt ??= performance.now();
			currentRun.outcome ??= stoppedBy ?? message;
			report = macReport(currentRun);
			showReport(runList, report, wording, german);
		}
		handoff.value = (
			report
				? reportText(report, wording, german)
				: wording("Task: ", "Aufgabe: ") +
					goal +
					wording("\nResult: ", "\nErgebnis: ") +
					onScreen(answer || message)
		).slice(0, 4000);
		document.getElementById("transfer")!.hidden = false;
	}
	for (const stream of streams)
		for (const track of stream.getTracks()) track.stop();
	send({ type: "session.close" });
	connection?.close();

	revise.disabled = true;
	start.disabled = true;
	decide?.(false);
	setup.hidden = false;
	mute.hidden = revise.hidden = true;
	label.textContent = onScreen("Sharing stopped");
	start.hidden = run.hidden = prompt.hidden = model.hidden = true;
	document.getElementById("info")!.hidden = true;
	document.getElementById("scopeChoice")!.hidden = true;
	if (message) {
		statusMessage.textContent = onScreen(message);
		const recap = ready && !agent ? handoff.value : undefined;
		// A fresh page follows with the warnings as sent above: a Dismiss here
		// would not reach it.
		if (recap !== undefined) stopDismiss.disabled = true;
		void macVoice.end(message, recap, report).then(
			() => {
				fit();
				// Without a recap no fresh page follows: this one stays.
				if (owed && recap === undefined) void showLateStops();
			},
			() => {},
		);
	} else macVoice.stop();
}

type PendingTurn = {
	words: string;
	typed: boolean;
	/** Whether they are a job command. Undefined: not said yet. */
	job?: boolean;
	/** A possible follow-on must use the same routing decision when overtaken. */
	classifyingFollowOn?: Promise<boolean>;
	/** Sent already, or given up: no later request sends them. */
	closed?: boolean;
};
/** The task on the screen, paused as soon as the person speaks. */
let running:
	| {
			task: string;
			sent: string[];
			secrets?: string[];
			/** The person does the steps: the planner declared it. */
			show?: boolean;
			/** A takeover holds it: only Continue lets it go on by itself. */
			held?: boolean;
			/** Words took over: whoever reads them decides whether it goes on. */
			waits?: boolean;
			/** Handoff answers still out for words that interrupted this task. */
			commands?: Set<Promise<unknown>>;
			/** The step shown to them last. */
			step?: string;
			/** A lesson that stopped before its end. Only new words go on with it. */
			ended?: boolean;
			/** What the first reply declares. Undefined: none came. */
			declaring?: Promise<boolean | undefined>;
			firstReplyPending?: boolean;
			/** Words held by the first plan or the correction box, until routed. */
			pendingWords?: Map<number, PendingTurn>;
			/** Follow-ons whose preceding words have not been routed yet. */
			deferredNext?: {
				version: number;
				words: string;
				isHandoff?: Promise<boolean>;
			}[];
			/**
			 * What was asked after this and has not started: it goes on in this
			 * task's place, also when other words take the turn that would run it.
			 */
			next?: string;
			/** No reply said what this asks for, so later words come with it. */
			unanswered?: boolean;
	  }
	| undefined;
/**
 * The unfinished lesson. It outlasts `running`, so that words heard during a
 * look at the screen, or after a failed one, never become input. Only Stop,
 * cancel, a typed request or its own end leaves it.
 */
let teaching: typeof running;
/**
 * The task on the screen while words after it are answered, typed or spoken.
 * Words that follow before that answer take it from here.
 */
let parked: typeof running;
/**
 * The last request, if it ended without a first reply. It may have asked to be
 * shown, so the next words are planned with it.
 */
let unanswered: typeof running;
const waitingScreenTask = () => running ?? parked ?? teaching ?? unanswered;
const hearLocalTurn = (words: string) =>
	waitingScreenTask() ? macPendingHeard(words) : macHeard(words);
let tasksRun = 0;
/** The record of the latest task, and steps taken while it was still spoken. */
let currentRun: MacRun | undefined;
const earlySteps: string[] = [];
let stoppedBy: string | undefined;
const speechInterruption =
	"I heard more speech before the previous request finished.";
const pausedTaskCancelled = () =>
	wording(
		"Paused task cancelled · Ask again to go on.",
		"Pausierte Aufgabe abgebrochen · Bitte erneut anfragen.",
	);
const voiceDidNotDelegate = "Live voice didn't send a request to Control Mac. ";
function traceEvent(source: string) {
	void macVoice.timing(source).catch(() => {});
}

function showLiveVoiceReply(text: string, missed: boolean) {
	pauseDraft();
	if (speechDraft) speechDraft.text = "";
	showCaption((missed ? onScreen(voiceDidNotDelegate) : "") + text);
}

function onTaskEvent(event: MacTaskEvent) {
	if (event.type === "voiceReply") return showLiveVoiceReply(event.text, true);
	if (event.type === "spokenStop") return stopRequest();
	if (
		event.type === "spokenCancel" ||
		event.type === "unsureCancel" ||
		event.type === "stopInDoubt" ||
		event.type === "abandonedNote"
	) {
		void interrupt(
			event.type === "spokenCancel" || event.type === "unsureCancel"
				? "spoken-cancel"
				: event.type === "stopInDoubt"
					? "stop-in-doubt"
					: "abandoned-note",
			false,
			event.revision,
		);
		lastTask = undefined;
		// Words in doubt drop the request that waits, and no watch already made.
		const unsure = event.type === "unsureCancel";
		const told = unsure
			? notStarted
			: hasWatch()
				? cancelledWatch
				: cancelledTurn;
		if (unsure) resumeWatch();
		else dropWatch();
		lesson.hidden = true;
		forgetClarification();
		clearCaption();
		showCaption(onScreen(told));
		state(session.muted ? "needs-you" : "listening");
		label.textContent = session.muted
			? mutedStatus
			: onScreen("Cancelled · Listening");
		if (liveDelegation) {
			const { id, channel } = liveDelegation;
			liveDelegation = undefined;
			replyToDelegation(id, channel, told);
		}
		return;
	}
	const { reason, heard } = event;
	traceEvent(
		reason === "noDelegation"
			? "live-no-delegation-5s"
			: "live-reply-without-delegation",
	);
	// A reply is shown with the reason in front of it. Without one, say it
	// here, but only for words: a noise asked for nothing.
	if (reason === "noDelegation" && heard)
		showCaption(onScreen(voiceDidNotDelegate) + heard);
}
function interrupt(
	source: string,
	bySpeech = false,
	cancelledRevision?: number,
) {
	if (running || stateIsWorking()) traceEvent(source);
	// Invalidates queued work immediately, before the IPC round trip.
	if (cancelledRevision === undefined) session.interrupt(source);
	continueButton.hidden = true;
	if (source === "typed-correction") forgetClarification();
	if (source === "typed-correction" || cancelledRevision !== undefined)
		teaching = unanswered = undefined;
	else if (
		running &&
		(teach.checked ||
			running.show ||
			// Its first reply may still make it a lesson.
			(source === "mute" && running.declaring))
	)
		teaching = { ...running, ended: source === "mute" };
	if (source === "mute" && teaching) teaching.deferredNext = undefined;
	// Speech may be about something else, and then the task goes on.
	const behind = bySpeech ? (running ?? parked) : undefined;
	if (behind) behind.waits = true;
	if (!bySpeech || stopScreenWait) {
		running = undefined;
		forgetCorrection();
	}
	if (!bySpeech) parked = speechDraft = undefined;
	hush();
	activeFrames?.stop();
	stopScreenWait?.();
	nextStep?.();
	decide?.(false);
	advancing = macVoice
		.cancelActions(bySpeech || source === "mute", cancelledRevision)
		.then(
			() => {},
			() => {
				if (!session.stopped)
					finish("Could not interrupt the task. Sharing stopped.");
			},
		);
	return advancing;
}

let resultsShown = 0;
const monitor = document.createElement("video");
monitor.muted = true;
let previous = Promise.resolve("");
let lastTask: { task: string; sent: string[] } | undefined;
let lastSpokenTask: { task: string; result: string } | undefined;
/** Asks about the picture. The answer is text, never an action. */
const lookAt = (question: string, canvas: HTMLCanvasElement) =>
	macVoice.look({
		task: question,
		width: canvas.width,
		height: canvas.height,
		frame: canvas.toDataURL("image/jpeg", 0.88),
	});
/** News that nobody asked for just now. */
function tell(news: string) {
	// Stays until the next words: the person may be looking elsewhere.
	delete caption.dataset.finished;
	const text = resultCaption(news);
	showCaption(text);
	sayAloud(text);
}
// An earlier task's success doesn't answer the outstanding follow-on.
const resultCaption = (result: string) =>
	clarification && result.startsWith("done:") ? "" : withoutMark(result);
const stopNote = document.getElementById("stop-note")!;
const stopNoteText = stopNote.querySelector("span")!;
const stopDismiss = stopNote.querySelector("button")!;
stopDismiss.onclick = () => {
	stopNote.hidden = true;
	for (const job of stopJobs.values()) {
		job.dismissed = job.refused;
		delete job.line;
	}
};
/**
 * What the stops of this session said of each job, by its ID. The numbers are
 * those of the questions, as an older answer may arrive after a newer one.
 */
const stopJobs = new Map<
	string,
	{
		/** The newest refusal, confirmed stop and dismissed refusal. */
		refused: number;
		stopped: number;
		dismissed: number;
		/** What the warning says of the job. */
		line?: StopOutcome["failed"][number];
		/** A refusal that only the caption told. */
		captionOnly?: StopOutcome["failed"][number];
	}
>();
/** Handoff questions still out, by number. */
const unheard = new Set<number>();
let handoffs = 0;
/**
 * A confirmed stop takes back the job's warning. A refusal is added to it if
 * `warn`: it then has its own line and is not read aloud, so the newer request
 * keeps its answer. Otherwise it only updates a warning already there, or is
 * held in case the session ends by itself.
 */
function noteStops(
	{ asked, failed, stopped, dismissed = [] }: NumberedStops,
	warn = true,
) {
	const about = (id: string) => {
		const job = stopJobs.get(id) ?? { refused: 0, stopped: 0, dismissed: 0 };
		stopJobs.set(id, job);
		return job;
	};
	for (const id of stopped) {
		const job = about(id);
		job.stopped = Math.max(job.stopped, asked);
		if (job.stopped > job.refused) {
			delete job.line;
			delete job.captionOnly;
		}
	}
	// Also the newest refusal, so that dismissing here again keeps it.
	for (const id of dismissed) {
		const job = about(id);
		job.dismissed = Math.max(job.dismissed, asked);
		job.refused = Math.max(job.refused, asked);
	}
	for (const line of failed) {
		const job = about(line.job);
		if (asked <= job.stopped || asked <= job.dismissed) continue;
		if (job.line ? asked > job.refused : warn) {
			// A new warning goes below those already there.
			if (!job.line) {
				stopJobs.delete(line.job);
				stopJobs.set(line.job, job);
			}
			job.line = line;
			delete job.captionOnly;
		} else if (!job.line && asked > job.refused) job.captionOnly = line;
		job.refused = Math.max(job.refused, asked);
	}
	showStops();
}
function warnCaptionStops() {
	for (const job of stopJobs.values()) {
		job.line ??= job.captionOnly;
		delete job.captionOnly;
	}
	showStops();
}
function showStops() {
	const lines = [...stopJobs.values()].flatMap(({ line }) => line ?? []);
	const shown = lines.filter(
		(line, index) =>
			!line.shared ||
			lines.findIndex(({ text }) => text === line.text) === index,
	);
	stopNoteText.textContent = shown.map(({ text }) => onScreen(text)).join("\n");
	// The warning may scroll without a scrollbar: Dismiss says how many it drops.
	stopDismiss.textContent = onScreen(
		shown.length > 1 ? `Dismiss all ${shown.length}` : "Dismiss",
	);
	stopNote.hidden = !lines.length;
}
/** What `noteStops` has heard, for a page that has not. */
const knownStops = (): NumberedStops[] =>
	[...stopJobs].flatMap(([id, { refused, stopped, dismissed, line }]) => [
		...(stopped ? [{ asked: stopped, failed: [], stopped: [id] }] : []),
		// A shown line is newer than a dismissal, or was only in the caption.
		...(line
			? [{ asked: refused, failed: [line], stopped: [] }]
			: dismissed
				? [{ asked: dismissed, failed: [], stopped: [], dismissed: [id] }]
				: []),
	]);
/** Stops of the session that ended by itself. */
async function showLateStops() {
	// A session started on this page from now on has its own stops.
	const shared = sharing;
	const count = await macVoice.lateStops().catch(() => 0);
	// Each is told by its own answer: one still out holds no other back.
	for (let next = 0; next < count; next++)
		void macVoice.unstopped(next).then(
			(outcome) => {
				if (outcome && sharing === shared) noteStops(outcome);
			},
			() => {},
		);
}
macVoice.told((news) => {
	if (session.stopped) return;
	tell(news.text);
	offerJob(news.job);
});
const watchLine = document.getElementById("watch")!;
let watching: { stop: () => void } | undefined;
/** The next task of a watch that saw its thing before the current request ended. */
let watchedFollowUp: (() => void) | undefined;
/** Counts up when the person calls off what was watched for. */
let watches = 0;
/** Tasks of a watch that are now under way. */
let following = 0;
/** What was watched for showed up while the correction box held it. */
let behindBox = 0;
/** Something is still waited for, or its next task has yet to start. */
const hasWatch = () => !!(watching || watchedFollowUp || behindBox);
function dropWatch() {
	watches++;
	watchedFollowUp = undefined;
	watching?.stop();
}
watchLine.querySelector("button")!.onclick = dropWatch;
function resumeWatch() {
	if (running || parked || teaching || unanswered) return;
	const follow = watchedFollowUp;
	watchedFollowUp = undefined;
	follow?.();
}
/**
 * Waits for something on the shared screen. In a conversation the person can
 * go on meanwhile, so this returns once it watches and tells the end later.
 */
async function watchFor(
	{ until, then }: WatchRequest,
	conversing: boolean,
): Promise<string> {
	dropWatch();
	const watch = macWatch({
		until,
		// The clock in the menu bar changes without saying anything.
		glance: () =>
			session.stopped || streams[0]?.getVideoTracks()[0]?.muted
				? undefined
				: glance(
						monitor,
						sharedWindow() ? 0 : 0.035,
						Math.min(monitor.videoWidth, 640),
					),
		picture: capturePicture,
		look: (question, picture) => lookAt(question, picture),
		show: (line) => {
			if (watching !== watch) return;
			watchLine.querySelector("span")!.textContent = onScreen(line);
			watchLine.hidden = false;
		},
	});
	watching = watch;
	const watchRevision = session.revision;
	const asked = watches;
	const ended = watch.ended.then(async (end) => {
		if (watching === watch) {
			watching = undefined;
			watchLine.hidden = true;
		}
		const result = watchResult(end, until);
		const held = !!correctionEdit && end.type === "seen" && asked === watches;
		if (held) behindBox++;
		if (correctionEdit) await correctionEdit.promise;
		if (correcting && watchRevision < correcting.version) await correcting.done;
		if (held) behindBox--;
		if (
			end.type !== "seen" ||
			asked !== watches ||
			session.stopped ||
			session.latestCorrection > watchRevision
		)
			return result;
		if (then === "stop") {
			finish(result + " Sharing stopped.");
			return result;
		}
		if (then === "tell" || session.muted) return result;
		if (conversing) showCaption(onScreen(result));
		const follow = async (version: number) => {
			following++;
			const outcome = await drive(then.task, version).finally(
				() => following--,
			);
			if (
				conversing &&
				!session.stopped &&
				!session.muted &&
				session.revision === version
			) {
				state("listening");
				label.textContent = onScreen("Listening · Screen shared");
			}
			return outcome;
		};
		if (!running && !parked && !teaching && !unanswered)
			return follow(session.revision);
		// A request without a reply may still be a lesson.
		watchedFollowUp = () => {
			if (session.muted || session.latestCorrection > watchRevision) return;
			const version = session.revision;
			void follow(version).then((outcome) => {
				if (!session.current(version) || asked !== watches) return;
				if (typedSession) endTyped(outcome);
				else tell(outcome);
			});
		};
		return result;
	});
	if (!conversing) {
		label.textContent = onScreen("Watching · Screen shared");
		return ended;
	}
	if (!(await watch.begun)) return ended;
	void ended.then((result) => {
		if (session.stopped || session.latestCorrection > watchRevision) return;
		// Only a typed command watches beside a typed task, and may outlast it.
		if (typedSession) endTyped(result);
		else tell(result);
	});
	return "Watching. I'll tell you here.";
}
/** A turn that never reaches the task runner still says how it ended. */
function answered<T extends string | undefined>(
	timing: ReturnType<typeof macTurnTiming>,
	result: T,
) {
	traceEvent("answeredWithoutAction");
	void macVoice
		.timing(timing.report(turnResult(result ?? "", session.stopped, false)))
		.catch(() => {});
	return result;
}
/**
 * A job start held because the request before it got no reply. That one may
 * have asked to be shown, so these words are neither handed over nor planned.
 */
const heldStart =
	"Nothing was handed over. Your last request got no answer, so it may have asked to be shown. Say “never mind” or press Stop, then ask again.";
const heldStartLabel = wording(
	"Sharing · Cancel first",
	"Freigabe aktiv · Erst abbrechen",
);
const clarifyWatch = wording(
	"I’m not watching yet, and I didn’t run that step. Restate it as “Once [condition], then [action]”. Put screen text in quotes.",
	"Ich warte noch nicht und habe den Schritt nicht ausgeführt. Wiederhole ihn als „Sobald [Bedingung], dann [Aktion]“. Setze Bildschirmtext in Anführungszeichen.",
);
async function askHandoff(
	task: string,
	holdStart: boolean,
	waitingTask: typeof running,
	warn: () => boolean,
) {
	const asked = ++handoffs;
	unheard.add(asked);
	const command = macVoice
		.handoff(task, holdStart, asked)
		.catch(() => undefined);
	const commands = waitingTask && (waitingTask.commands ??= new Set());
	commands?.add(command);
	const reply = await command;
	commands?.delete(command);
	unheard.delete(asked);
	// An ended session hears of its stops through `showLateStops`.
	if (reply && "stops" in reply && reply.stops && !session.stopped)
		noteStops({ asked, ...reply.stops }, warn());
	return reply;
}
function pendingCommandReplies(task: typeof running) {
	if (task?.commands?.size) return Promise.all(task.commands);
}
async function drive(
	task: string,
	version: number,
	conversing = false,
	timing = macTurnTiming(),
	refuseAction?: () => never,
	speechHistory?: string,
	paused?: typeof running,
	/**
	 * Typed in the correction box. Words that are no watch or job command take
	 * the request's place: this drops what was asked before them.
	 */
	replace?: () => {
		version: number;
		correctionSteps: string[];
		speechHistory: string;
	},
	/** A task waits behind these words, and what it says takes the caption. */
	waitingTask?: typeof running,
	localCorrection = false,
): Promise<string> {
	/** These words go on with a lesson: nothing they lead to sends input. */
	const taught = !!paused && (teach.checked || !!paused.show);
	if (stopsWatching(task)) {
		if (!hasWatch()) return answered(timing, "Nothing is being watched.");
		dropWatch();
		return answered(timing, "Stopped watching.");
	}
	// Apart from stopping a watch or a job and asking after one, a shortcut would
	// take the new words out of context before the planner can say whether the
	// unanswered request was a lesson.
	const pending = !!paused?.unanswered;
	const intent = watchIntent(task);
	if (intent === "clarify") return answered(timing, clarifyWatch);
	if (intent === "question") {
		const said = await lookAt(
			`Only look at this picture. Do not act. Answer this question from what is visible, in the language it was asked. If the picture does not answer it, say so: ${JSON.stringify(task)}`,
			capturePicture(),
		).catch(() => undefined);
		return answered(
			timing,
			said ||
				wording(
					"I can't tell from this picture.",
					"Das kann ich auf diesem Bild nicht erkennen.",
				),
		);
	}
	const wait = teach.checked || pending ? undefined : intent;
	// A task to do once something shows up would act in the middle of a lesson.
	if (wait && !(taught && typeof wait.then === "object")) {
		if (typeof wait.then === "object") refuseAction?.();
		forgetClarification();
		const ran = tasksRun;
		const answer = await watchFor(wait, conversing);
		// What was watched for may have started a task, which logged itself.
		return tasksRun === ran ? answered(timing, answer) : answer;
	}
	let reply: Awaited<ReturnType<typeof macVoice.handoff>> | undefined;
	if (!refuseAction) {
		const turn = waitingTask?.pendingWords?.get(version);
		if (turn) turn.closed = true;
		reply = await askHandoff(
			task,
			taught || pending,
			waitingTask,
			() =>
				version !== session.revision ||
				!!waitingTask ||
				!!watching ||
				!!watchedFollowUp ||
				following > 0,
		);
		if (reply || version === session.revision)
			waitingTask?.pendingWords?.delete(version);
	}
	const handed = reply && "held" in reply ? undefined : reply;
	// Typed or spoken, a job start in a lesson is only more words of the lesson.
	let typedMuted: { correctionSteps: string[] } | undefined;
	if (reply && "held" in reply) {
		// Muting ends a spoken task, so typed words have to say they are typed.
		if (replace && session.muted)
			typedMuted = { correctionSteps: paused!.sent };
		replace = undefined;
		// Whether the unanswered request was a lesson stays unknown: nothing
		// goes on by itself, and the next words are still read with it.
		if (!taught) paused!.ended = true;
	}
	if (version !== session.revision || session.stopped)
		return handed?.text ?? "Task cancelled.";
	// An answer may arrive out of order. The latest turn owns resuming the
	// task, but must leave it parked while an earlier command is still out.
	const pendingReplies = handed && pendingCommandReplies(waitingTask);
	if (pendingReplies) {
		await pendingReplies;
		if (version !== session.revision || session.stopped) return handed.text;
	}
	offerJob(handed?.job);
	if (handed) return answered(timing, handed.text);
	if (reply && "held" in reply && !taught) return answered(timing, heldStart);
	const relation =
		localCorrection && waitingTask && !waitingTask.ended && !taught && !pending
			? pendingMacTurn(taskOf(waitingTask), task)
			: undefined;
	if (relation === "same") return answered(timing, "");
	if (replace) {
		const next = replace();
		// A lesson they replace no longer holds back a watch or a job.
		if (taught || pending)
			return drive(
				task,
				next.version,
				conversing,
				timing,
				undefined,
				undefined,
				undefined,
				() => next,
			);
		const result = await runTask(task, next.version, timing, next);
		return relation === "unclear" ? replacementResult(result) : result;
	}
	if (paused?.unanswered)
		return runTask(unansweredTask(paused.task, task), version, timing, {
			speechHistory,
			spoken: conversing,
			paused,
			show: taught,
			...typedMuted,
		});
	if (!teach.checked && noteRequest(task) === "visible") {
		refuseAction?.();
		const read = await lookAt(
			summaryPrompt +
				JSON.stringify("Summarize this document in one sentence."),
			capturePicture(),
		).catch(() => "");
		if (
			!read?.startsWith("done:") ||
			version !== session.revision ||
			session.stopped
		)
			return answered(timing, "Could not read the document.");
	}
	const question = suggestQuestion(task);
	if (question) {
		const said = await lookAt(question, capturePicture()).catch(() => "");
		// Undefined: this session only carries out its own task.
		if (said !== undefined)
			return answered(
				timing,
				said || "I can't tell from this picture. Try asking in other words.",
			);
	}
	const about = teach.checked ? undefined : screenQuestion(task);
	if (about) {
		const said = await lookAt(about, capturePicture()).catch(() => undefined);
		if (said?.startsWith("done:")) return answered(timing, said);
	}
	if (refuseAction) {
		if (version !== session.revision || session.stopped || session.muted)
			return "Task cancelled.";
		refuseAction();
	}
	if (version === session.revision) forgetClarification();
	const result = await runTask(
		// The lesson's request stays, whatever these words turn out to mean.
		taught ? lessonTask(taskOf(paused), task) : task,
		version,
		timing,
		{ speechHistory, spoken: conversing, paused, show: taught, ...typedMuted },
	);
	return relation === "unclear" ? replacementResult(result) : result;
}
const replacementNotice = wording(
	"I replaced the previous request. I couldn't apply an order to both requests.",
	"Ich habe die vorige Anfrage ersetzt. Ich konnte beide Anfragen nicht in eine Reihenfolge bringen.",
);
function replacementResult(result: string) {
	return `${replacementNotice} ${wording("Result for the new request only:", "Nur das Ergebnis der neuen Anfrage:")} ${withoutMark(result)}`;
}
const replacementLost = wording(
	"I didn't run your new request or continue the previous task. Please ask again.",
	"Ich habe die neue Anfrage nicht ausgeführt und die vorige Aufgabe nicht fortgesetzt. Bitte frage noch einmal.",
);
const pendingJobNotSent = wording(
	"At least one earlier job command could not be confirmed. Check Work before asking again.",
	"Mindestens ein früherer Job-Befehl konnte nicht bestätigt werden. Prüfe die Aufgaben, bevor du erneut fragst.",
);
const pendingJobCancelled = wording(
	"Job commands still waiting for the first plan were not sent.",
	"Job-Befehle, die noch auf den ersten Plan warteten, wurden nicht gesendet.",
);
const waitingJobs = () =>
	[
		...((running ?? parked ?? teaching ?? unanswered)?.pendingWords?.values() ??
			[]),
	].filter((turn) => !turn.closed && turn.job !== false);
const hasPendingJobs = () => waitingJobs().length > 0;
/** Nobody will send these now. True: there were some, so the person is told. */
function giveUpPendingJobs() {
	const waiting = waitingJobs();
	for (const turn of waiting) turn.closed = true;
	return waiting.length > 0;
}

/** Record the new turn before waiting for the first reply or earlier words. */
function queuePendingTurn(words: string, version: number, typed = false) {
	const intent = watchIntent(words);
	if (intent === "clarify") {
		clarification = clarifyWatch;
		showCaption(clarification);
		return {};
	}
	const paused = running ?? parked ?? teaching ?? unanswered;
	if (!paused) return {};
	const maybeFollowOn = !intent && macTurn(words) === "after";
	if (
		(!intent &&
			!maybeFollowOn &&
			!typed &&
			!paused.ended &&
			spokenPronounAddition(words)) ||
		(typeof intent === "object" && waitsForTaskCompletion(intent))
	) {
		forgetClarification();
		if (typed && paused.ended) return { unavailableFollowOn: true };
		if (paused.pendingWords?.size || paused.deferredNext)
			(paused.deferredNext ??= []).push({ version, words });
		else
			paused.next = followedBy(taskOf(paused), "When that is finished", words);
		return { followOn: true };
	}
	// Speech still waits for the box to close after the plan has answered.
	// Record it now so a later turn can't extend or resume the old request.
	const heldSpeech = !typed && !!correctionEdit;
	if (
		!maybeFollowOn &&
		((!paused.firstReplyPending &&
			!heldSpeech &&
			!(typed && paused.pendingWords?.size)) ||
			paused.show ||
			teach.checked ||
			stopsWatching(words) ||
			intent)
	)
		return {};
	const turn: PendingTurn = { words, typed };
	(paused.pendingWords ??= new Map()).set(version, turn);
	const isHandoff = macVoice.isHandoff(words).then(
		(job) => (turn.job = !!job),
		() => false,
	);
	if (maybeFollowOn) {
		// Reserve its place before asking the job router. Enter or speech can
		// overtake this turn while the classification is out.
		const unavailableFollowOn = typed && paused.ended;
		if (!unavailableFollowOn)
			(paused.deferredNext ??= []).push({ version, words, isHandoff });
		turn.classifyingFollowOn = isHandoff;
		return isHandoff.then((job) => {
			if (job) return {};
			paused.pendingWords?.delete(version);
			if (version === session.revision) forgetClarification();
			return unavailableFollowOn ? { unavailableFollowOn } : { followOn: true };
		});
	}
	return {};
}

/**
 * The task that new words follow. Nothing is planned from them until its first
 * reply has said whether it is a lesson. Undefined: newer input came first.
 */
async function heldTask(
	version: number,
	current: () => boolean,
	followOn?: boolean,
) {
	let paused = running ?? parked ?? teaching ?? unanswered;
	const earlier = [...(paused?.pendingWords ?? [])].filter(
		([revision]) => revision < version,
	);
	let lost: string | undefined;
	let notice: string | undefined;
	let replacedUnclear = false;
	const deferred = (paused?.deferredNext ?? []).filter(
		(step) => step.version <= version,
	);
	if (paused && (earlier.length || deferred.length)) {
		// Newer words that are no command replace the task themselves.
		const latest = paused.pendingWords?.get(version);
		const [[latestKind, ...commands], handoffs] = await Promise.all([
			Promise.all(
				[latest, ...earlier.map(([, turn]) => turn)].map(
					(turn) =>
						!turn ||
						turn.classifyingFollowOn ||
						macVoice.isHandoff(turn.words).catch(() => undefined),
				),
			),
			Promise.all(deferred.map((step) => step.isHandoff)),
		]);
		const shows =
			latestKind || commands.some(Boolean) ? await paused.declaring : undefined;
		// Enter records its words before releasing the editor. Until then an
		// earlier turn must leave queued words for Enter to adopt or replace.
		while (correctionEdit) await correctionEdit.promise;
		if (
			(!current() && !session.sameRequest(version)) ||
			paused !== (running ?? parked ?? teaching ?? unanswered)
		)
			return;
		const task = paused;
		const screenSteps = deferred.filter(
			(step, index) => !handoffs[index] && task.deferredNext?.includes(step),
		);
		const lesson = !!task.show || shows === true || teach.checked;
		let replacement:
			| { version: number; words: string; typed: boolean }
			| undefined;
		const replies: ReturnType<typeof askHandoff>[] = [];
		for (const [index, [revision, turn]] of earlier.entries()) {
			if (!task.pendingWords?.delete(revision)) continue;
			if (!commands[index]) {
				if (turn.classifyingFollowOn) continue;
				// A lesson keeps its request; retain intervening words if a step follows them.
				if (
					latestKind &&
					!task.ended &&
					(!lesson || screenSteps.some((step) => step.version > revision))
				)
					replacement = { version: revision, ...turn };
				continue;
			}
			if (turn.closed) continue;
			// Only the shared job router can recognize these words as a command.
			// Never plan them on screen or start a job from an unanswered lesson.
			replies.push(
				askHandoff(
					turn.words,
					shows !== false || !!task.show || teach.checked,
					task,
					() => true,
				),
			);
		}
		const replacedAt = replacement?.version ?? -1;
		const after = screenSteps.filter((step) => step.version > replacedAt);
		const later = task.deferredNext?.filter((step) => step.version > version);
		task.deferredNext = later?.length ? later : undefined;
		if (replacement) {
			// A spoken correction to a lesson is only more words of the lesson.
			const hasNext = current() && after.length > 0;
			if (hasNext && lesson && !replacement.typed) {
				task.next = lessonTask(taskOf(task), replacement.words);
			} else {
				// The old plan and anything queued before the replacement are obsolete.
				if (running === task) running = undefined;
				if (parked === task) parked = undefined;
				if (teaching === task) teaching = undefined;
				if (unanswered === task) unanswered = undefined;
				if (hasNext && (replacement.typed || shows === false)) {
					replacedUnclear =
						!lesson &&
						pendingMacTurn(taskOf(task), replacement.words) === "unclear";
					paused = {
						task: replacement.words,
						sent: task.sent,
						commands: task.commands,
					};
					parked = paused;
					if (replacement.typed) dropWatch();
				} else {
					lost = replacementLost;
					clearCaption();
					showCaption(lost);
					paused = undefined;
				}
			}
		}
		if (paused) {
			for (const step of after) {
				paused.next = followedBy(
					taskOf(paused),
					"When that is finished",
					step.words,
				);
			}
		}
		if (replies.length && followOn) {
			const settled = await Promise.all(replies);
			if (!current()) return;
			if (settled.some((reply) => !reply || "held" in reply))
				notice = pendingJobNotSent;
		} else {
			for (const reply of replies)
				void reply.then((said) => {
					if ((!said || "held" in said) && current()) tell(pendingJobNotSent);
				});
		}
	}
	if (!current()) return;
	if (paused && !paused.show && paused.declaring) {
		const shows = await paused.declaring;
		while (correctionEdit) await correctionEdit.promise;
		if (!current()) return;
		if (shows) paused.show = true;
		else if (shows === undefined) {
			paused.unanswered = true;
			// Kept through a mute, and it stays until it is answered.
			unanswered = paused;
			if (paused === teaching) teaching = undefined;
		}
		// Kept through a mute in case it was one. It was not.
		else if (paused === teaching) paused = teaching = undefined;
	}
	running = undefined;
	// An ended lesson waits for new words in "teaching" alone.
	parked = paused?.ended ? undefined : paused;
	const taught =
		!!paused && (teach.checked || !!paused.show) ? paused : undefined;
	if (taught) teaching = taught;
	const pending = followOn && pendingCommandReplies(paused);
	if (pending) {
		await pending;
		if (!current()) return;
	}
	return {
		paused,
		taught,
		lost,
		notice,
		replacedUnclear,
	};
}
/** A typed request ends its session, unless a watch or a task still goes on. */
function endTyped(result: string) {
	if (
		clarification ||
		watching ||
		watchedFollowUp ||
		running ||
		parked ||
		following
	)
		tell(result);
	else finish(result, true);
}
/** Room for the new words is kept, however long the request already is. */
function followedBy(task: string, lead: string, words: string) {
	const said = `\n${lead}: ${words.slice(0, 600)}`;
	return task.slice(0, 3000 - said.length) + said;
}
const taskOf = (held: NonNullable<typeof running>) => held.next ?? held.task;
const lessonTask = (task: string, words: string) =>
	followedBy(task, "While being shown the way, they then said", words);
const unansweredTask = (task: string, words: string) =>
	followedBy(task, "That got no reply yet. They then said", words);
function runTask(
	task: string,
	version: number,
	timing = macTurnTiming(),
	{
		speechHistory,
		correctionSteps,
		paused,
		spoken,
		show,
	}: {
		/** The same lesson goes on. */
		show?: boolean;
		speechHistory?: string;
		correctionSteps?: string[];
		paused?: typeof running;
		spoken?: boolean;
	} = {},
) {
	const fromKeyboard = correctionSteps !== undefined;
	// Wait for the old task's done IPC before starting the replacement.
	previous = previous.then(async () => {
		if (correctionEdit) await correctionEdit.promise;
		if (!session.current(version, fromKeyboard)) return "Task cancelled.";
		tasksRun++;
		if (paused?.task !== task) forgetCorrection();
		goal = task;
		answer = "";
		// Read only after the previous dispatch has settled. Carry actions, never grants.
		const sent =
			correctionSteps ??
			[
				...(paused?.sent ?? []),
				...(speechHistory ? [speechHistory] : []),
			].slice(-8);
		const first = Promise.withResolvers<boolean | undefined>();
		// The same task going on may already have had its reply.
		if (paused?.task === task)
			void paused.declaring?.then((shows) => {
				if (shows !== undefined) first.resolve(shows);
			});
		unanswered = undefined;
		// A continued task keeps what it had typed into private fields.
		const own: NonNullable<typeof running> & { secrets: string[] } = {
			task,
			sent,
			secrets: paused?.secrets ?? [],
			show,
			declaring: first.promise,
			firstReplyPending: true,
		};
		void first.promise.then(() => {
			own.firstReplyPending = false;
		});
		running = own;
		parked = undefined;
		const prior =
			spoken && !paused && refersToPriorTurn(task) ? lastSpokenTask : undefined;
		const context = [
			paused &&
				[
					"Interrupted request (context only): " +
						JSON.stringify(paused.task.slice(0, 3000)),
					...paused.sent.slice(-8),
					...(paused.show
						? ["The person was being shown the way, not having it done."]
						: []),
					"Follow only the current request. Check the current screen and do not repeat completed steps unless explicitly requested.",
				].join("\n"),
			prior &&
				"Previous spoken turn, for resolving references only. Follow only the current request and check the current screen before acting. " +
					JSON.stringify(prior),
			speechHistory,
		]
			.filter(Boolean)
			.join("\n");
		lastTask = own;
		const run: MacRun = (currentRun = {
			asked: task,
			steps: earlySteps.splice(0),
			secrets: own.secrets,
			startedAt: performance.now(),
		});
		const progress = {
			lesson: own,
			run,
			taskId: crypto.randomUUID(),
			turns: 0,
			lastDelivery: "",
			typingAdjustments: new Set<string>(),
			sent,
			fromKeyboard,
			declare: first.resolve,
		};
		// Input while words were read holds this run before it starts.
		for (let wait; running === own && (wait = session.pause);) {
			const proceed = await wait.promise;
			if (wait !== session.pause) continue;
			dismissPause();
			if (!proceed) break;
			version = session.revision;
		}
		const firstVersion = version;
		let result = await execute(task, version, timing, progress, false, context);
		// Ended before the planner was asked. Otherwise its answer stands.
		first.resolve(undefined);
		while (
			!session.stopped &&
			(!session.muted || fromKeyboard) &&
			running === own &&
			// Behind words, its next run takes the pause instead.
			!own.waits &&
			session.pause
		) {
			const wait = session.pause;
			const proceed = await wait.promise;
			if (wait !== session.pause) continue;
			dismissPause();
			if (!proceed) break;
			version = session.revision;
			result = await execute(task, version, timing, progress, true);
		}
		for (const adjustment of progress.typingAdjustments) {
			if (!result.includes(adjustment)) result += " " + adjustment;
		}
		void macVoice
			.timing(
				timing.report(
					turnResult(result, session.stopped, session.revision !== version),
				),
			)
			.catch(() => {});
		if (
			spoken &&
			(timing.hasSent() ||
				(version === session.revision && result.startsWith("done:")))
		)
			lastSpokenTask = {
				task: task.slice(0, 400),
				result:
					version === session.revision
						? // The person still hears which words macOS changed.
							(run.secrets.length
								? result.replace(/ ?macOS changed [^\n]*/g, "")
								: result
							).slice(0, 400)
						: "The request was interrupted after sending input. The result was not confirmed.",
			};
		run.endedAt ??= performance.now();
		run.outcome ??= result;
		// Only a finished request that makes sense by itself can be run again.
		// A stopped one may hold private text that no field has shown yet.
		void macVoice
			.remember(
				task,
				result.startsWith("done:") &&
					!correctionSteps &&
					!prior &&
					(!paused || paused.task === task),
				run.secrets,
			)
			.catch(() => {});
		const noReply =
			version === session.revision &&
			!own.show &&
			!result.startsWith("done:") &&
			(await own.declaring) === undefined;
		if (version === session.revision) {
			forgetCorrection();
			answer = result;
			if (noReply) unanswered = { ...own, ended: true, unanswered: true };
			// A lesson that failed or was blocked is not over.
			teaching =
				own.show && !result.startsWith("done:")
					? { ...own, ended: true }
					: undefined;
			if (running === own) running = undefined;
			resumeWatch();
			if (
				version !== firstVersion &&
				!mute.hidden &&
				!session.muted &&
				!session.stopped
			) {
				showCaption(resultCaption(result));
				state("listening");
				label.textContent = wording("Listening", "Hört zu");
			}
		}
		return result;
	});
	return previous;
}
function refuseRoom(
	ready: false | "wrongWindow" | "gone",
	draft?: string,
): never {
	if (ready === "gone")
		throw Error(
			"The window from your last request is closed. Bring the one you mean to the front and ask again.",
		);
	if (draft && !agent && !session.stopped) {
		const resume = document.getElementById("resume")!;
		resume.hidden = false;
		resume.onclick = () => void macVoice.resume(draft).catch(() => {});
		throw Error(
			ready === "wrongWindow"
				? "Bring the shared window to the front, then review your request and select the window again."
				: "Bring the window you mean to the front. Select Review request, then Run text.",
		);
	}
	if (ready === "wrongWindow") {
		throw Error("Bring the shared window to the front before continuing.");
	}
	throw Error(
		"Bring the app you want to control to the front and reopen Control Mac.",
	);
}

/** Asks for the small panel, and notes when the answer arrived. */
const askCompact = async (typed: boolean) => ({
	...(await macVoice.compact(typed)),
	at: performance.now(),
});
/** Makes the panel small, and waits until the picture shows what was behind. */
async function makeRoom(
	draft?: string,
	/** Already asked for while the screen stream was starting. */
	early?: ReturnType<typeof askCompact>,
) {
	const made = await (early ?? askCompact(!!draft));
	const { ready } = made;
	// A selected window still has its own capture. Defer this refusal until
	// the request needs more than the picture.
	if (ready === "wrongWindow") return ready;
	if (ready === "gone") refuseRoom("gone", draft);
	if (!ready) refuseRoom(false, draft);
	if (sharedWindow()) return;
	// The display shows the new size about 140 ms after it was set. The picture
	// must also be newer than the answer, which came after the window checks.
	// The panel is not in the picture, so a still screen may give no new one.
	const since = Math.max(made.at - made.stillMs + 200, made.at);
	await new Promise<void>((resolve) => {
		const late = setTimeout(
			resolve,
			Math.max(0, made.at + 250 - performance.now()),
		);
		const next = (_: number, { captureTime }: VideoFrameCallbackMetadata) => {
			if (captureTime && captureTime < since)
				return void monitor.requestVideoFrameCallback(next);
			clearTimeout(late);
			resolve();
		};
		monitor.requestVideoFrameCallback(next);
	});
}
function captureTimedPicture() {
	const capturedAt = performance.timeOrigin + performance.now();
	const native = document.createElement("canvas");
	native.width = monitor.videoWidth;
	native.height = monitor.videoHeight;
	native.getContext("2d")!.drawImage(monitor, 0, 0);
	return {
		canvas: capturePicture(native),
		capturedAt,
		identity: glance(native, 0, native.width),
	};
}
function capturePicture(source?: HTMLCanvasElement) {
	const width = source?.width ?? monitor.videoWidth;
	const height = source?.height ?? monitor.videoHeight;
	const scale = Math.min(1, 1440 / width, 1200 / height);
	if (source && scale === 1) return source;
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(width * scale);
	canvas.height = Math.round(height * scale);
	canvas
		.getContext("2d")!
		.drawImage(source ?? monitor, 0, 0, canvas.width, canvas.height);
	return canvas;
}
/**
 * Plan from partial words and deliver only in a short pause. New words
 * invalidate the plan even if the recognizer revises the same utterance.
 */
const QUIET_MS = 128;
let loudAt = -Infinity;
const corrections = correctionWindow();
let speechPending = () => true;
type SpeechDraft = {
	text: string;
	tried: string;
	active: boolean;
	sent: string[];
	timing: ReturnType<typeof macTurnTiming>;
};
let speechDraft: SpeechDraft | undefined;
function pauseDraft() {
	if (!speechDraft?.active) return;
	speechDraft.active = false;
	void interrupt("draft-revision", true);
	session.followSpeech();
}
function takeDraft() {
	const draft = speechDraft;
	pauseDraft();
	speechDraft = undefined;
	return draft;
}
/** The microphone's level, many times a second. */
function listenFor(level: number, voiced = true) {
	corrections.observe(level);
	document.body.style.setProperty("--level", String(level));
	// Steady room noise can be loud without standing out of the room.
	if (voiced && level > 0.15) {
		const now = performance.now();
		if (now - loudAt >= QUIET_MS) pauseDraft();
		loudAt = now;
	}
}
function partialSpeech(text: string, apps: readonly string[] = []) {
	// A new sentence on Stable has no approved task. The main process also
	// checks its grant before issuing or accepting a partial-speech ticket.
	text = text.trim();
	if (!acts() || !text || text.length > 2000) return;
	const draft = (speechDraft ??= {
		text: "",
		tried: "",
		active: false,
		sent: [],
		timing: macTurnTiming(),
	});
	if (text !== draft.text) pauseDraft();
	draft.text = text;
	if (
		session.stopped ||
		session.muted ||
		teach.checked ||
		// A correction is planned with what the task already did.
		waitingScreenTask() ||
		(pendingMacCommand(text) &&
			!earlyMacCommand(text, {
				apps,
				preferred: { browser: browser.value, editor: editor.value },
			})) ||
		draft.tried === text ||
		macTurn(text) !== "replace" ||
		stopsWatching(text) ||
		startsWatchRequest(text) ||
		/^(?:please )?(?:read |summari[sz]|(?:put|save|write|add) (?:that|this|the) summary)/i.test(
			text,
		) ||
		noteRequest(text) ||
		suggestQuestion(text) ||
		screenQuestion(text)
	)
		return;
	const version = session.revision;
	draft.tried = text;
	draft.active = true;
	previous = previous.then(async () => {
		if (correctionEdit) await correctionEdit.promise;
		await advancing;
		if (session.stopped || session.muted || version !== session.revision)
			return "Task cancelled.";
		const result = await execute(
			text,
			version,
			draft.timing,
			{
				taskId: crypto.randomUUID(),
				turns: 0,
				lastDelivery: "",
				lesson: {},
			},
			false,
			undefined,
			draft.sent,
		);
		if (!session.stopped && !session.muted && version === session.revision) {
			state("listening");
			label.textContent = wording("Listening", "Hört zu");
		}
		return result;
	});
}
function speechProgress(sent: string[]) {
	return sent.length
		? [
				...sent.slice(-8),
				"These steps already ran during partial speech. Check the screen, keep what still fits the request and do not repeat completed steps.",
			].join("\n")
		: undefined;
}
/** From approving a click until it arrives. */
const CLICK_MS = 180;
/** Less than this is where the click would go anyway. In thousandths. */
const STAYS = 4;
/** Frames around an activation can still show the app that just lost focus. */
const GUIDE_SETTLE_MS = 200;
/**
 * Keeps small pictures from the moment a step is planned, and follows its
 * target through them. A still screen gives no new pictures, so no work.
 */
function motion(frames: ReturnType<typeof screenFrames>) {
	const small = () => glance(monitor, 0, 480);
	// A short word can disappear when a whole display is shrunk to 480 points.
	const detailed = () => glance(monitor, 0, Math.min(monitor.videoWidth, 960));
	const pictures: { picture: Glance; at: number }[] = [];
	const followed = new Map<Follow, (() => boolean) | undefined>();
	let pendingEffect: { picture: Glance; at: number }[] | undefined;
	let effect: ReturnType<typeof firstVisibleChange> | undefined;
	let frame = 0;
	let newest = 0;
	// Sample native pixels only when a repeated target needs them. Keep
	// the latest sample, not a second history of full-sized pictures.
	let identity: Glance | undefined;
	let plannedIdentity: Glance | undefined;
	const currentIdentity = () =>
		(identity ??= glance(monitor, 0, monitor.videoWidth));
	const next: VideoFrameRequestCallback = (now, meta) => {
		frame = monitor.requestVideoFrameCallback(next);
		identity = undefined;
		const picture = small();
		if (!picture) return;
		const at = (newest = meta.captureTime ?? now);
		// Media capture timestamps can lag delivery to this video. Timing
		// measures when the picture is visible here, on the renderer's clock.
		if (pendingEffect || effect) {
			const detail = detailed();
			if (detail) {
				if (pendingEffect) {
					pendingEffect.push({ picture: detail, at: meta.presentationTime });
					if (pendingEffect.length > 240) pendingEffect.shift();
				} else if (effect?.observe(detail, meta.presentationTime)) {
					effect = undefined;
				}
			}
		}
		frames.observe(picture, meta.captureTime ?? meta.presentationTime);
		pictures.push({ picture, at });
		// Longer than any plan takes on a moving screen.
		if (pictures.length > 240) pictures.shift();
		for (const [one, ready] of followed)
			if (!ready || ready()) one.next(picture, at);
	};
	frame = monitor.requestVideoFrameCallback(next);
	return {
		latestFrame: () => newest,
		beforeDispatch(own: Area[], timing: ReturnType<typeof macTurnTiming>) {
			effect = undefined;
			if (timing.hasSent()) return;
			const baseline = detailed();
			const from = performance.now();
			// Dispatch reports when it sent the action. Keep the frames already
			// presented in the meantime so a fast result isn't missed.
			pendingEffect = [];
			return (delivery?: MacDelivery) => {
				const presented = pendingEffect ?? [];
				pendingEffect = undefined;
				if (!delivery) return;
				const newMask = delivery.own ?? [];
				const oldMask = [...own, ...newMask];
				const maskReadyAt =
					(delivery.preparedAt ?? Infinity) - performance.timeOrigin;
				const check = firstVisibleChange(
					delivery.sentAt - performance.timeOrigin,
					baseline,
					delivery.scope,
					(picture, at) => {
						const areas = at >= maskReadyAt ? newMask : oldMask;
						return areas.length ? without(picture, areas) : picture;
					},
					timing.effect,
				);
				timing.explainMissingEffect(check.missing);
				if (delivery.scope === null) return;
				for (const { picture, at } of presented)
					if (at >= from && check.observe(picture, at)) return;
				effect = check;
			};
		},
		/** A plan starts from this picture. */
		planned(detail?: Glance) {
			const picture = small();
			plannedIdentity = detail;
			pictures.length = 0;
			if (picture) pictures.push({ picture, at: performance.now() });
		},
		/** Follows what the planned picture shows there, from then until now. */
		target(place: Place, ours?: Area[], ready?: () => boolean) {
			const [first, ...later] = pictures;
			const one =
				first &&
				follow(
					first.picture,
					place,
					first.at,
					ours,
					plannedIdentity && {
						planned: plannedIdentity,
						current: currentIdentity,
					},
				);
			if (!one) return undefined;
			if (!ready || ready())
				for (const { picture, at } of later) one.next(picture, at);
			followed.set(one, ready);
			return one;
		},
		/** Where it is going. No new picture for a while: it has stopped. */
		heading(one?: Follow): Heading | undefined {
			const course = one?.course();
			if (!course) return undefined;
			const at = performance.timeOrigin + newest;
			return performance.now() - newest > 250
				? { x: course.x, y: course.y, speed: { x: 0, y: 0 }, at }
				: { ...course, at };
		},
		forget(one?: Follow) {
			if (one) followed.delete(one);
		},
		stop: () => monitor.cancelVideoFrameCallback(frame),
	};
}
async function execute(
	task: string,
	version: number,
	timing: ReturnType<typeof macTurnTiming>,
	progress: {
		taskId: string;
		turns: number;
		lastDelivery: string;
		typingAdjustments?: Set<string>;
		/** What the last step did. A pause keeps it for the next run. */
		useless?: boolean;
		verifiedChange?: string;
		sent?: string[];
		fromKeyboard?: boolean;
		run?: MacRun;
		lesson: {
			show?: boolean;
			step?: string;
		};
		/** Takes what the first reply of this run declares. */
		declare?: (shows: Promise<boolean | undefined>) => void;
	},
	resuming = false,
	speechHistory?: string,
	partial?: string[],
) {
	const current = () =>
		session.current(version, progress.fromKeyboard === true);
	let moving: ReturnType<typeof motion> | undefined;
	/** The callout of a shown step is kept on its target until the next plan. */
	let pointing: AbortController | undefined;
	// Include setup so a failed screen observation cannot reject the task
	// queue and end an otherwise healthy voice session.
	try {
		const { taskId } = progress;
		const guard = macGuard();
		let shown = "";
		let repeats = 0;
		let invalid = 0;
		let refused = 0;
		const frames = (activeFrames = screenFrames());
		/** What the model asked to keep an eye on. */
		let kept: { what: string; follow: Follow } | undefined;
		/** Something was done, and what in the picture is ours. */
		let acted: Reaction | undefined;
		let wakeFrame: ReturnType<typeof captureTimedPicture> | undefined;
		moving = motion(frames);
		if (resuming)
			await frames.after(performance.now()).finally(timing.stage("frameWait"));
		let staleProposals = 0;
		let result: string | undefined = resuming
			? progress.lastDelivery
			: undefined;
		/** The result tells of a step that sent nothing. */
		let unsent = false;
		const notSent = (told: string) => {
			result = told;
			unsent = true;
		};
		for (let i = 0; progress.turns < 24 && current(); i++) {
			if (correctionEdit) await correctionEdit.promise;
			if (!current()) break;
			state("thinking");
			label.textContent = onScreen("Working…");
			const frameWait = timing.stage("frameWait");
			const unchanged =
				i &&
				!wakeFrame &&
				(await frames
					.after(
						performance.now() + (acted && slower.checked && !agent ? 750 : 0),
						acted,
					)
					.finally(frameWait));
			if (acted) {
				// A caret or checkmark may be invisible in the next frame.
				// The last step changed nothing that can be seen.
				progress.useless = !progress.verifiedChange && !!unchanged;
				if (progress.useless && result) {
					result += "\nNothing changed in the picture.";
					noVisibleChange(progress.run?.steps ?? earlySteps);
				}
			}
			const changed = !!acted && !unchanged;
			acted = undefined;
			if (!current()) break;
			const captured = timing.stage("capture");
			const picture = wakeFrame ?? captureTimedPicture();
			captured();
			const canvas = picture.canvas;
			wakeFrame = undefined;
			const before = glance(monitor);
			moving.planned(picture.identity);
			const frame0 = frames.planned({ revision: version });
			const now = kept?.follow.place();
			const encoded = timing.stage("encode");
			const frame = canvas.toDataURL("image/jpeg", 0.88);
			encoded();
			const planned = timing.plan();
			const planning = macVoice
				.planStep(
					{
						turn: progress.turns++,
						result,
						unsent,
						changed,
						partial: partial !== undefined,
						progress: partial
							? speechProgress(partial)
							: progress.turns === 1
								? speechHistory
								: undefined,
						taskId,
						task,
						show: teach.checked || !!progress.lesson.show,
						capturedAt: picture.capturedAt,
						by: version === session.liveRevision ? "live" : undefined,
						tracking: kept
							? now
								? `Followed “${kept.what}”. It is now at ${followedPosition(now, !cloud && model.value ? undefined : canvas)}.`
								: `Lost sight of “${kept.what}”.`
							: undefined,
						width: canvas.width,
						height: canvas.height,
						frame,
					},
					version,
				)
				.catch((error) => {
					planned();
					throw error;
				});
			// Words can come before the first reply says whether this is a lesson.
			if (progress.turns === 1 && !partial)
				progress.declare?.(macVoice.declared(taskId).catch(() => undefined));
			const { request, timing: planTiming, show } = await planning;
			// Also when the first reply is no step, such as blocked or wait.
			if (show) progress.lesson.show = true;
			const discardPlan = planned(planTiming);
			result = undefined;
			unsent = false;
			pointing?.abort();
			if (correctionEdit) await correctionEdit.promise;
			// A plan can come back while live speech is taking it back. Wait
			// before showing a card or reporting the plan's answer as well.
			for (
				let hold;
				current() && session.followUpOpen() && (hold = session.waitForStop());
			)
				await hold;
			if (!current()) break;
			if (!request) return "The request was interrupted.";
			if ("guide" in request) {
				progress.lesson.show = true;
				progress.lesson.step = request.guide;
				state("needs-you");
				label.textContent = onScreen("Your turn · I wait until you did it");
				document.getElementById("guide")!.textContent = request.guide;
				lesson.hidden = false;
				inking = false;
				draw.textContent = onScreen("Draw");
				if (request.guide === shown) repeats++;
				else {
					shown = request.guide;
					repeats = 0;
					sayAloud(shown);
					result =
						"Showed the person this step: " +
						shown +
						"\nCheck in the picture whether it is done. If not, return it again with the same text.";
				}
				const atLeast = Math.min(1000 * 2 ** repeats, 30_000);
				const began = performance.now();
				const view = moving;
				const uninterrupted = () =>
					!inking &&
					!panelInFront &&
					(guideInterruptedAt < began ||
						view.latestFrame() >= guideInterruptedAt + GUIDE_SETTLE_MS);
				let targetGone = false;
				let requested = false;
				const target =
					request.place &&
					moving.target(request.place, request.hide, uninterrupted);
				if (target && request.place) {
					const watch = (pointing = new AbortController());
					const follows = moving;
					watch.signal.addEventListener("abort", () => follows.forget(target), {
						once: true,
					});
					let ours = request.hide;
					void keepPointing({
						from: request.place,
						place: () => target.place(),
						doubtful: () => target.doubtful(),
						async move(to) {
							const now = await macVoice.aim(to);
							if (!now || watch.signal.aborted) return;
							// The picture can still show the callout where it was.
							target.cover([...ours, ...now]);
							ours = now;
						},
						gone() {
							if (watch.signal.aborted) return;
							void macVoice.aim();
							targetGone = true;
							label.textContent = onScreen(
								"That moved out of view · Looking again",
							);
							result =
								"What this step pointed at is no longer visible there. Check in the picture whether the step is done. If not, point at where it is now, or at what leads back to it.";
						},
						ready: uninterrupted,
						signal: watch.signal,
					}).catch(() => {});
				}
				await new Promise<void>((resolve) => {
					const waiting = new AbortController();
					requestNextStep = async () => {
						await setInk(false);
						requested = true;
					};
					nextStep = () => {
						requestNextStep = nextStep = undefined;
						pointing?.abort();
						waiting.abort();
						lesson.hidden = true;
						resolve();
					};
					const go = nextStep;
					void waitForStep({
						before,
						glance: () => (uninterrupted() ? glance(monitor) : undefined),
						acted: () => actedAt,
						resetAt: () => guideInterruptedAt,
						advance: () =>
							requested || (targetGone && performance.now() >= began + atLeast),
						windowChanged: sharedWindow()
							? async () => {
									if (!(await macVoice.guideWindowChanged().catch(() => false)))
										return false;
									if (!waiting.signal.aborted)
										result =
											"The shared window changed. Check this step again in the new picture.";
									return true;
								}
							: undefined,
						ignore: request.hide,
						atLeast,
						signal: waiting.signal,
					}).then(() => nextStep === go && go());
				});
				if (correctionEdit) await correctionEdit.promise;
				if (!current()) break;
				await makeRoom();
				continue;
			}
			if ("message" in request) {
				if (shown && /^done:\s*(?:done)?\W*$/i.test(request.message))
					return "done: That was the last step.";
				if (request.message.startsWith("invalid:")) {
					if (invalid++)
						return request.wrongTarget
							? "The pointer was on a different control. I stopped before clicking it."
							: "The model could not say what to do next. Try other words.";
					notSent("Not done, " + request.message.slice(9));
					discardPlan();
					continue;
				}
				if (request.stale) {
					if (staleProposals++ >= 4) {
						traceEvent("screenKeptChanging");
						return "The screen keeps changing. Ask again when it is still.";
					}
					// A sheet or window that is opening needs a moment.
					await new Promise((resolve) => setTimeout(resolve, 300)).finally(
						timing.stage("freshness"),
					);
					if (!current()) break;
					notSent(request.hint ?? "Not done, the screen changed first.");
					discardPlan();
					continue;
				}
				if (!request.wait) return request.message;
				const { region, deadline } = request.wait;
				const baseline = glance(canvas, 0, 480);
				if (!baseline) return "I couldn’t see the region to wait on.";
				const one = moving.target({
					x: region.x + Math.floor(region.width / 2),
					y: region.y + Math.floor(region.height / 2),
				});
				if (one) {
					moving.forget(kept?.follow);
					kept = { what: request.message.slice(6), follow: one };
				}
				label.textContent = onScreen("Waiting for the screen");
				const over = new AbortController();
				stopScreenWait = () => over.abort();
				const end = await waitForRegion(baseline, region, {
					focused: async () => {
						if (correctionEdit) await correctionEdit.promise;
						return current() && (await macVoice.waitFocus(taskId));
					},
					sample: () => {
						if (
							monitor.srcObject instanceof MediaStream &&
							monitor.srcObject.getVideoTracks()[0]?.muted
						)
							return;
						const frame = captureTimedPicture();
						if (
							frame.canvas.width !== canvas.width ||
							frame.canvas.height !== canvas.height
						)
							return;
						const seen = glance(frame.canvas, 0, 480);
						if (seen) return { frame, glance: seen };
					},
					deadline,
					signal: over.signal,
				}).finally(timing.stage("frameWait"));
				stopScreenWait = undefined;
				if (!current() || end.type === "stopped") break;
				if (end.type !== "changed" && end.type !== "focus")
					traceEvent("screenWaitEnded");
				if (end.type === "time")
					return "I stopped waiting after 30 seconds without a change.";
				if (end.type === "focus") {
					// Without cards the task belongs to its app: look again. The
					// next plan ends the task if another app is in front.
					if (!acts() || staleProposals++ >= 4) {
						traceEvent("screenWaitEnded");
						return "I stopped waiting because the active window changed.";
					}
					notSent("Not done, the window changed while waiting.");
					continue;
				}
				if (end.type !== "changed")
					return "I stopped waiting because the shared picture changed size or disappeared.";
				wakeFrame = end.frame;
				result = "waited";
				continue;
			}
			// The step as later plans are told it: without text for a private field.
			const told = request.secret
				? request.description.replaceAll(
						JSON.stringify(request.secret),
						"private text",
					)
				: request.description;
			// Again what had no effect, or what would only undo it. Say so once,
			// then the person decides.
			if (request.repeated && (progress.useless || progress.verifiedChange)) {
				await macVoice.drop(request.ticket);
				const what = told.replace(/^Repeat .*?\? /, "");
				if (refused++) {
					traceEvent("stuckRepeating");
					return `I am stuck at this step: ${what}. What should I do instead?`;
				}
				notSent(
					`Not done again: ${what}. ${progress.verifiedChange ? `It worked: ${progress.verifiedChange} Do not repeat it. Continue with the remaining steps.` : "It changed nothing."}\nGo on with something else.`,
				);
				discardPlan();
				continue;
			}
			// The picture was taken before the model answered. Review only a
			// proposal whose window still shows what the model saw. Launching
			// a fixed app does not interact with pixels in the outgoing window.
			if (!background.checked && !request.fixedAppLaunch) {
				let fresh = false;
				const checked = timing.stage("freshness");
				try {
					await frames.after(performance.now());
					if (!current()) break;
					const look = () => {
						const latest = capturePicture();
						keepParts(latest, canvas, [
							...request.own,
							...(request.pointers ?? []),
						]);
						return latest.width === canvas.width &&
							latest.height === canvas.height
							? picturePixels(latest, request.scope).data
							: new Uint8ClampedArray();
					};
					const part = picturePixels(canvas, request.scope);
					const planned = part.data;
					const now = look();
					let state = proposalPictureState(part.width, planned, now);
					const later: Uint8ClampedArray[] = [];
					// A cursor blinks about twice a second: look for that long.
					for (let n = 0; state === "unsettled" && n < 5; n++) {
						await new Promise((resolve) => setTimeout(resolve, 150));
						if (!current()) break;
						later.push(look());
						state = proposalPictureState(part.width, planned, now, ...later);
					}
					if (!current()) break;
					fresh = state === "same";
					if (!fresh) {
						const area = (box?: ReturnType<typeof changedBox>) =>
							box
								? [
										box.left,
										box.top,
										box.right - box.left + 1,
										box.bottom - box.top + 1,
										box.count,
									]
								: [];
						const same = planned.length === now.length;
						void macVoice.stale([
							i,
							part.width,
							planned.length / 4 / part.width,
							part.left,
							part.top,
							...area(same ? changedBox(planned, now, part.width) : undefined),
							...(same
								? [
										touching(planned, now, part.width),
										largestDifference(planned, now),
									]
								: []),
							...area(
								later.at(-1)?.length === now.length
									? changedBox(now, later.at(-1)!, part.width)
									: undefined,
							),
						]);
					}
				} finally {
					checked();
					if (!fresh) await macVoice.drop(request.ticket);
				}
				if (!fresh) {
					// Never act on a plan from a picture that is gone: plan again
					// from a new one. The first time at once. After that the view
					// is still loading or moving, so wait until it holds still.
					if (staleProposals >= 4) {
						traceEvent("screenKeptChanging");
						return "The screen keeps changing. Ask again when it is still.";
					}
					if (staleProposals++) {
						const settled = timing.stage("freshness");
						const width = picturePixels(canvas, request.scope).width;
						const view = () =>
							picturePixels(capturePicture(), request.scope).data;
						const until = performance.now() + 6000;
						for (let last = view(); performance.now() < until;) {
							await new Promise((resolve) => setTimeout(resolve, 250));
							const next = view();
							await new Promise((resolve) => setTimeout(resolve, 250));
							if (!current()) break;
							const later = view();
							if (proposalPictureState(width, last, next, later) === "same")
								break;
							last = later;
						}
						settled();
						if (!current()) break;
					}
					notSent("Not done, the screen changed first: " + told);
					discardPlan();
					continue;
				}
				staleProposals = 0;
			}
			if (request.secret) {
				progress.run?.secrets.push(request.secret);
				// Now, not at the end: Stop closes the way to the file before then.
				void macVoice.remember("", false, [request.secret]).catch(() => {});
			}
			const [point, second] = request.places ?? [];
			const target =
				point && !second ? moving.target(point, request.own) : undefined;
			state(request.automatic ? "acting" : "needs-you");
			label.textContent = request.automatic
				? shownStep(request.description)
				: onScreen("Review action · Sharing");
			if (
				request.automatic &&
				!partial &&
				!session.muted &&
				streams.some((stream) => stream.getAudioTracks().length > 0)
			)
				await corrections
					.beforeAction(current, speechPending)
					.finally(timing.stage("correction"));
			if (partial) {
				while (current() && performance.now() - loudAt < QUIET_MS)
					await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
				if (!current()) break;
			}
			let decision = request.automatic
				? ("automatic" as const)
				: await ask(
						request.ticket,
						request.description,
						task,
						request.app,
						request.reviewReason,
						request.offer,
					).finally(timing.stage("review"));
			if (correctionEdit) await correctionEdit.promise;
			if (decision && current() && !frames.isFresh(performance.now()))
				await frames
					.after(performance.now())
					.finally(timing.stage("freshness"));
			const heading = moving.heading(target);
			const aim = heading && headingTo(heading, Date.now() + CLICK_MS);
			const moved =
				aim && point && Math.hypot(aim.x - point.x, aim.y - point.y) > STAYS
					? heading
					: undefined;
			if (decision && current() && !moved) {
				const checked = timing.stage("freshness");
				const now = capturePicture();
				// The ring around the target is not a change of the screen.
				keepParts(now, canvas, request.own);
				const place = guard.check(
					canvas,
					now,
					request.places ?? [],
					target?.doubtful(),
				);
				checked();
				if (place === "changed") {
					moving.forget(target);
					await macVoice.drop(request.ticket);
					notSent("Not done, the screen changed first: " + told);
					discardPlan();
					continue;
				}
				// Like a video. The person decides whether the click still fits.
				if (place === "moving" && request.automatic) {
					if (
						acts() &&
						streams.some((stream) => stream.getAudioTracks().length > 0)
					) {
						moving.forget(target);
						await macVoice.drop(request.ticket);
						return "The screen is moving near the target. Ask again when it is still.";
					}
					state("needs-you");
					label.textContent = onScreen("Review action · Sharing");
					decision = await ask(
						request.ticket,
						request.description,
						task,
						request.app,
						"The screen is moving near the target.",
					).finally(timing.stage("review"));
					if (decision && current()) {
						if (!frames.isFresh(performance.now()))
							await frames
								.after(performance.now())
								.finally(timing.stage("freshness"));
						if (!current()) break;
						const checked = timing.stage("freshness");
						const reviewed = capturePicture();
						keepParts(reviewed, now, request.own);
						const place = guard.check(
							now,
							reviewed,
							request.places ?? [],
							target?.doubtful(),
						);
						checked();
						if (place !== "same") {
							moving.forget(target);
							await macVoice.drop(request.ticket);
							notSent("Not done, the screen changed during review: " + told);
							discardPlan();
							continue;
						}
					}
				}
			}
			if (!decision) {
				if (decision === null && current()) return reviewTimedOut;
				if (current()) {
					label.textContent = onScreen("Cancelled · Screen shared");
					await interrupt("declined");
					return approvalDeclined;
				}
				break;
			}
			if (correctionEdit) await correctionEdit.promise;
			// A final-looking Stop can still become "Stop watching". Wait before
			// sending either an accepted review or an automatic step to the Mac.
			for (let hold; current() && (hold = session.waitForStop());) await hold;
			if (!current()) break;
			// Another stream or picture size, or newer input, since the plan
			// started. The main process still checks the window itself, and the
			// picture checks above decide about what changed on it.
			const aim0 = request.aim;
			const replaced =
				frame0 &&
				aim0 &&
				frames.stale(
					{ ...frame0, target: aim0 },
					{ revision: session.revision, target: aim0 },
					[],
				);
			if (
				target?.doubtful() ||
				(!request.fixedAppLaunch &&
					(replaced === "otherDisplay" || replaced === "newInput"))
			) {
				moving.forget(target);
				await macVoice.drop(request.ticket);
				notSent("Not done, the screen changed first: " + told);
				discardPlan();
				continue;
			}
			const seen = glance(monitor, 0, 480);
			const restless = frames.restless();
			const observeDispatch = moving.beforeDispatch(request.own, timing);
			const unwatch = request.cycleMs
				? frames.watchCycle(
						performance.now(),
						request.cycleMs,
						request.own,
						() => {
							if (!current()) return;
							label.textContent = onScreen(
								"Stopped repeating keys. No visible change.",
							);
							void interrupt("repeat-stopped");
						},
					)
				: undefined;
			const dispatched = timing.stage("dispatch");
			const { outcome, delivery, unconfirmed } = await macVoice
				.approve(request.ticket, decision, moved)
				.finally(() => {
					dispatched();
					unwatch?.();
				});
			if (delivery)
				timing.sent(
					delivery.sentAt - performance.timeOrigin,
					delivery.sendingMs,
				);
			observeDispatch?.(delivery);
			// A receipt can quote words from the text, such as a changed spelling.
			const toldOutcome = request.secret
				? outcome.replace(/(Text inserted\.)[\s\S]*/, "$1")
				: outcome;
			const sentStep = commitStep(progress, {
				description: told,
				outcome: toldOutcome,
				delivered: !!delivery,
				unconfirmed,
				partial,
			});
			// Before the check below: a step that went out counts after a pause too.
			if (/^(Action sent\b|done:)/.test(outcome)) {
				const did =
					clickedWords(outcome.slice("Action sent. ".length)) ?? request.did;
				(progress.run?.steps ?? earlySteps).push(did);
			}
			const said = outcome.startsWith("Action sent")
				? outcome.slice("Action sent.".length).trim()
				: "";
			const toldSaid = toldOutcome.slice("Action sent.".length).trim();
			// Before the check below, as for the step itself: macOS may have
			// confirmed it just as the person took over.
			if (sentStep) {
				progress.useless = false;
				// What macOS verified even if the change is too small to see.
				progress.verifiedChange =
					said.startsWith("Text inserted.") || / (?:on|off) now\.$/.test(said)
						? toldSaid
						: "";
			}
			if (!current()) break;
			moving.forget(target);
			if (outcome.startsWith("Moved.")) {
				notSent("Not done, the target moved first: " + told);
				discardPlan();
				continue;
			}
			if (outcome.startsWith("Changed.")) {
				notSent("Not done, the screen changed first: " + told);
				discardPlan();
				continue;
			}
			if (!outcome.startsWith("Action sent")) return outcome;
			const adjustment = typingAdjustment(said);
			if (adjustment) progress.typingAdjustments?.add(adjustment);
			refused = 0;
			invalid = 0;
			result = progress.lastDelivery;
			acted = {
				own: request.own ?? [],
				before: seen,
				opens: delivery?.opens,
				restless,
			};
		}
		if (current()) traceEvent("stepLimit");
		return current()
			? "Step limit reached. Ask to continue."
			: session.tookOver === session.revision
				? "You used the mouse or keyboard, so I stopped. Ask again to go on."
				: cancelledTurn;
	} catch (error) {
		if (!current())
			return session.tookOver === session.revision
				? "You used the mouse or keyboard, so I stopped. Ask again to go on."
				: "Task cancelled.";
		traceEvent("screenCheckFailed");
		return error instanceof Error && error.message === "No fresh frame"
			? frameTimedOut
			: "Could not check the screen. Try again.";
	} finally {
		activeFrames = undefined;
		stopScreenWait = undefined;
		pointing?.abort();
		await macVoice.done().catch(() => {});
		moving?.stop();
	}
}
function waitForIce(peer: RTCPeerConnection) {
	if (peer.iceGatheringState === "complete") return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timeout);
			peer.removeEventListener("icegatheringstatechange", changed);
			resolve();
		};
		const changed = () => {
			if (peer.iceGatheringState === "complete") done();
		};
		const timeout = setTimeout(done, 2_500);
		peer.addEventListener("icegatheringstatechange", changed);
	});
}

async function openPeer(
	microphone: MediaStream,
	screen: MediaStream,
	handle: (event: unknown) => Promise<void>,
) {
	const peer = new RTCPeerConnection();
	connection = peer;

	peer.addEventListener("connectionstatechange", () => {
		if (
			!session.stopped &&
			connection === peer &&
			peer.connectionState === "failed"
		)
			finish("The voice connection ended. Reopen the window to try again.");
	});
	peer.addTransceiver(microphone.getAudioTracks()[0]!, {
		direction: "sendrecv",
		streams: [microphone],
	});
	// The page looks more often than it sends.
	const sent = screen.getVideoTracks()[0]!.clone();
	await sent.applyConstraints({ frameRate: { max: 10 } }).catch(() => {});
	streams.push(new MediaStream([sent]));
	const video = peer.addTransceiver(sent, {
		direction: "sendonly",
		streams: [screen],
	});
	const h264 = RTCRtpSender.getCapabilities("video")?.codecs.filter(
		(codec) => codec.mimeType.toLowerCase() === "video/h264",
	);
	if (h264?.length) video.setCodecPreferences(h264);
	events = peer.createDataChannel("oai-events");
	events.addEventListener("close", () => {
		if (!session.stopped && connection === peer)
			finish("Live voice disconnected. Sharing stopped.");
	});
	events.addEventListener("message", ({ data }) => {
		if (connection !== peer || typeof data !== "string") return;
		void Promise.resolve()
			.then(() => (connection === peer ? handle(JSON.parse(data)) : undefined))
			.catch(() => finish("The voice session ended unexpectedly."));
	});
	await peer.setLocalDescription(await peer.createOffer());
	await waitForIce(peer);
	if (session.stopped || connection !== peer) return;
	const offer = peer.localDescription?.sdp ?? "";
	const result = cloud
		? await macVoice.live(offer)
		: await macVoice.connect(offer);
	if (session.stopped || connection !== peer) return;
	if (!result.sdp)
		throw new Error(result.error ?? "Could not connect to Azure.");
	await peer.setRemoteDescription({ type: "answer", sdp: result.sdp });
	setTimeout(() => {
		if (
			connection === peer &&
			!session.stopped &&
			events?.readyState !== "open"
		)
			finish("Azure did not start the voice session.");
	}, 15_000);
}
let stopPictures: (() => void) | undefined;
let drawPicture: ((picture?: Uint8Array) => void) | undefined;
/** The first picture can come before anything can draw it. */
let early: Uint8Array | undefined;
macVoice.picture((picture) => {
	if (session.stopped) return;
	if (drawPicture) drawPicture(picture);
	else if (!picture) finish("Screen sharing ended.");
	else if (picture.length) early = picture;
});
/** The display as a video, from pictures that leave out some windows. */
async function pictureStream(names: string[]): Promise<MediaStream> {
	const canvas = document.createElement("canvas");
	const context = canvas.getContext("2d")!;
	const failed = () =>
		Error(
			`Could not keep ${names.join(", ")} out of the picture. Nothing is shared.`,
		);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => pictures.push(), 8000);
		let started = false;
		const pictures = latestPictures(
			(bytes) =>
				createImageBitmap(
					new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
				),
			(image) => {
				if (canvas.width !== image.width || canvas.height !== image.height) {
					canvas.width = image.width;
					canvas.height = image.height;
				}
				context.drawImage(image, 0, 0);
				started = true;
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				if (started) finish(failed().message);
				else reject(failed());
			},
		);
		stopPictures = () => {
			clearTimeout(timer);
			pictures.stop();
			if (!started) reject(failed());
		};
		drawPicture = pictures.push;
		if (early) drawPicture(early);
		early = undefined;
	});
	const line = document.getElementById("hiddenLine")!;
	line.textContent = onScreen(`Hidden: ${names.join(", ")}`);
	line.hidden = false;
	return canvas.captureStream(15);
}
const captureDisplay = () =>
	navigator.mediaDevices.getDisplayMedia({
		video: { frameRate: { max: 30 } },
		audio: false,
	});
/**
 * With a watch that is already running, a capture that started is used at
 * once: Tedix sends no input before that watch has answered.
 */
async function displayStream(watch?: Promise<boolean>) {
	let first: MediaStream | undefined;
	let failure: unknown;
	try {
		first = await captureDisplay();
	} catch (error) {
		failure = error;
	}
	try {
		if (session.stopped) return;
		if (watch && first && first.getVideoTracks()[0]?.readyState !== "ended") {
			const live = first;
			first = undefined;
			return live;
		}
		const dismissed = await (watch ?? macVoice.waitForScreenAlert());
		if (session.stopped) return;
		if (first && first.getVideoTracks()[0]?.readyState !== "ended") {
			const live = first;
			first = undefined;
			return live;
		}
		if (dismissed) return captureDisplay();
		throw failure ?? Error("Screen sharing ended.");
	} finally {
		for (const track of first?.getTracks() ?? []) track.stop();
	}
}
async function share(task?: string) {
	if (capture.disabled || capture.value === "pick") return;
	if (!cloud && !model.value && !resource.value.trim()) {
		configure();
		if (offerBox.hidden)
			hint.textContent = wording(
				"No model here can read your screen. Open Control Mac in Tedix to get one.",
				"Öffne Control Mac in Tedix und lade ein Modell herunter, das deinen Bildschirm lesen kann.",
			);
		(offerBox.hidden ? hint : offerBox).scrollIntoView({ block: "nearest" });
		return;
	}
	// macOS offers no Allow for Screen Recording itself: nothing starts without it.
	if (checkingScreen) return;
	checkingScreen = true;
	const refused = await macVoice.screenRefused().finally(() => {
		checkingScreen = false;
	});
	if (refused) {
		const name = macVoice.desktopName;
		statusMessage.textContent = wording(
			`Turn on Screen Recording for ${name} once. ${task ? "Your request is saved and hasn’t started" : "Nothing has started"}.`,
			`Schalte die Bildschirmaufnahme für ${name} einmal ein. ${task ? "Deine Anfrage ist gesichert und wurde noch nicht gestartet" : "Es wurde nichts gestartet"}.`,
		);
		// A program's request has no tour: it waits here with its text.
		const next = agent ? screenSettings : screenSetup;
		statusMessage.after(next);
		next.hidden = false;
		if (!agent) screenSetup.onclick = () => void macVoice.tour(task ?? "");
		return;
	}
	screenSettings.hidden = screenSetup.hidden = true;
	recentBox.hidden = true;
	sharing = true;
	// What the session before could not stop was its own.
	stopJobs.clear();
	stopNote.hidden = true;
	goal = task ?? "";
	customize.disabled = true;
	handoff.value = "";
	document.getElementById("transfer")!.hidden = true;
	document.querySelector<HTMLDetailsElement>("#transfer")!.open = false;
	capture.disabled =
		teach.disabled =
		resource.disabled =
		run.disabled =
		prompt.disabled =
		model.disabled =
			true;
	statusMessage.textContent = wording(
		"Starting screen sharing. If macOS asks for direct screen and audio access, choose Allow to continue.",
		"Die Bildschirmfreigabe startet. Wenn macOS nach direktem Bildschirm- und Audiozugriff fragt, wähle „Erlauben“, um fortzufahren.",
	);
	start.disabled = true;

	const typedTiming = task ? macTurnTiming() : undefined;
	const screenReady = typedTiming?.stage("screenSetup");
	try {
		const config = {
			windowId: sharedWindow(),
			display: sharedDisplay(),
			background: background.checked,
			teach: teach.checked,
			resource: resource.value.trim(),
		};
		const asked = typedTiming?.stage("setupShare");
		let shared = await macVoice.share(config).finally(asked);
		if (!shared && !session.stopped) {
			const dismissed = await macVoice.waitForScreenAlert();
			if (session.stopped) return;
			if (dismissed) shared = await macVoice.share(config);
		}
		if (!shared)
			throw new Error(
				(await screenRefusal(statusMessage)) ??
					wording(
						"Could not share your screen. Reopen Control Mac and try again.",
						"Dein Bildschirm konnte nicht geteilt werden. Öffne Control Mac erneut.",
					),
			);
		let screen: MediaStream | undefined;
		// The panel gets out of the way while the stream starts; its answer is
		// read further down.
		const early =
			task && cloud && !Array.isArray(shared) ? askCompact(true) : undefined;
		early?.catch(() => {});
		// A typed task does not wait for a possible macOS alert before its
		// first picture. Tedix holds back every input until this has answered.
		const alert =
			task && !Array.isArray(shared)
				? macVoice.waitForScreenAlert(true)
				: undefined;
		alert?.catch((error: unknown) => {
			if (!session.stopped)
				finish(
					error instanceof Error && /Screen Recording/.test(error.message)
						? "Screen Recording is not allowed in System Settings."
						: "macOS may be asking for screen access. Answer it, then run the task again.",
				);
		});
		const streamed = typedTiming?.stage("setupStream");
		if (Array.isArray(shared)) {
			await macVoice.waitForScreenAlert();
			if (session.stopped) return;
			screen = await pictureStream(shared);
		} else screen = await displayStream(alert);
		if (!screen) return;
		if (session.stopped) {
			for (const track of screen.getTracks()) track.stop();
			return;
		}
		streams.push(screen);
		monitor.srcObject = screen;
		await monitor.play();
		streamed?.();
		if (session.stopped) return finish();
		if (task) {
			typedSession = true;
			// Capture that ends while the alert is up starts again once, as it
			// did when the task waited for the alert first.
			screen.getVideoTracks()[0]!.onended = async () => {
				const again =
					(await alert?.catch(() => false)) && !session.stopped
						? await captureDisplay().catch(() => undefined)
						: undefined;
				if (!again || session.stopped) {
					for (const track of again?.getTracks() ?? []) track.stop();
					return finish("Screen sharing ended.");
				}
				streams.push(again);
				again.getVideoTracks()[0]!.onended = () =>
					finish("Screen sharing ended.");
				monitor.srcObject = again;
				await monitor.play().catch(() => finish("Screen sharing ended."));
			};
			const result = await macVoice.connect(
				null,
				model.value,
				document.querySelector<HTMLInputElement>("#automatic")!.checked,
			);
			if (result.error) throw Error(result.error);
			if (session.stopped) return;
			setup.hidden = true;
			const roomy = typedTiming?.stage("setupRoom");
			const room = await makeRoom(task, early);
			roomy?.();
			screenReady?.();
			if (session.stopped) return;
			if (!agent && room !== "wrongWindow")
				revise.disabled = revise.hidden = false;
			const outcome = await drive(
				task,
				session.revision,
				false,
				typedTiming,
				room === "wrongWindow"
					? () => {
							if (typedTiming)
								void macVoice
									.timing(typedTiming.report("wrongWindow"))
									.catch(() => {});
							refuseRoom(room, task);
						}
					: undefined,
			);
			if (correctionEdit) await correctionEdit.promise;
			if (!session.stopped && session.latestCorrection < 0 && !correctionHeld)
				finish(outcome, true);
			return;
		}
		const microphone = await navigator.mediaDevices.getUserMedia({
			audio: { echoCancellation: true },
			video: false,
		});
		streams.push(microphone);
		if (session.stopped) {
			for (const track of microphone.getTracks()) track.stop();
			return;
		}
		for (const stream of streams)
			for (const track of stream.getTracks())
				track.addEventListener("ended", () =>
					finish("Sharing ended. Reopen Control Mac to start again."),
				);
		{
			// Direct Azure connects once the WebRTC offer is ready. Both live
			// transports hand the transcript to the same scoped action loop.
			const direct = !cloud && !model.value;
			const result: Awaited<ReturnType<typeof macVoice.connect>> = direct
				? { live: true }
				: await macVoice.connect(null, model.value);
			if (result.error) throw Error(result.error);
			if (session.stopped) return;
			setup.hidden = true;
			await makeRoom();
			if (session.stopped) return;
			revise.disabled = revise.hidden = mute.hidden = false;
			label.textContent = onScreen(
				direct ? "Connecting live voice…" : "Listening",
			);
			state("listening");
			session.followSpeech();
			let remote = false,
				wake = false;
			const disconnect = () => {
				remote = false;
				session.disconnected();
				if (session.stopped) return;
				liveDelegation = undefined;
				connection?.close();
				connection = undefined;
				hearMac(false);
				events = undefined;
			};
			const answerDelegation = (
				owner: NonNullable<typeof liveDelegation>,
				version: number,
				response: string,
			) => {
				// A pause or takeover raises the revision but replaces no request.
				if (
					!remote ||
					liveDelegation !== owner ||
					!session.sameRequest(version)
				)
					return;
				liveDelegation = undefined;
				replyToDelegation(
					owner.id,
					owner.channel,
					unmarked(response).slice(0, 450),
				);
			};
			// Live owns transcription while connected. Only a fresh transcript
			// paired with an unseen delegation may enter the normal approval path.
			const online = async (event: unknown) => {
				if (!remote) return;
				const signal = macLiveSignal(event);
				if (!signal) return;
				// A film that says "open the mail" is not a request.
				if (
					signal.type === "heard" &&
					mixed &&
					performance.now() - loudAt > SPOKE_MS
				)
					return;
				// Stop needs no request from live voice, and counts while paused.
				if (signal.type === "heard")
					return session.livePiece(
						signal.delta,
						() => performance.now() - loudAt < SENTENCE_END_MS,
						(said) => {
							const heard = session.hear(said, signal);
							if (heard === "tooLong")
								return finish("Please start again with a shorter request.");
							if (heard === "ignore") return;
							if (heard === "first") {
								hearMac(true);
								clearCaption();
							}
							showCaption(session.heard);
							if (!session.followUpOpen())
								partialSpeech(session.heard, result.apps);
						},
					);
				if (
					signal.type === "delegation"
						? !session.canReceiveDelegation()
						: !session.listening()
				)
					return;
				if (signal.type === "error")
					return finish("Live voice stopped. Please try again.");
				if (signal.type === "said") {
					const reply = session.say(signal.delta, signal);
					if (reply) showLiveVoiceReply(reply.text, reply.missed);
					return;
				}
				const channel = events;
				const requested = session.delegate(signal.id);
				const delegation =
					requested instanceof Promise ? await requested : requested;
				if (!remote || events !== channel || delegation.type === "ignore")
					return;
				if (delegation.type === "cancelled")
					return replyToDelegation(
						delegation.id,
						channel,
						delegation.unsure ? notStarted : cancelledTurn,
					);
				if (delegation.type === "unasked") {
					if (mixed)
						replyToDelegation(
							delegation.id,
							channel,
							"Nobody asked for this. It was the sound of the Mac.",
						);
					return;
				}
				const own = { id: delegation.id, channel };
				const meant = macHeard(delegation.words);
				// Words that ask for nothing cannot take over the task's reply.
				if (meant !== "noise") liveDelegation = own;
				const completed = turn(delegation.words, { meant, receipt: own });
				const v = session.running();
				const response = await completed;
				if (meant !== "noise")
					answerDelegation(own, v, response || "Cancelled");
			};
			const startLive = async () => {
				resetSpeech?.();
				remote = true;
				label.textContent = onScreen("Connecting live voice…");
				try {
					if (cloud && sound.checked && !mixed)
						streams.push((mixed = withSound(microphone)).stream);
					await openPeer(mixed?.stream ?? microphone, screen, online);
					hearMac(true);
					if (!session.stopped && !session.muted && remote)
						label.textContent = onScreen("Listening");
				} catch (error) {
					disconnect();
					if (session.stopped) return;
					if (!direct) await macVoice.disconnect();
					if (!result.onDevice) throw error;
					label.textContent = onScreen("Listening");
					showCaption(
						onScreen(
							error instanceof Error
								? error.message
								: "Live voice unavailable.",
						),
					);
				}
			};
			const started = onSpeech(() => {
				const interrupted =
					!!running || (remote && session.delegated && stateIsWorking());
				session.newTurn(remote);
				if (session.stopped) return;
				if (speechDraft) {
					speechDraft.active = false;
					speechDraft.text = speechDraft.tried = "";
				}
				void interrupt("speech-onset", true);
				session.followSpeech();
				clearCaption();
				state("listening");
				label.textContent = (running ?? parked)?.held
					? pausedTaskCancelled()
					: interrupted
						? speechInterruption
						: onScreen("Listening");
			});
			/** The words were not about the task on the screen, so it goes on. */
			const goOn = (
				paused: NonNullable<typeof running>,
				version: number,
				owner?: NonNullable<typeof liveDelegation>,
			) => {
				void runTask(taskOf(paused), version, undefined, {
					spoken: true,
					paused,
					show: paused.show,
				}).then((result) => {
					if (owner) answerDelegation(owner, version, result);
					if (session.stopped || session.muted || session.revision !== version)
						return;
					tell(result);
					state("listening");
					label.textContent = onScreen("Listening");
				});
			};
			const turn = async (
				input: Uint8Array | string,
				delegated?: {
					meant: ReturnType<typeof macHeard>;
					receipt: NonNullable<typeof liveDelegation>;
				},
			) => {
				const draft = takeDraft();
				const v = session.speechRevision;
				const timing = draft?.timing ?? macTurnTiming();
				await advancing;
				if (draft) await previous;
				if (!session.current(v)) return;
				try {
					state("thinking");
					if (typeof input !== "string")
						label.textContent = onScreen(
							cloud ? "Transcribing…" : "Transcribing locally…",
						);
					const words =
						typeof input === "string"
							? input
							: await macVoice
									.listen(input)
									.finally(timing.stage("transcription"));
					if (session.stopped || session.muted || session.revision !== v)
						return;
					clearCaption();
					const meant = delegated?.meant ?? hearLocalTurn(words);
					if (meant === "unsure_cancel") return session.holdCallOff();
					if (meant === "cancel") {
						if (hasPendingJobs()) tell(pendingJobCancelled);
						running = parked = teaching = unanswered = undefined;
						forgetClarification();
						forgetCorrection();
						state("listening");
						label.textContent = onScreen("Cancelled · Listening");
						dropWatch();
						// Words alone keep what is drawn. This calls the task off.
						void macVoice.eraseDrawings();
						return;
					}
					if (meant === "stop") {
						stopRequest();
						return;
					}
					const { followOn } = await (words && meant !== "noise"
						? queuePendingTurn(words, v)
						: {});
					const held = await heldTask(v, () => session.current(v), followOn);
					if (!held) return;
					const { paused, taught, lost, notice, replacedUnclear } = held;
					// "Done" says that the step was done, and is no new task.
					if (words && meant !== "noise" && taught) {
						const said = await lookAt(
							nextStepQuestion(taught.task, taught.step, words),
							capturePicture(),
						).catch(() => undefined);
						if (session.stopped || session.muted || session.revision !== v) {
							// Not if they cancelled or replaced it while we looked.
							if (v >= session.latestCorrection && teaching === taught)
								running ??= taught;
							return;
						}
						if (said?.startsWith("done:")) {
							goOn(taught, v);
							return;
						}
					}
					if (words && meant !== "noise" && !(lost && followOn)) {
						forgetCorrection();
						if (
							direct &&
							!teach.checked &&
							!followOn &&
							!taught &&
							!paused?.unanswered &&
							!sharedWindow()
						) {
							const request = spokenWords(words);
							const action =
								/^(?:please )?open (?:my |the )?downloads(?: folder)?$/.test(
									request,
								)
									? "open_downloads"
									: /^(?:please )?(?:show|reveal|select) (?:the |my )?(?:latest|newest|most recent) pdf in downloads$/.test(
												request,
										  )
										? "reveal_latest_pdf"
										: undefined;
							if (action) {
								for (
									let hold;
									session.current(v) && (hold = session.waitForStop());
								)
									await hold;
								if (!session.current(v)) return;
								// This runs instead of the task that waited.
								parked = undefined;
								forgetClarification();
								const receipt = await macVoice.finder(action, v);
								const result =
									!delegated && paused && !paused.ended
										? replacementResult(receipt)
										: receipt;
								if (
									!session.stopped &&
									!session.muted &&
									session.revision === v
								) {
									tell(result);
									state("listening");
									resumeWatch();
								}
								return result;
							}
						}
						const before = tasksRun;
						const progress = speechProgress(draft?.sent ?? []);
						const redirect =
							paused && !paused.unanswered && spokenRedirect(words);
						const response = await (paused && followOn
							? runTask(taskOf(paused), v, timing, {
									speechHistory: progress,
									spoken: true,
									paused,
									show: paused.show,
								})
							: drive(
									words,
									v,
									true,
									timing,
									undefined,
									progress,
									redirect || taught || paused?.unanswered ? paused : undefined,
									undefined,
									paused,
									!delegated,
								));
						// A local command can leave the same task waiting without
						// going through the job router (for example, "stop watching").
						const pending =
							tasksRun === before && pendingCommandReplies(paused);
						if (pending) await pending;
						if (session.stopped || session.muted || session.revision !== v) {
							// After only a takeover, this is still the request's answer.
							return session.sameRequest(v) ? response : undefined;
						}
						// Input while the words were answered holds the task. A pause
						// from before them was ended by them, and so is the task.
						const holding = !!session.pause;
						const dropped = !!paused?.held && !holding;
						// One that will not go on no longer holds back a watch.
						if (dropped || paused?.ended) parked = undefined;
						resumeWatch();
						const result = [
							lost,
							notice,
							replacedUnclear && !delegated
								? replacementResult(response)
								: withoutMark(response),
						]
							.filter(Boolean)
							.join(" ");
						showCaption(result);
						sayAloud(result);
						// A job stays until the next words, so there is time to open it,
						// and so does a held start, which says how to ask again.
						if (!clarification && !lost && !shownJob && response !== heldStart)
							caption.dataset.finished = "true";
						state("listening");
						label.textContent = onScreen("Listening");
						if (paused && tasksRun === before) {
							if (dropped) label.textContent = pausedTaskCancelled();
							else if (!paused.ended) {
								goOn(paused, v);
								if (holding) showHold();
							}
						}
						if (response === heldStart) label.textContent = heldStartLabel;
						return lost || notice ? result : response;
					}
					const pending = pendingCommandReplies(paused);
					if (pending) {
						await pending;
						if (!session.current(v)) return;
					}
					if (paused?.held) parked = undefined;
					else if (paused && !paused.ended) {
						if (delegated) {
							const { id, channel } = delegated.receipt;
							replyToDelegation(id, channel, "Continuing the current request.");
						}
						goOn(paused, v, delegated && liveDelegation);
						return;
					}
					if (delegated && meant === "noise") {
						const { id, channel } = delegated.receipt;
						liveDelegation = undefined;
						replyToDelegation(id, channel, lost ?? "No new request.");
					}
					state("listening");
					label.textContent = onScreen("Listening");
					if (lost) {
						const result = [lost, notice].filter(Boolean).join(" ");
						tell(result);
						return result;
					}
					// A sound that was written down is not a request to repeat.
					if (words) return;
					showCaption(
						onScreen("I couldn't make out the request. Please say it again."),
					);
				} catch {
					if (!session.stopped && !session.muted && session.revision === v)
						finish(
							cloud
								? "Voice unavailable. Check your Tedix Cloud connection or type a task."
								: "Check local speech on port 8081 and your Mac voice.",
						);
				}
			};
			const localTurn = async (input: string | Uint8Array) => {
				if (remote) return session.speechEnded();
				const onset = session.pendingOnset;
				if (onset) {
					if (typeof input !== "string") {
						try {
							input = await macVoice.listen(input);
						} catch {
							if (
								!session.stopped &&
								!session.muted &&
								session.pendingOnset === onset
							)
								finish("Could not transcribe speech.");
							return;
						}
					}
					if (
						session.stopped ||
						session.muted ||
						session.pendingOnset !== onset ||
						!session.confirmOnset(input)
					)
						return;
				}
				const completed = turn(input);
				const v = session.speechRevision;
				const response = await completed;
				if (
					wake &&
					response &&
					!session.stopped &&
					!session.muted &&
					v === session.revision
				) {
					wake = false;
					void startLive().catch(() =>
						finish("Live voice could not reconnect."),
					);
				}
			};
			if (result.live) {
				if (!direct)
					macVoice.liveEnded((reason, message) => {
						if (session.stopped || !remote) return;
						disconnect();
						if (session.stopped) return;
						if (reason !== "idle") return finish(message);
						resetSpeech?.();
						wake = true;
						label.textContent = session.muted
							? mutedStatus
							: onScreen("Listening · Live paused");
					});
				await startLive();
				if (session.stopped) return;
			}
			let onDevice = result.onDevice;
			let generation = 0;
			let utterance: number | undefined;
			let lastOnset = -1;
			speechPending = () => utterance !== undefined || !!session.heard;
			resetSpeech = () => {
				takeDraft();
				generation++;
				session.resetSpeech();
				utterance = undefined;
				lastOnset = -1;
				if (onDevice) void macVoice.pcm(null).catch(() => {});
			};
			const frame = (pcm: Uint8Array) => {
				// Keep local sound detection for interruption, but never submit
				// its recording while the live peer owns the microphone.
				if (remote || !onDevice) return false;
				const current = generation;
				void macVoice
					.pcm(pcm)
					.then((events) => {
						if (session.stopped || session.muted || current !== generation)
							return;
						for (const event of events) {
							if (event.type === "closed") {
								resetSpeech?.();
								onDevice = false;
								clearCaption();
								label.textContent = onScreen(
									"Speech service changed · Please repeat",
								);
								return;
							}
							if (event.type === "speech_started") {
								if (event.utterance <= lastOnset) continue;
								lastOnset = event.utterance;
								utterance = event.utterance;
								started();
							} else if (
								event.type === "partial" &&
								event.utterance === utterance &&
								session.revision === session.speechRevision &&
								session.confirmOnset(event.text)
							) {
								showCaption(event.text);
								partialSpeech(event.text, result.apps);
							} else if (
								event.type === "final" &&
								event.utterance === utterance
							) {
								utterance = undefined;
								if (event.language) spokenLanguage = event.language;
								void localTurn(event.text);
							}
						}
					})
					.catch(() => {
						if (!session.stopped && current === generation)
							finish("Microphone connection interrupted.");
					});
				return true;
			};
			cleanup = await listenLocally(
				microphone,
				() => session.stopped || session.muted || speaking,
				localTurn,
				started,
				listenFor,
				frame,
			);
			if (session.stopped) cleanup();
			return;
		}
	} catch (error) {
		if (session.stopped) return;
		finish(error instanceof Error ? error.message : "Could not start sharing.");
	}
}

function stopRequest(cancelledPending = hasPendingJobs()) {
	if (session.stopped || !sharing) return macVoice.stop();
	stoppedBy = "You pressed Stop.";
	finish(
		cancelledPending
			? `${stoppedByPerson}\n${pendingJobCancelled}`
			: stoppedByPerson,
		true,
		true,
	);
}
document.querySelector("#stop")!.addEventListener("click", () => stopRequest());
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") stopRequest();
});
async function closeCorrection() {
	const edit = correctionEdit;
	correctionReleaseKey = undefined;
	correction.hidden = true;
	correction.value = "";
	correction.readOnly = false;
	revise.setAttribute("aria-expanded", "false");
	await macVoice.focusCorrection(false).catch(() => false);
	if (correctionEdit === edit) correctionEdit = undefined;
	edit?.resolve();
	if (!session.stopped) fit();
}
async function openCorrection() {
	if (session.stopped || revise.hidden || revise.disabled || correctionEdit)
		return;
	correctionEdit = Promise.withResolvers<void>();
	const focused = await macVoice.focusCorrection(true).catch(() => false);
	if (session.stopped) return;
	if (!focused) return closeCorrection();
	correction.value = unsentCorrection;
	correctionAge = requestAge;
	correction.hidden = false;
	revise.setAttribute("aria-expanded", "true");
	correction.focus();
	fit();
}
revise.onclick = () => void openCorrection();
macVoice.revise(() => void openCorrection());
window.addEventListener("blur", () => {
	if (correction.hidden) return;
	// Not after Return or Escape, and not once the request was replaced.
	if (!correctionReleaseKey && correctionAge === requestAge)
		keepCorrection(correction.value);
	void closeCorrection();
});
document.addEventListener("keyup", (event) => {
	if (event.key === correctionReleaseKey) void closeCorrection();
});
/**
 * A typed Stop or call-off. What is waiting is dropped at once; a
 * session that ends does so when the keyboard has gone back.
 */
function callOffTyped(
	meant: "stop" | "cancel" | "unsure_cancel",
	released: Promise<void>,
) {
	if (meant === "unsure_cancel") {
		session.holdCallOff();
		resetSpeech?.();
		if (typedSession) {
			const version = session.corrected();
			void released.then(() => {
				if (!session.stopped && session.revision === version)
					endTyped(onScreen(notStarted));
			});
		}
		return;
	}
	const cancelledPending = hasPendingJobs();
	void interrupt("typed-correction");
	// Nothing from before these words is taken up again.
	session.corrected();
	resetSpeech?.();
	session.followSpeech();
	dropWatch();
	lesson.hidden = true;
	clearCaption();
	if (liveDelegation) {
		const { id, channel } = liveDelegation;
		liveDelegation = undefined;
		replyToDelegation(id, channel, cancelledTurn);
	}
	if (meant === "stop") void released.then(() => stopRequest(cancelledPending));
	else if (typedSession)
		// A typed request is all there is to its session.
		void released.then(() =>
			finish(
				cancelledPending
					? `${onScreen("Task cancelled.")} ${pendingJobCancelled}`
					: "Task cancelled.",
				true,
				true,
			),
		);
	else {
		if (cancelledPending) tell(pendingJobCancelled);
		state(session.muted ? "needs-you" : "listening");
		label.textContent = session.muted
			? mutedStatus
			: onScreen("Cancelled · Listening");
	}
}
correction.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" && event.key !== "Enter") return;
	event.stopPropagation();
	if (event.isComposing) return;
	event.preventDefault();
	const task = correction.value.trim();
	const edit = correctionEdit;
	if (
		!edit ||
		correctionReleaseKey ||
		event.repeat ||
		(event.key === "Enter" && !task)
	)
		return;
	// Keep the keyboard until release so a held Return or Escape cannot repeat in the target app.
	correctionReleaseKey = event.key;
	correction.readOnly = true;
	// Sent or dropped, the text is no longer an unsent one.
	forgetCorrection();
	if (event.key === "Escape") return;
	// Bare Stop and cancel mean what they mean aloud, and are never planned.
	// Typed brackets are words, not a recognizer's note of a sound.
	const meant = hearLocalTurn(task.replace(/[[\]()*]/g, " "));
	// "Don't cancel" leaves the task, its next step and the watch alone.
	if (meant === "noise") return;
	if (meant === "stop" || meant === "cancel" || meant === "unsure_cancel")
		return callOffTyped(meant, edit.promise);
	const prior = lastTask;
	const draft = takeDraft();
	if (running) correctionHeld = true;
	// Hold the task as speech does: these words may leave it alone.
	const cancelled = interrupt("typed-command", true);
	const version = session.revision;
	const queued = queuePendingTurn(task, version, true);
	resetSpeech?.();
	session.followSpeech();
	clearCaption();
	const routed = Promise.withResolvers<void>();
	correcting = { version, done: routed.promise };
	const current = () => !session.stopped && session.revision === version;
	let replaced: { version: number; correctionSteps: string[] } | undefined;
	const replace = () => {
		const steps = [...(prior?.sent ?? []), ...(draft?.sent ?? [])].slice(-8);
		const history = [
			prior && "Previous request: " + prior.task,
			...steps,
			"The user replaced the previous request. Check the screen and do not repeat completed steps unless the new request asks for it.",
		]
			.filter(Boolean)
			.join("\n");
		void interrupt("typed-correction");
		const next = {
			version: session.corrected(),
			correctionSteps: steps,
			speechHistory: history,
		};
		replaced = next;
		session.followSpeech();
		dropWatch();
		routed.resolve();
		return next;
	};
	void (async () => {
		const [{ followOn, unavailableFollowOn }] = await Promise.all([
			queued,
			cancelled,
			edit.promise,
		]);
		if (unavailableFollowOn) {
			if (current())
				tell(
					wording(
						"There’s no active request for that next step. Type what you want to do as a new request.",
						"Für diesen nächsten Schritt ist keine Anfrage aktiv. Gib als neue Anfrage ein, was ich tun soll.",
					),
				);
			return routed.resolve();
		}
		const held = await heldTask(version, current, followOn);
		if (!held) return routed.resolve();
		const { paused, taught, lost, notice, replacedUnclear } = held;
		const before = tasksRun;
		const timing = macTurnTiming();
		const result = await (
			followOn
				? paused
					? runTask(taskOf(paused), version, timing, {
							paused,
							show: paused.show,
							spoken: !typedSession,
							...(session.muted && { correctionSteps: paused.sent }),
						})
					: Promise.resolve("")
				: drive(
						task,
						version,
						true,
						timing,
						undefined,
						undefined,
						taught || paused?.unanswered ? paused : undefined,
						replace,
						paused,
						true,
					)
		).finally(() => routed.resolve());
		const pending =
			!replaced && tasksRun === before && pendingCommandReplies(paused);
		if (pending) await pending;
		if (correctionEdit) await correctionEdit.promise;
		if (session.stopped) return;
		if (replaced) {
			if (session.latestCorrection !== replaced.version) return;
			if (typedSession) return endTyped(result);
			if (session.revision !== replaced.version) return;
		} else if (!current()) return;
		// A task the command left alone goes on, as after spoken words.
		const left = !replaced && tasksRun === before && paused;
		const cancelledByPause = !!left && !!left.held && !session.pause;
		const resume = left && !left.ended && !cancelledByPause && left;
		const dropped = cancelledByPause ? pausedTaskCancelled() : undefined;
		if (left && !resume) parked = undefined;
		if (!replaced) resumeWatch();
		const text = [
			lost,
			notice,
			replacedUnclear ? replacementResult(result) : withoutMark(result),
		]
			.filter(Boolean)
			.join(" ");
		// A held start ends no session: the unanswered request is still kept.
		if (typedSession && !resume && result !== heldStart)
			return endTyped([text, dropped].filter(Boolean).join(" "));
		showCaption(text);
		if (!replaced) sayAloud(text);
		const idle = () => {
			state(session.muted ? "needs-you" : "listening");
			label.textContent = session.muted
				? mutedStatus
				: wording("Listening", "Hört zu");
		};
		idle();
		if (result === heldStart) label.textContent = heldStartLabel;
		else if (dropped) label.textContent = dropped;
		if (!resume) return;
		if (session.pause) showHold();
		const after = await runTask(taskOf(resume), version, undefined, {
			paused: resume,
			show: resume.show,
			spoken: !typedSession,
			// Muting ends a spoken task, so one still here was typed.
			...(session.muted && { correctionSteps: resume.sent }),
		});
		if (session.stopped || session.revision !== version) return;
		if (typedSession) return endTyped(after);
		tell(after);
		idle();
	})();
});
async function access(request: boolean) {
	const allowed = teach.checked || (await macVoice.access(request));
	if (session.stopped || capture.disabled) return;
	start.disabled = false;
	start.hidden = allowed && agent;
	document.getElementById("azure")!.hidden = cloud || !!model.value;
	document.getElementById("local")!.hidden = !model.value || hears;
	const updateRun = () => {
		run.hidden = !allowed && !agent && !prompt.value.trim();
		run.disabled = !allowed || !prompt.value.trim();
	};
	updateRun();
	prompt.oninput = updateRun;
	listRecent(allowed, updateRun);
	model.onchange = teach.onchange = () => void access(false);
	updateBackground();
	run.onclick = () => void share(prompt.value.trim());
	start.textContent = allowed
		? wording("Start voice", "Spracheingabe starten")
		: deviceControl
			? wording("Allow Device Control", "Gerätesteuerung erlauben")
			: wording("Enable Accessibility", "Bedienungshilfen aktivieren");
	home.classList.toggle("ready", allowed && !agent);
	start.title = start.textContent;
	run.title = run.textContent ?? "";
	const scope =
		capture.selectedOptions[0]?.text ??
		wording("Main display", "Hauptbildschirm");
	const destination = cloud
		? "Tedix Cloud"
		: model.value
			? wording("your local model", "dein lokales Modell")
			: "Azure";
	document.getElementById("info")!.textContent = agent
		? wording(
				`Run sends the task and screenshots of ${scope} to ${destination}.`,
				`Beim Ausführen erhält ${destination} die Aufgabe und Bildschirmfotos von „${scope}“.`,
			)
		: cloud
			? wording(
					`Task and screenshots of ${scope} → Tedix Cloud. Voice sends mic and screen to Azure (Tedix credits).`,
					`Aufgabe und Bilder von „${scope}“ → Tedix Cloud. Sprache sendet Ton und Bildschirm an Azure (Tedix-Guthaben).`,
				)
			: wording(
					`Voice shares your microphone and ${scope} with ${destination}. Text sends the task and screenshots.`,
					`Bei Sprache erhält ${destination} Mikrofonton und die Ansicht „${scope}“. Bei Text werden Aufgabe und Bildschirmfotos übertragen.`,
				);
	if (previousApp && !sharedWindow() && !agent)
		document.getElementById("info")!.textContent += wording(
			` Starts in ${previousApp}.`,
			` Startet in ${previousApp}.`,
		);
	statusMessage.textContent = !allowed
		? wording(
				`Allow ${deviceControl ? "Device Control and Data Access" : "Accessibility"} in Privacy & Security, or choose “Only show, don't click” in Settings.`,
				`Erlaube ${deviceControl ? "Gerätesteuerung und Datenzugriff" : "Bedienungshilfen"} unter „Datenschutz & Sicherheit“ oder wähle „Nur zeigen, nicht klicken“ in den Einstellungen.`,
			)
		: agent
			? wording(
					"Only run requests you trust. The caller receives the result.",
					"Führe nur vertrauenswürdige Anfragen aus. Das Ergebnis geht an den Auftraggeber.",
				)
			: teach.checked
				? wording(
						"Follow the highlights, then choose Next step.",
						"Folge den Markierungen und wähle dann „Nächster Schritt“.",
					)
				: background.checked
					? wording(
							"Review each action. The window can stay behind other apps.",
							"Bestätige jede Aktion. Das Fenster kann im Hintergrund bleiben.",
						)
					: acts()
						? wording(
								"Acts without asking. Press Stop at any time.",
								"Handelt ohne Rückfrage. Stopp beendet es jederzeit.",
							)
						: routineWindow.checked && !agent
							? wording(
									"Routine actions can run in the active window. Stop ends sharing.",
									"Routineaktionen sind im aktiven Fenster erlaubt. Stopp beendet die Freigabe.",
								)
							: wording(
									"Approve each task for its window. Stop ends sharing.",
									"Du erlaubst jede Aufgabe einmal für ihr Fenster. Stopp beendet sie und die Freigabe.",
								);
	start.onclick = () => void (allowed ? share() : access(true));
	showChip(allowed && !agent);
	fit();
}
/**
 * Under the capsule: what is shared and whether Tedix asks first, always in
 * view. The full text, history and settings open from it.
 */
function showChip(ready: boolean) {
	const chip = document.getElementById("chip")!;
	const note = document.getElementById("chip-note")!;
	chip.hidden = !ready;
	note.textContent = "";
	if (!ready) return;
	const shares = cloud
		? wording(
				"Shares screen · voice: mic, credits",
				"Teilt Bildschirm · Sprache: Mikro, Guthaben",
			)
		: model.value
			? wording("Screen → local model", "Bildschirm → lokales Modell")
			: wording("Shares screen and mic", "Teilt Bildschirm und Mikro");
	const asks = teach.checked
		? wording("Only shows, never clicks", "Zeigt nur, klickt nie")
		: background.checked
			? wording("Review each action", "Jede Aktion bestätigen")
			: acts()
				? wording("Acts without asking", "Handelt ohne Rückfrage")
				: routineWindow.checked
					? wording("Routine actions run unasked", "Routine ohne Rückfrage")
					: wording("Asks before acting", "Fragt vor dem Handeln");
	document.getElementById("chip-text")!.textContent = `${shares} · ${asks}`;
	// The same sentence moves into the details; anything said later shows again.
	note.textContent = statusMessage.textContent;
	statusMessage.textContent = "";
}
window.addEventListener("focus", () => {
	if (!setup.hidden && !start.disabled && !session.stopped) void access(false);
});
prompt.placeholder = wording("Control computer", "Computer steuern");
prompt.addEventListener("input", fit);
// Only the shortcut opens with the keyboard.
if (new URLSearchParams(location.search).has("shortcut")) {
	document.getElementById("home")!.classList.add("ready");
	statusMessage.textContent = "";
	prompt.focus();
}
const details = document.querySelector<HTMLButtonElement>("#details")!;
details.onclick = () => {
	const open = document.body.classList.toggle("expanded");
	details.setAttribute("aria-expanded", String(open));
	fit();
};
const settingsButton = document.getElementById("chip-settings")!;
const closeButton = document.getElementById("chip-close")!;
settingsButton.title = wording("Settings", "Einstellungen");
closeButton.title = wording("Close", "Schließen");
for (const button of [settingsButton, closeButton])
	button.setAttribute("aria-label", button.title);
settingsButton.onclick = () => {
	if (!customize.disabled) configure();
};
closeButton.onclick = () => stopRequest();
void macVoice.options().then((options) => {
	if (options.hasReviseShortcut) revise.title += ` (${macVoice.keys}↩)`;
	if (options.result) {
		void showLateStops();
		const result = document.getElementById("last-result")!;
		// Keep the outcome visible when the full report is folded.
		if (options.report) showReport(runList, options.report, wording, german);
		result.hidden = false;
		const firstLine = withoutMark(options.result).split("\n", 1)[0] ?? "";
		result.textContent = options.continuingJobs
			? `${firstLine}. ${wording(
					"A handed-off job may still be running. To stop it, start Control Mac again and say “Stop the job”, or use Work in Tedix.",
					"Ein übergebener Auftrag läuft möglicherweise weiter. Um ihn anzuhalten, starte Control Mac erneut und sage „Stoppe den Auftrag“ oder nutze die Aufgaben in Tedix.",
				)}`
			: firstLine;
		result.title = german
			? withoutMark(options.result)
			: unmarked(options.result);
		if (options.recap) {
			handoff.value = options.recap;
			document.getElementById("transfer")!.hidden = false;
		}
	}
	if (options.hasShortcut) {
		document.getElementById("stop")!.title = wording(
			`Stop sharing (${macVoice.keys}Space)`,
			`Freigabe beenden (${macVoice.keys}Leertaste)`,
		);
	} else {
		const note = document.getElementById("shortcutNote")!;
		note.textContent = wording(
			`${macVoice.keys}Space is unavailable in ${macVoice.desktopName}. Use the square here to stop.`,
			`${macVoice.keys}Leertaste ist in ${macVoice.desktopName} nicht verfügbar. Klicke zum Stoppen auf das Quadrat.`,
		);
		note.hidden = false;
	}
	if (options.needsSignIn) {
		statusMessage.hidden =
			start.hidden =
			prompt.hidden =
			customize.hidden =
				true;
		run.hidden = run.disabled = false;
		run.textContent = onScreen("Open setup");
		run.onclick = () => void macVoice.openTedix();
		document.getElementById("info")!.textContent = onScreen(
			"Set up Tedix before using Control Mac. Sign in to Tedix Cloud or choose Try on this Mac.",
		);
		return;
	}
	cloud = options.cloud;
	if (cloud) {
		model.hidden = true;
		document.getElementById("provider")!.textContent = wording(
			"Connected to Tedix Cloud",
			"Mit Tedix Cloud verbunden",
		);
	}
	resource.value = options.resource;
	teach.checked = options.teach;
	document.getElementById("actionSettings")!.hidden = !!options.task;
	document.getElementById("routineChoice")!.hidden = !!options.task || acts();
	routineWindow.checked = options.routineWindow;
	slower.checked = options.slower;
	for (const name of options.choices.browser)
		if (name !== "Safari") browser.add(new Option(name, name));
	for (const name of options.choices.editor) editor.add(new Option(name, name));
	browser.value = options.browser;
	editor.value = options.editor;
	deviceControl = options.deviceControl;
	aloud.checked = options.speak;
	sound.checked = options.sound;
	// Only the live voice can listen to it.
	document.getElementById("sound-choice")!.hidden = !cloud;
	hears = options.hears;
	for (const { id, name, chosen } of options.displays ?? []) {
		const option = id ? new Option(name, DISPLAY + id) : capture.options[0]!;
		option.textContent = name;
		if (id) capture.options[capture.length - 1]!.before(option);
		if (chosen) option.selected = true;
	}
	for (const [key, name] of options.hidden ?? []) hide.set(key, name);
	// The live voice of Tedix Cloud answers by itself.
	document.getElementById("aloud")!.hidden = cloud;
	customize.disabled = false;
	for (const id of options.models) model.add(new Option(id, id));
	// Nothing to get for a chosen service, or while another program waits.
	if (!options.model && !options.resource && !options.task)
		offerModel(options.offer);
	if (options.model) {
		if (!options.models.includes(options.model))
			model.add(new Option("Offline · " + options.model, options.model));
		model.value = options.model;
	}
	previousApp = options.previousApp;
	recent = options.recent ?? [];
	if (options.retryText) prompt.value = options.retryText;
	if (options.task) {
		agent = true;
		tour.hidden = true;
		if (options.app) {
			document.getElementById("scopeChoice")!.hidden = false;
			document.getElementById("scopeName")!.textContent = wording(
				`Allow this task in the current ${options.app} window. Steps that send, delete or replace still ask.`,
				`Diese Aufgabe im aktuellen Fenster von ${options.app} erlauben. Vor dem Senden, Löschen oder Ersetzen wird trotzdem gefragt.`,
			);
		}
		prompt.value = options.task;
		prompt.readOnly = true;
		prompt.setAttribute(
			"aria-label",
			wording("Mac task", "Aufgabe für den Mac"),
		);
		document.getElementById("agent-title")!.hidden = false;
		document.getElementById("info")!.textContent = onScreen(
			"A program on this Mac requested control. Run shares the chosen view with the selected model. Stop declines.",
		);
		run.textContent = onScreen("Run request");
	}
	const needsModel =
		!cloud && !options.task && !options.model && !options.resource;
	if (needsModel) {
		configure();
		hint.textContent = wording(
			"Choose a local vision model or enter your Azure resource to continue.",
			"Wähle ein lokales Modell mit Bilderkennung oder gib deine Azure-Ressource ein.",
		);
	}
	if (options.pickWindow) {
		capture.value = "pick";
		if (!needsModel && !options.previousWindow) configure();
		return chooseCapture(options.previousWindow).then(() => {
			if (!needsModel && capture.value === "pick") configure();
		});
	}
	if (needsModel) return;
	if (options.model && !options.models.includes(options.model)) {
		configure();
		hint.textContent = wording(
			"Your local model is offline. Restart it and reopen Control Mac, or choose another model.",
			"Starte das lokale Modell neu und öffne Control Mac erneut oder wähle ein anderes Modell.",
		);
	}
	return access(false);
});
