/// <reference types="bun-types" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadBun } from "./download-bun";

test("only verified Bun archives are reused, and corrupt cache entries are replaced", async () => {
	const cache = await mkdtemp(join(tmpdir(), "tedix-bun-cache-test-"));
	const bytes = Buffer.from("pinned Bun archive");
	const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	let requests = 0;
	let body = Buffer.from("incomplete download");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			requests++;
			return new Response(body);
		},
	});
	try {
		await assert.rejects(
			downloadBun(server.url.href, digest, cache),
			/checksum/,
		);
		assert.deepEqual(await readdir(cache), []);
		body = bytes;
		assert.deepEqual(await downloadBun(server.url.href, digest, cache), bytes);
		assert.deepEqual(await downloadBun(server.url.href, digest, cache), bytes);
		assert.equal(requests, 2);
		await writeFile(join(cache, `${digest.slice(7)}.zip`), "corrupt archive");
		assert.deepEqual(await downloadBun(server.url.href, digest, cache), bytes);
		assert.equal(requests, 3);
	} finally {
		server.stop(true);
		await rm(cache, { recursive: true, force: true });
	}
});
