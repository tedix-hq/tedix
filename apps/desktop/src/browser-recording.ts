import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import type { PageLook } from "./browser-page";
import { saveInDownloads } from "./downloads-folder";
import { pageCaughtUp, scrollInputs } from "./page-drawn";

// A secure origin that needs no server: only the recorder's own session has it.
const RECORDER = "http://localhost";
const MAX_MS = 30 * 60_000;
/** A busy Mac takes seconds to give the first picture. */
const START_MS = 15_000;
const LOOK_MS = 100;
/** A picture can still show the page as it was this long before a look. */
export const SETTLE_MS = 300;
/** The most a tedi's step waits until the video shows it. */
const STEP_MS = 8000;
/** The most a stop waits for the last picture. */
const LAST_WAIT_MS = 10_000;
/** Why no picture could be kept, as the person or tedi reads it. */
const NO_PICTURE =
	"no picture of the page arrived in time. This computer may be very busy.";
const MOVING =
	"the page kept moving, so its password and code fields could not be blacked out for certain.";
const UNCONFIRMED =
	"the page was too slow to confirm where its password and code fields were, so no picture was kept. This computer may be very busy.";
const EMPTY = "no picture of the page could be taken.";
const NO_LOOK = "the page did not say what to black out.";
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A JPEG: a PNG of a large page would hold up the app for much longer. */
const dataUrl = (picture: Electron.NativeImage) =>
	`data:image/jpeg;base64,${picture.toJPEG(90).toString("base64")}`;

export type SavedRecording = { path: string; seconds: number };
/** What the page hides at this moment; null while it must not be recorded. */
type Look = () => Promise<(PageLook & { turn?: number }) | null>;
type Recorder = {
	show: (picture: string, page?: PageLook) => Promise<void>;
	pause: () => void;
	stop: () => void;
};

/**
 * Runs in the recorder's own hidden page. It turns pictures of the recorded
 * tab into one video and hands it over in pieces. Resolves to the seconds
 * recorded once the last piece is handed over.
 *
 * A guarded recording is given each picture with the areas to black out in it.
 * Otherwise the pictures come straight from the tab, and only the last is given.
 */
