import { showUnsavedWords } from "./unsaved-words-notice";

/** A running app, as the page that shows it needs to know it to leave safely. */
export interface OpenFrame {
	/** The app holds changes that are not saved yet. */
	unsaved: boolean;
	/** Calls the app still waits for. */
	calls: number;
	/** The files it has open. */
	files: Set<string>;
	/** Ask the app to save what it holds, now. */
	handOver(): void;
}

const CHECK_MS = 50;
/** What was typed just before leaving may still be on its way here. */
const GRACE_MS = 300;
/** How long an app may go on saving out of sight. */
const FINISH_MS = 15_000;
/** How long opening the same file again waits for that save. */
const REOPEN_MS = 3_000;

const frames = new Set<OpenFrame>();
/** Apps nobody sees any more that are still saving. */
const finishing = new Map<OpenFrame, { done: Promise<void>; stop(): void }>();

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function askFirst(event: BeforeUnloadEvent) {
	const unsaved = [...frames].filter((frame) => frame.unsaved);
	if (!unsaved.length) return;
	for (const frame of unsaved) frame.handOver();
	// The Mac app saves before it closes a page and never asks: a question
	// there would hold up a quit or an update.
	if (!navigator.userAgent.includes("TedixDesktop/")) event.preventDefault();
}

/** Until it is closed, the page asks before it goes away with unsaved changes. */
export function openFrame(frame: OpenFrame): () => void {
	frames.add(frame);
	window.addEventListener("beforeunload", askFirst);
	Object.assign(window, { tedixSaveOpenFiles: saveOpenFiles });
	return () => {
		frames.delete(frame);
		if (!frames.size) window.removeEventListener("beforeunload", askFirst);
	};
}

async function saved(frame: OpenFrame, limit: number, stopped = () => false) {
	frame.handOver();
	const start = Date.now();
	const pending = () => frame.unsaved || frame.calls > 0;
	do await sleep(CHECK_MS);
	while (
		!stopped() &&
		(Date.now() - start < GRACE_MS || (pending() && Date.now() - start < limit))
	);
	return !frame.unsaved;
}

/**
 * The person left the app: let it save out of sight, then `close` it. Words
 * it could not save are shown on the page the person is on by then.
 */
export function finishFrame(frame: OpenFrame, close: () => void): void {
	let stopped = false;
	const done = (async () => {
		// The page being left may still be closing its connections.
		await sleep(0);
		const ok = await saved(frame, FINISH_MS, () => stopped);
		finishing.delete(frame);
		close();
		// Opened again meanwhile: the words are in the copy kept for that.
		if (!ok && !stopped) for (const id of frame.files) showUnsavedWords(id);
	})();
	finishing.set(frame, {
		done,
		stop: () => {
			stopped = true;
		},
	});
}

/**
 * Before a file is read again: the same file left a moment ago is saved first,
 * or its last words would be missing here, or be brought in twice.
 */
export function finishedFiles(
	files: ReadonlySet<string>,
): Promise<unknown> | undefined {
	const same = [...finishing].filter(([frame]) =>
		[...frame.files].some((id) => files.has(id)),
	);
	if (!same.length) return undefined;
	return Promise.all(
		same.map(async ([, { done, stop }]) => {
			await Promise.race([done, sleep(REOPEN_MS)]);
			stop();
			await done;
		}),
	);
}

/**
 * Save every open file now; false when one could not be saved in time.
 * Undefined when no file is open, so there is nothing to wait for. The Mac
 * app calls it on the page as `tedixSaveOpenFiles`.
 */
export function saveOpenFiles(): Promise<boolean> | undefined {
	const open = [...frames].filter((frame) => frame.files.size);
	if (!open.length) return undefined;
	return Promise.all(open.map((frame) => saved(frame, REOPEN_MS))).then(
		(results) => results.every(Boolean),
	);
}

/** Whether an app can go on running after the page that shows it is left. */
export const canMoveFrames = () =>
	typeof Element !== "undefined" && "moveBefore" in Element.prototype;

/**
 * Safari ends an app as soon as its page goes, so there a page with unsaved
 * changes is left once they are saved: usually well under a second.
 */
export async function saveBeforeNavigation(): Promise<false> {
	if ([...frames].some((frame) => frame.unsaved)) await saveOpenFiles();
	return false;
}

/** Go to another page or organization, with open files saved first. */
export function leaveTo(url: string): void {
	const saving = saveOpenFiles();
	if (saving) void saving.then(() => window.location.assign(url));
	else window.location.assign(url);
}
