/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "tedix-update-test-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

function updateFolders(): string[] {
	return readdirSync(temp).filter((name) => name.startsWith("tedix-update-"));
}

const body = Buffer.from("zip bytes");
const unpacks: { timeout?: number; signal?: AbortSignal }[] = [];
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
		unpacks.push(options);
		if (options.timeout)
			queueMicrotask(() => callback(new Error("ditto timed out")));
	},
}));

const { downloadPercent, downloadUpdate, readyVersion } =
	await import("./update");

test("an oversized download cancels the response and removes its folder", async () => {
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
		downloadUpdate(
			{
				version: "1.2.3",
				name: "Tedix-1.2.3-darwin-arm64.zip",
				sha256: "0".repeat(64),
				size: chunk.length,
			},
			() => {},
		),
	).rejects.toThrow("The download exceeds its release manifest size");
	expect(cancelled).toBe(true);
	expect(served).toBeLessThan(totalChunks);
	expect(updateFolders()).toEqual([]);
});

test("a short download rejects even when its checksum matches", async () => {
	await expect(
		downloadUpdate(
			{
				version: "1.2.3",
				name: "Tedix-1.2.3-darwin-arm64.zip",
				sha256: createHash("sha256").update(body).digest("hex"),
				size: body.length + 1,
			},
			() => {},
		),
	).rejects.toThrow("The download is smaller than its release manifest size");
	expect(updateFolders()).toEqual([]);
});

test("a stalled unpack rejects, clears downloading and removes its folder", async () => {
	const update = {
		version: "1.2.3",
		name: "Tedix-1.2.3-darwin-arm64.zip",
		sha256: createHash("sha256").update(body).digest("hex"),
		size: body.length,
	};
	await expect(downloadUpdate(update, () => {})).rejects.toThrow(
		"ditto timed out",
	);
	expect(unpacks).toHaveLength(1);
	expect(unpacks[0]?.timeout).toBeGreaterThan(0);
	expect(unpacks[0]?.signal).toBeInstanceOf(AbortSignal);
	expect(downloadPercent()).toBeUndefined();
	expect(readyVersion()).toBeUndefined();
	expect(updateFolders()).toEqual([]);
});
