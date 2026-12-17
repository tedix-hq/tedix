import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadPublishedPlugin } from "./opencode-config";

it("cancels an oversized plugin download before tar and removes the partial archive", async () => {
	const target = mkdtempSync(join(tmpdir(), "opencode-download-"));
	const originalPath = process.env.PATH;
	try {
		writeFileSync(
			join(target, "tar"),
			'#!/bin/sh\necho invoked > "$4/tar-ran"\n',
			{
				mode: 0o700,
			},
		);
		process.env.PATH = target;
		const chunk = new Uint8Array(1024 * 1024);
		let chunks = 0;
		let cancelled = false;
		const body = new ReadableStream({
			pull(controller) {
				if (chunks++ === 52) controller.close();
				else controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});

		await expect(
			downloadPublishedPlugin(target, async (_url, init) => {
				expect(init.redirect).toBe("error");
				return new Response(body);
			}),
		).rejects.toThrow("The Tedix plugin archive exceeds 50 MiB");
		expect(cancelled).toBe(true);
		expect(existsSync(join(target, "tar-ran"))).toBe(false);
		expect(existsSync(join(target, ".download.tar.gz"))).toBe(false);
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(target, { recursive: true, force: true });
	}
});
