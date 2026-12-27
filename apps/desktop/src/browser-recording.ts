import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	constants,
	copyFileSync,
	mkdtempSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { app, WebContentsView } from "electron";
import type { PageLook } from "./browser-page";

// A secure origin that needs no server: only the recorder's own session has it.
const RECORDER = "http://localhost";
const MAX_MS = 30 * 60_000;
const START_MS = 5000;
const LOOK_MS = 100;
/** A picture can reach the recorder this much later than the page showed it. */
const SETTLE_MS = 300;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type SavedRecording = { path: string; seconds: number };
/** What the page hides at this moment; null while it must not be recorded. */
type Look = () => Promise<PageLook | null>;
type Recorder = {
	look: (from: number, to: number, page: PageLook | null) => void;
	stop: () => void;
};

/**
 * Runs in the recorder's own hidden page. It turns the pictures of the recorded
 * tab into one video and hands it over in pieces. Resolves to the seconds
 * recorded once the last piece is handed over.
 *
 * A guarded recording takes a picture only when the page looked the same just
 * before and after it, so the areas to black out are where the picture has them.
 */
async function recordVideo(guarded: boolean, settle: number) {
	type Picture = {
		image: ImageBitmap;
		at: number;
		/** When the next picture came; until then the page still looked so. */
		until: number;
	};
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
	const stream = await navigator.mediaDevices.getDisplayMedia({
		audio: false,
		video: {
			width: { max: 1920 },
			height: { max: 1920 },
			frameRate: { max: guarded ? 10 : 30 },
		},
	});
	const track = stream.getVideoTracks()[0]!;
	const pictures = new MediaStreamTrackProcessor({
		track,
	}).readable.getReader();
	const output = new MediaStreamTrackGenerator({ kind: "video" });
	const writer = output.writable.getWriter();
	let canvas: OffscreenCanvas | undefined;
	let context: OffscreenCanvasRenderingContext2D | undefined;
	let recorder: MediaRecorder | undefined;
	let sent: Promise<unknown> = Promise.resolve();
	let writing = false;
	let recorded = 0;
	let resumed = 0;

	async function write() {
		if (!canvas || writing || recorder?.state !== "recording") return;
		writing = true;
		await writer
			.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000 }))
			.catch(() => {});
		writing = false;
	}
	function pause() {
		if (recorder?.state !== "recording") return;
		recorder.pause();
		recorded += Date.now() - resumed;
	}
	function draw(image: ImageBitmap, page?: PageLook) {
		if (!canvas) {
			// An MP4 video keeps the size it starts with, in even numbers.
			canvas = new OffscreenCanvas(image.width & ~1, image.height & ~1);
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

	let waiting: Picture[] = [];
	let known: string | null = null;
	/** The page looks as it does now since then. */
	let since = 0;
	function look(from: number, to: number, page: PageLook | null) {
		const next = page && JSON.stringify(page);
		if (next !== known || !next) since = to;
		known = next;
		if (!page) pause();
		let ready: Picture | undefined;
		waiting = waiting.filter((picture) => {
			const { image, at, until } = picture;
			const start = Math.max(at, since + settle);
			// A picture with bars around the page would not match the areas.
			const whole =
				page &&
				Math.abs(
					(image.width / image.height) * (page.height / page.width) - 1,
				) < 0.02;
			if (whole && start <= Math.min(until, from)) {
				ready?.image.close();
				ready = picture;
				return false;
			}
			if (until > since + settle) return true;
			image.close();
			return false;
		});
		if (!ready) return;
		draw(ready.image, page!);
		// Without a newer one it still shows the page, also after a pause.
		if (ready.until === Infinity) waiting.push(ready);
		else ready.image.close();
	}
	let stop = () => track.stop();
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	(globalThis as unknown as { recorder: Recorder }).recorder = { look, stop };

	// A page that stands still sends no pictures. At a steady pace its time
	// still counts, also in players that skip a gap between two pieces.
	const pace = setInterval(() => void write(), 1000 / 30);
	for (;;) {
		const { value: frame } = await Promise.race([
			pictures.read(),
			stopped.then(() => ({ value: undefined })),
		]);
		if (!frame) break;
		const at = Date.now();
		const image = await createImageBitmap(frame);
		frame.close();
		if (!guarded) {
			draw(image);
			image.close();
			continue;
		}
		const last = waiting.at(-1);
		if (last) last.until = Math.min(last.until, at);
		waiting.push({ image, at, until: Infinity });
		if (waiting.length > 10) waiting.shift()!.image.close();
	}
	clearInterval(pace);
	track.stop();
	if (!recorder) return 0;
	await write();
	await new Promise((resolve) => setTimeout(resolve, 100));
	pause();
	const ended = new Promise((resolve) =>
		recorder!.addEventListener("stop", resolve),
	);
	recorder.stop();
	await ended;
	await sent;
	return recorded / 1000;
}

/** Puts the video in Downloads without replacing or reading anything there. */
function saveInDownloads(file: string, extension: string) {
	const now = new Date();
	const two = (value: number) => String(value).padStart(2, "0");
	const name = `Tedix recording ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} at ${[now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(".")}`;
	for (let copy = 1; ; copy++) {
		const path = join(
			app.getPath("downloads"),
			`${name}${copy > 1 ? ` (${copy})` : ""}.${extension}`,
		);
		try {
			copyFileSync(file, path, constants.COPYFILE_EXCL);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || copy > 99)
				throw error;
		}
	}
}

