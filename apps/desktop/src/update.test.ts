/// <reference types="bun-types" />
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
		_file: string,
		_args: string[],
		options: { timeout?: number; signal?: AbortSignal },
		callback: (error: Error | null) => void,
	) => {
		unpacks.push(options.signal);
		if (options.timeout && options.timeout > 0)
			queueMicrotask(() => callback(unpackTimeout));
	},
}));

const { downloadPercent, downloadUpdate, readyVersion } =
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
