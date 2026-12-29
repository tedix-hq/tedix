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

const events = new EventEmitter();
const quit = mock(() => {});
mock.module("electron", () => ({
	app: {
		getPath: () => folder,
		getVersion: () => "0.0.0",
		on: events.on.bind(events),
		quit,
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
	leftoverLaunchers,
	stageDetail,
	startBundledLocal,
} = await import("./local-service");

test("local startup logs end at readiness and quit waits for the launcher to close", async () => {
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
	const preventDefault = mock(() => {});
	events.emit("will-quit", { preventDefault });
	events.emit("will-quit", { preventDefault });
	expect(preventDefault).toHaveBeenCalledTimes(2);
	expect(quit).not.toHaveBeenCalled();
	child.emit("close");
	expect(quit).toHaveBeenCalledTimes(1);
	events.emit("will-quit", { preventDefault });
	expect(preventDefault).toHaveBeenCalledTimes(2);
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
	expect(stageDetail("unpack", true, "40%")).toStartWith("Step 1 of 3 · 40%.");
	expect(stageDetail("database", true)).toStartWith("Step 2 of 3.");
	expect(stageDetail("services", true)).toStartWith("Step 3 of 3.");
	// Files already unpacked: no unpacking step to count.
	expect(stageDetail("database", false)).toStartWith("Step 1 of 2.");
});

test("only this app's own leftover launcher is stopped", () => {
	const state = "/Users/a/Library/Application Support/Tedix/Local Workspace";
	const other = state.replace("/Tedix/", "/Tedix Nightly/");
	const launcher = "bin/bun scripts/run-local.ts --demo --no-install";
	expect(
		leftoverLaunchers(
			[
				`  501   501 ${state}/runtime-0.1.1/${launcher}`,
				`  502   501 ${state}/runtime-0.1.1/bin/bun ../../scripts/dev-local.ts`,
				`  503   503 ${other}/runtime-0.1.1/${launcher}`,
				`  504   504 vim ${state}/runtime-0.1.1/${launcher}`,
				"  505   505 bun scripts/run-local.ts --demo",
			].join("\n"),
			state,
		),
	).toEqual([501]);
});
