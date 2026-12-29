/// <reference types="bun-types" />
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "tedix-next-runtime-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
Object.defineProperty(process, "resourcesPath", {
	configurable: true,
	value: join(folder, "installed"),
});
mock.module("electron", () => ({
	app: {
		getPath: () => folder,
		getVersion: () => "1.0.0",
		on: () => {},
	},
}));
const { discardNextRuntime, prepareNextRuntime, removeOldRuntimes } =
	await import("./local-service");

const state = join(folder, "Local Workspace");
const bundle = join(folder, "Tedix.app");
const archive = join(bundle, "Contents/Resources/local-workspace.tar.gz");
const running = new AbortController().signal;

beforeEach(() => {
	for (const path of [state, bundle])
		rmSync(path, { recursive: true, force: true });
	const files = join(folder, "files");
	mkdirSync(join(files, "bin"), { recursive: true });
	writeFileSync(join(files, "bin", "bun"), "new");
	mkdirSync(join(bundle, "Contents/Resources"), { recursive: true });
	execFileSync("/usr/bin/tar", ["-czf", archive, "-C", files, "."]);
	mkdirSync(join(state, "runtime-1.0.0", "bin"), { recursive: true });
	writeFileSync(join(state, "runtime-1.0.0", "bin", "bun"), "old");
});

/** The name version 2.0.0 looks for when it starts. */
const next = () => {
	const { size, mtimeMs } = statSync(archive);
	return `runtime-2.0.0-${size}-${Math.trunc(mtimeMs)}`;
};

test("a prepared update survives the clean-up until it is withdrawn", async () => {
	await prepareNextRuntime(bundle, "2.0.0", running);
	await removeOldRuntimes();
	expect(readdirSync(state).toSorted()).toEqual(["runtime-1.0.0", next()]);
	await discardNextRuntime();
	expect(readdirSync(state)).toEqual(["runtime-1.0.0"]);
});

test("an interrupted unpack or a full disk leaves only the version in use", async () => {
	await prepareNextRuntime(bundle, "2.0.0", AbortSignal.abort());
	writeFileSync(archive, "cut off");
	await prepareNextRuntime(bundle, "2.0.0", running);
	// More than this disk has room for.
	truncateSync(archive, 2 ** 42);
	await prepareNextRuntime(bundle, "2.0.0", running);
	expect(readdirSync(state)).toEqual(["runtime-1.0.0"]);
});

test("a computer that never opened Tedix on this Mac unpacks nothing", async () => {
	rmSync(join(state, "runtime-1.0.0"), { recursive: true });
	await prepareNextRuntime(bundle, "2.0.0", running);
	expect(readdirSync(state)).toEqual([]);
});