function startRecording(page: Electron.WebContents, look?: Look) {
	const view = new WebContentsView({
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			devTools: false,
			backgroundThrottling: false,
			partition: randomUUID(),
		},
	});
	const recorder = view.webContents;
	const { session } = recorder;
	const folder = mkdtempSync(join(app.getPath("temp"), "tedix-recording-"));
	const file = join(folder, "video");
	let extension = "mp4";
	let began = 0;
	let ending = false;
	let result: SavedRecording | null | undefined;
	const started = Promise.withResolvers<boolean>();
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
					path: saveInDownloads(file, extension),
					seconds: Math.max(1, Math.round(seconds)),
				};
		} catch {
			// Reported as a recording that could not be saved.
		}
		rmSync(folder, { recursive: true, force: true });
		started.resolve(false);
		saved.resolve(result);
		if (!recorder.isDestroyed()) view.webContents.close();
	}
	const quit = () => finish();
	const run = (code: string) =>
		recorder.isDestroyed()
			? Promise.resolve()
			: recorder.executeJavaScript(code).catch(() => {});
	function stop() {
		if (ending) return;
		if (!began) return finish();
		ending = true;
		void run("recorder.stop()");
		// In case the recorder does not answer.
		setTimeout(finish, 5000);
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
			const seen = await look!().catch(() => null);
			const to = Date.now();
			await run(
				`globalThis.recorder?.look(${from}, ${to}, ${JSON.stringify(seen)})`,
			);
			// A large page takes longer to look at, and needs time for itself.
			await delay(Math.max(LOOK_MS, 2 * (to - from)));
		}
	}
	void recorder
		.loadURL(RECORDER)
		.then(() => {
			if (look) void watch();
			return recorder.executeJavaScript(
				`(${recordVideo.toString()})(${Boolean(look)}, ${SETTLE_MS})`,
				true,
			) as Promise<number>;
		})
		.then(finish, quit);
	return {
		/** False when no picture of the page could be taken. */
		started: Promise.race([
			started.promise,
			delay(START_MS).then(() => {
				if (!began) finish();
				return began > 0;
			}),
		]),
		saved: saved.promise,
		stop() {
			stop();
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
		 * out what a tedi must not see. Null when nothing could be recorded.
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
			return (await recording.started) ? recording : null;
		},
		stop: () => current?.stop(),
	};
}
export type TabRecorder = ReturnType<typeof tabRecorder>;