async function recordVideo(guarded: boolean) {
	const { MediaStreamTrackProcessor, MediaStreamTrackGenerator } =
		globalThis as unknown as {
			MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack }) => {
				readable: ReadableStream<VideoFrame>;
			};
			MediaStreamTrackGenerator: new (init: {
				kind: "video";
			}) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
		};
	const send = (path: string, body?: ArrayBuffer) =>
		fetch(path, { method: "POST", body });
	const output = new MediaStreamTrackGenerator({ kind: "video" });
	const writer = output.writable.getWriter();
	let canvas: OffscreenCanvas | undefined;
	let context: OffscreenCanvasRenderingContext2D | undefined;
	let recorder: MediaRecorder | undefined;
	let sent: Promise<unknown> = Promise.resolve();
	let writing: Promise<unknown> | undefined;
	let recorded = 0;
	let resumed = 0;

	/** Writes the picture as it is now; waits for a write already under way. */
	function write() {
		if (!canvas || recorder?.state !== "recording") return writing;
		return (writing ??= writer
			.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000 }))
			.catch(() => {})
			.then(() => {
				writing = undefined;
			}));
	}
	function pause() {
		if (recorder?.state !== "recording") return;
		recorder.pause();
		recorded += Date.now() - resumed;
	}
	function draw(image: ImageBitmap, page?: PageLook) {
		if (!canvas) {
			// An MP4 video keeps the size it starts with, in even numbers.
			const small = Math.min(1, 1920 / Math.max(image.width, image.height));
			canvas = new OffscreenCanvas(
				(image.width * small) & ~1,
				(image.height * small) & ~1,
			);
			// Every picture is read back; without a real GPU that takes seconds.
			context = canvas.getContext("2d", {
				alpha: false,
				willReadFrequently: true,
			})!;
			const mimeType = ["video/mp4;codecs=avc1", "video/webm"].find((type) =>
				MediaRecorder.isTypeSupported(type),
			);
			recorder = new MediaRecorder(new MediaStream([output]), {
				mimeType,
				videoBitsPerSecond: Math.max(
					2_500_000,
					canvas.width * canvas.height * 1.5,
				),
				// Each piece starts with a whole picture, so a cut video still plays.
				videoKeyFrameIntervalDuration: 2000,
			} as MediaRecorderOptions);
			recorder.addEventListener("dataavailable", ({ data }) => {
				if (data.size)
					sent = sent.then(async () =>
						send("/piece", await data.arrayBuffer()),
					);
			});
			recorder.start(1000);
			resumed = Date.now();
			sent = send(`/started?type=${encodeURIComponent(recorder.mimeType)}`);
		} else if (recorder?.state === "paused") {
			recorder.resume();
			resumed = Date.now();
		}
		const { width, height } = canvas;
		const fit = Math.min(width / image.width, height / image.height);
		const left = (width - image.width * fit) / 2;
		const top = (height - image.height * fit) / 2;
		context!.fillStyle = "#000";
		context!.fillRect(0, 0, width, height);
		context!.drawImage(image, left, top, image.width * fit, image.height * fit);
		const scale = page ? (image.width * fit) / page.width : 0;
		for (const area of page?.hidden ?? [])
			context!.fillRect(
				left + (area.x - 2) * scale,
				top + (area.y - 2) * scale,
				(area.width + 4) * scale,
				(area.height + 4) * scale,
			);
	}

	/** The last picture of the tab is given; none from before may follow it. */
	let given = false;
	async function show(picture: string, page?: PageLook) {
		const image = await createImageBitmap(await (await fetch(picture)).blob());
		// A picture with bars around the page would not match the areas.
		const shape =
			page && (image.width / image.height) * (page.height / page.width);
		given = true;
		if (!shape || Math.abs(shape - 1) < 0.02) draw(image, page);
		image.close();
		// A busy Mac may not run the pace before the next picture.
		await writing;
		await write();
	}
	let stop = () => {};
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	(globalThis as unknown as { recorder: Recorder }).recorder = {
		show,
		pause,
		stop,
	};

	// A page that stands still sends no pictures. At a steady pace its time
	// still counts, also in players that skip a gap between two pieces.
	// A guarded recording gets a few pictures a second and writes each at once;
	// more would only keep a busy Mac from finishing the video.
	const pace = setInterval(() => void write(), 1000 / (guarded ? 5 : 30));
	if (guarded) await stopped;
	else {
		const stream = await navigator.mediaDevices.getDisplayMedia({
			audio: false,
			video: {
				width: { max: 1920 },
				height: { max: 1920 },
				frameRate: { max: 30 },
			},
		});
		const track = stream.getVideoTracks()[0]!;
		const pictures = new MediaStreamTrackProcessor({
			track,
		}).readable.getReader();
		for (;;) {
			const { value: frame } = await Promise.race([
				pictures.read(),
				stopped.then(() => ({ value: undefined })),
			]);
			if (!frame) break;
			const image = await createImageBitmap(frame);
			frame.close();
			if (!given) draw(image);
			image.close();
		}
		track.stop();
	}
	clearInterval(pace);
	if (!recorder) return 0;
	await writing;
	// The last picture stays on for a moment. A busy Mac may not have run the
	// pace once since it arrived, and a single frame is too short to be seen.
	for (let frame = 0; frame < 3; frame++) {
		await write();
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	pause();
	const ended = new Promise((resolve) =>
		recorder!.addEventListener("stop", resolve),
	);
	recorder.stop();
	await ended;
	await sent;
	return recorded / 1000;
}

function recordingName(extension: string) {
	const now = new Date();
	const two = (value: number) => String(value).padStart(2, "0");
	return `Tedix recording ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} at ${[now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(".")}.${extension}`;
}

