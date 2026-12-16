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

const { cloudflareSignedOut, startBundledLocal } =
	await import("./local-service");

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
	const failed = (stdout: string, extra = {}) =>
		Object.assign(new Error("Command failed: wrangler whoami --json"), {
			code: 1,
			stdout,
			stderr: "",
			...extra,
		});
	expect(cloudflareSignedOut(failed('\n{"loggedIn":false}\n'))).toBe(true);
	for (const error of [
		failed("", { stderr: "TypeError: wrangler crashed" }),
		failed("", { code: null, killed: true, signal: "SIGTERM" }),
		failed("not json"),
		failed('{"loggedIn":true}'),
		new SyntaxError("Unexpected token"),
	])
		expect(cloudflareSignedOut(error)).toBe(false);
});
