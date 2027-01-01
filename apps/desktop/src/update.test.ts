/// <reference types="bun-types" />
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "tedix-update-test-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const body = Buffer.from("zip bytes");
const update = {
	version: "1.2.3",
	name: "Tedix-1.2.3-darwin-arm64.zip",
	sha256: createHash("sha256").update(body).digest("hex"),
	size: body.length,
};
const unpackTimeout = new Error("ditto timed out");
const unpacks: (AbortSignal | undefined)[] = [];
/** What the next unpacks do; without one, ditto stalls. */
let unpack: ((folder: string) => Error | null) | undefined;
let free = 10e9;
const fetchDownload = mock(async () => new Response(body));

mock.module("electron", () => ({
	app: {
		getPath: () => temp,
		getVersion: () => "1.0.0",
		isPackaged: true,
	},
	net: { fetch: fetchDownload },
}));

const childProcess = await import("node:child_process");
mock.module("node:child_process", () => ({
	...childProcess,
	// A stalled ditto only ends because execFile was given a timeout.
	execFile: (
		file: string,
		args: string[],
		options: { timeout?: number; signal?: AbortSignal },
		callback: (error: Error | null) => void,
	) => {
		// Only unpacking is watched; the new app also runs once.
		if (!file.endsWith("ditto")) return callback(null as never);
		unpacks.push(options.signal);
		if (unpack) return callback(unpack(args[3]!) as Error);
		if (options.timeout && options.timeout > 0)
			queueMicrotask(() => callback(unpackTimeout));
	},
}));

const updateProblem = { ...(await import("./update-problem")) };
mock.module("./update-problem", () => ({
	...updateProblem,
	freeBytes: () => free,
}));
const { problemOf, problemText } = updateProblem;
const { discardOutdatedUpdate, downloadPercent, downloadUpdate, readyVersion } =
	await import("./update");

afterEach(() => {
	unpacks.length = 0;
	expect(downloadPercent()).toBeUndefined();
	expect(readyVersion()).toBeUndefined();
	const entries = readdirSync(temp, { withFileTypes: true });
	expect(entries.filter((entry) => entry.isDirectory())).toEqual([]);
});

test("an oversized download cancels the response before it finishes", async () => {
	const chunk = new Uint8Array(64 * 1024);
	const totalChunks = 64;
	let served = 0;
	let cancelled = false;
	fetchDownload.mockImplementationOnce(
		async () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						controller.enqueue(chunk);
						if (++served === totalChunks) controller.close();
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "content-length": String(chunk.length * totalChunks) } },
			),
	);
	await expect(
		downloadUpdate({ ...update, size: chunk.length }, () => {}),
	).rejects.toThrow();
	expect(cancelled).toBe(true);
	expect(served).toBeLessThan(totalChunks);
	expect(unpacks).toHaveLength(0);
});

test("a short download rejects even when its checksum matches", async () => {
	await expect(
		downloadUpdate({ ...update, size: body.length + 1 }, () => {}),
	).rejects.toThrow();
	expect(unpacks).toHaveLength(0);
});

test("a stalled unpack propagates the timeout", async () => {
	await expect(downloadUpdate(update, () => {})).rejects.toBe(unpackTimeout);
	expect(unpacks).toEqual([expect.any(AbortSignal)]);
});

const failureOf = (done: Promise<void>) =>
	done.then(
		() => undefined,
		(error: unknown) => problemOf(error),
	);

test("too little space is named before anything is downloaded", async () => {
	free = 1_000_000;
	fetchDownload.mockClear();
	const problem = await failureOf(downloadUpdate(update, () => {}));
	free = 10e9;
	expect(fetchDownload).not.toHaveBeenCalled();
	expect(problem?.kind).toBe("space");
	expect(problemText(problem!, "en-US")?.text).toBe("Disk full · Free 50 MB");
	expect(problemText(problem!, "de-DE")?.text).toBe(
		"Speicher voll · 50 MB fehlen",
	);
});

/** Where a download waits for room to unpack it. */
const keptFolder = join(temp, "Tedix-kept-update");

test("an unpack without space keeps the checked download for the next try", async () => {
	fetchDownload.mockClear();
	unpack = (folder) => {
		writeFileSync(join(folder, "half unpacked"), "");
		return new Error("ditto: x: No space left on device");
	};
	expect((await failureOf(downloadUpdate(update, () => {})))?.kind).toBe(
		"space",
	);
	// Only the download stays: no half-unpacked folder.
	expect(readdirSync(keptFolder)).toEqual([`${update.sha256}.zip`]);
	expect(
		readdirSync(temp).filter((name) => name.startsWith("tedix-update-")),
	).toEqual([]);

	unpack = (to) => {
		const contents = join(to, "Tedix.app", "Contents");
		mkdirSync(contents, { recursive: true });
		writeFileSync(join(contents, "Info.plist"), "");
		return null;
	};
	await downloadUpdate(update, () => {});
	unpack = undefined;
	expect(fetchDownload).toHaveBeenCalledTimes(1);
	expect(readyVersion()).toBe(update.version);
	discardOutdatedUpdate(undefined);
});

test("a kept download that changed on disk is downloaded again", async () => {
	fetchDownload.mockClear();
	unpack = () => new Error("ditto: x: No space left on device");
	await failureOf(downloadUpdate(update, () => {}));
	writeFileSync(join(keptFolder, `${update.sha256}.zip`), "changed");
	unpack = () => new Error("ditto: not a zip");
	expect((await failureOf(downloadUpdate(update, () => {})))?.kind).toBe(
		"damaged",
	);
	unpack = undefined;
	expect(fetchDownload).toHaveBeenCalledTimes(2);
});

test("no connection has its own text", async () => {
	fetchDownload.mockImplementationOnce(async () => {
		throw new Error("net::ERR_INTERNET_DISCONNECTED");
	});
	expect((await failureOf(downloadUpdate(update, () => {})))?.kind).toBe(
		"connection",
	);
});
