/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

const folder = await mkdtemp(join(tmpdir(), "tedix-local-service-"));
afterAll(() => rm(folder, { recursive: true, force: true }));
Object.defineProperty(process, "resourcesPath", {
	configurable: true,
	value: folder,
});

mock.module("electron", () => ({
	app: {
		getPath: () => folder,
		getVersion: () => "0.0.0",
		on: () => {},
	},
}));

const child = Object.assign(new EventEmitter(), {
	stdout: new PassThrough(),
	stderr: new PassThrough(),
});
const readyMarker = "Tedix OS: http://localhost:3030\n";
mock.module("node:child_process", () => ({
	execFile: (
		_file: string,
		_args: string[],
		_options: unknown,
		callback: (error: null, stdout: string, stderr: string) => void,
	) => callback(null, "v24.0.0\n", ""),
	spawn: () => {
		queueMicrotask(() => {
			child.stderr.write("startup diagnostic\n");
			child.stdout.write(readyMarker);
		});
		return child;
	},
}));

const openLog = createWriteStream;
let log: WriteStream;
mock.module("node:fs", () => ({
	createWriteStream: (...args: Parameters<typeof openLog>) =>
		(log = openLog(...args)),
}));

const {
	cloudflareSignedOut,
	migrationProgress,
	stageDetail,
	startBundledLocal,
} = await import("./local-service");

test("startup.log keeps startup diagnostics but excludes output after readiness", async () => {
	const state = join(folder, "Local Workspace");
	const runtime = join(state, "runtime-0.0.0");
	await mkdir(join(runtime, "bin"), { recursive: true });
	await writeFile(join(runtime, "bin", "bun"), "");
	await writeFile(join(runtime, "source-sha"), "a".repeat(40));

	await startBundledLocal(() => {});
	child.stdout.write("runtime stdout\n");
	child.stderr.write("runtime stderr\n");
	expect(child.stdout.readableFlowing).toBe(true);
	expect(child.stderr.readableFlowing).toBe(true);
	child.emit("close");
	await finished(log);

	expect(await readFile(join(state, "startup.log"), "utf8")).toBe(
		`startup diagnostic\n${readyMarker}`,
	);
});

test("only Wrangler's signed-out answer leads to the Cloudflare sign-in prompt", () => {
	expect(cloudflareSignedOut({ stdout: '\n{"loggedIn":false}\n' })).toBe(true);
	for (const stdout of ["", "not json", '{"loggedIn":true}']) {
		expect(cloudflareSignedOut({ stdout })).toBe(false);
	}
	expect(cloudflareSignedOut(new SyntaxError())).toBe(false);
});

test("slow first-start stages say which step they are on and how far along", () => {
	expect(stageDetail("unpack", true, "40%")).toStartWith("Step 1 of 4 · 40%.");
	expect(stageDetail("database", true)).toStartWith("Step 2 of 4.");
	expect(stageDetail("services", true)).toStartWith("Step 4 of 4.");
	// Files already unpacked: no unpacking step to count.
	expect(stageDetail("database", false)).toStartWith("Step 1 of 3.");
	expect(
		migrationProgress(
			"→ Applying database migrations (0 of 649)\n→ Applying database migrations (50 of 649)\n→ Configuring",
		),
	).toEqual({ applied: 50, total: 649 });
	expect(migrationProgress("→ Building the Tedix OS Worker")).toBeUndefined();
});