function startRecording(page: Electron.WebContents, look?: Look) {
	// Never shown. macOS runs a page without a window at its lowest priority, and
	// on a busy Mac such a page loses most of the video.
	const window = new BrowserWindow({
		show: false,
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			devTools: false,
			backgroundThrottling: false,
			partition: randomUUID(),
		},
	});
	const recorder = window.webContents;
	const { session } = recorder;
	const folder = mkdtempSync(join(app.getPath("temp"), "tedix-recording-"));
	const file = join(folder, "video");
	let extension = "mp4";
	let began = 0;
	let ending = false;
	let result: SavedRecording | null | undefined;
	const started = Promise.withResolvers<boolean>();
	let why = NO_PICTURE;
	const saved = Promise.withResolvers<SavedRecording | null>();

	/** Also saves what there is when the app quits in the middle. */
	function finish(seconds = began && (Date.now() - began) / 1000) {
		if (result !== undefined) return;
		result = null;
		ending = true;
		app.off("will-quit", quit);
		page.off("destroyed", stop);
		clearTimeout(limit);
		try {
			if (began)
				result = {
					path: saveInDownloads(file, recordingName(extension)),
					seconds: Math.max(1, Math.round(seconds)),
				};
		} catch {
			// Reported as a recording that could not be saved.
		}
		rmSync(folder, { recursive: true, force: true });
		started.resolve(false);
		saved.resolve(result);
		if (!window.isDestroyed()) window.destroy();
	}
	const quit = () => finish();
	const run = (code: string) =>
		recorder.isDestroyed()
			? Promise.resolve()
			: recorder.executeJavaScript(code).catch(() => {});
	/** When the picture in the video now was begun, and who waits for a newer. */
	let shows = 0;
	let waiting = 0;
	/** What the last look found, and since when the page has looked so. */
	let seen = "";
	let since = 0;
	async function lookNow() {
		const found = JSON.stringify(await look!().catch(() => null));
		if (found !== seen) since = Date.now();
		if (seen && found !== seen) why = MOVING;
		seen = found;
		return found;
	}
	/**
	 * Takes a picture of a guarded page. It is recorded only when the page has
	 * looked the same from a while before it until after it, so the areas to
	 * black out are where the picture has them. False while the page moves, or
	 * when the look after it cannot be trusted to be as new as the picture.
	 */
	async function takePicture() {
		const from = Date.now();
		const inputs = scrollInputs(page);
		const before = await lookNow();
		if (before !== "null" && Date.now() - since < SETTLE_MS) return false;
		const picture =
			before !== "null" &&
			(await page.capturePage(undefined, { stayHidden: true }));
		if (picture && !(await pageCaughtUp(page))) {
			why = UNCONFIRMED;
			return false;
		}
		const after = picture && (await lookNow());
		if (!picture || after === "null") {
			why = NO_LOOK;
			await run("globalThis.recorder?.pause()");
			shows = from;
			return true;
		}
		const same = before === after && inputs === scrollInputs(page);
		if (!same) why = MOVING;
		else if (picture.isEmpty()) why = EMPTY;
		else {
			await run(`globalThis.recorder?.show("${dataUrl(picture)}", ${after})`);
			shows = from;
		}
		return same;
	}
	/** The picture the watch is taking now. */
	let taking: Promise<unknown> = Promise.resolve();
	/** The page as it is now ends the video, so the last step is in it. */
	async function takeLastPicture() {
		await taking;
		// The last step may have happened but not been drawn yet.
		await pageCaughtUp(page);
		if (look)
			for (let tries = 0; tries < 6 && !(await takePicture()); tries++)
				await delay(200);
		else {
			const picture = await page.capturePage(undefined, { stayHidden: true });
			if (!picture.isEmpty())
				await run(`globalThis.recorder?.show("${dataUrl(picture)}")`);
		}
	}
	let stopping = false;
	/** A stop that comes before the first picture waits for it, not for ever. */
	async function stop() {
		if (ending || stopping) return;
		stopping = true;
		if (!began && !page.isDestroyed())
			await Promise.race([started.promise, delay(START_MS)]);
		if (ending || result !== undefined) return;
		if (!began) return finish();
		ending = true;
		void Promise.race([
			takeLastPicture().catch(() => {}),
			delay(LAST_WAIT_MS),
		]).then(() => {
			void run("recorder.stop()");
			// In case the recorder does not answer; a busy Mac answers late.
			setTimeout(finish, 20_000);
		});
	}
	const limit = setTimeout(stop, MAX_MS);
	app.once("will-quit", quit);
	page.once("destroyed", stop);
	recorder.once("render-process-gone", quit);

	session.setPermissionCheckHandler(() => false);
	session.setPermissionRequestHandler((_contents, permission, callback) =>
		callback(permission === "display-capture"),
	);
	session.setDisplayMediaRequestHandler((_request, callback) =>
		callback(page.isDestroyed() ? {} : { video: page.mainFrame }),
	);
	session.protocol.handle("http", async (request) => {
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/started") {
			if (searchParams.get("type")?.startsWith("video/webm"))
				extension = "webm";
			began = Date.now();
			started.resolve(true);
		}
		if (pathname === "/piece") {
			const piece = Buffer.from(await request.arrayBuffer());
			if (result === undefined) appendFileSync(file, piece, { mode: 0o600 });
		}
		return new Response("<!doctype html>", {
			headers: { "Content-Type": "text/html" },
		});
	});

	async function watch() {
		while (!ending) {
			const from = Date.now();
			taking = takePicture().catch(() => {});
			await taking;
			// A large page takes longer to picture, and needs time for itself,
			// unless a step waits to be seen.
			const next = Date.now() + 2 * (Date.now() - from);
			await delay(LOOK_MS);
			while (!waiting && !ending && Date.now() < next) await delay(LOOK_MS);
		}
	}
	void recorder
		.loadURL(RECORDER)
		.then(() => {
			const video = recorder.executeJavaScript(
				`(${recordVideo.toString()})(${Boolean(look)})`,
				true,
			) as Promise<number>;
			if (look) void watch();
			return video;
		})
		.then(finish, quit);
	return {
		/** False when no picture of the page could be kept; `why` says why. */
		started: Promise.race([
			started.promise,
			delay(START_MS).then(() => {
				if (!began) finish();
				return began > 0;
			}),
		]),
		saved: saved.promise,
		get why() {
			return why;
		},
		/**
		 * Waits until the video shows the page as it is after a step, so steps in
		 * quick succession are all in it. A page that keeps moving is not waited
		 * for longer than this.
		 */
		async step(ms: number) {
			// A picture begun sooner may still show the page before the step.
			const drawn = Date.now() + SETTLE_MS;
			const until = Date.now() + Math.min(ms, STEP_MS);
			waiting++;
			while (!ending && shows < drawn && Date.now() < until) await delay(50);
			waiting--;
		},
		/** Until the next picture. */
		pause: () => void run("globalThis.recorder?.pause()"),
		stop() {
			void stop();
			return saved.promise;
		},
	};
}

/** The one recording a tab can have at a time. */
export function tabRecorder(
	page: Electron.WebContents,
	/** Recording began, or it ended with what was saved; null for nothing. */
	onChange: (saved?: SavedRecording | null) => void,
) {
	let current: ReturnType<typeof startRecording> | null = null;
	return {
		get current() {
			return current;
		},
		/**
		 * Records until stopped, for 30 minutes at most. With `look`, it leaves
		 * out what a tedi must not see. When nothing could be recorded it gives
		 * the reason as a sentence, or null while another recording runs.
		 */
		async start(look?: Look) {
			if (current) return null;
			const recording = startRecording(page, look);
			current = recording;
			onChange();
			void recording.saved.then((saved) => {
				current = null;
				onChange(saved);
			});
			return (await recording.started) ? recording : recording.why;
		},
		stop: () => current?.stop(),
	};
}
export type TabRecorder = ReturnType<typeof tabRecorder>;
