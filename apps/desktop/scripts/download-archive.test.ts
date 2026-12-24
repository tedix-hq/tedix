/// <reference types="bun-types" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadArchive } from "./download-archive";

test("only verified Bun archives are reused, and corrupt cache entries are replaced", async () => {
	const cache = await mkdtemp(join(tmpdir(), "tedix-bun-cache-test-"));
	const bytes = Buffer.from("pinned Bun archive");
	const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	let body = Buffer.from("incomplete download");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response(body);
		},
	});
	try {
		await assert.rejects(
			downloadArchive(server.url.href, digest, cache),
			/checksum/,
		);
		assert.deepEqual(await readdir(cache), []);
		body = bytes;
		assert.deepEqual(
			await downloadArchive(server.url.href, digest, cache),
			bytes,
		);
		const [archive] = await readdir(cache);
		await writeFile(join(cache, archive), "corrupt archive");
		assert.deepEqual(
			await downloadArchive(server.url.href, digest, cache),
			bytes,
		);
		await server.stop(true);
		assert.deepEqual(
			await downloadArchive(server.url.href, digest, cache),
			bytes,
		);
	} finally {
		server.stop(true);
		await rm(cache, { recursive: true, force: true });
	}
});
