/// <reference types="bun-types" />
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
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
const fetchAsset = mock(async (_url: string): Promise<Response> => {
	throw new Error("Unexpected download");
});
mock.module("electron", () => ({
	net: { fetch: fetchAsset },
	app: {
		getPath: () => folder,
		getVersion: () => "1.0.0",
		on: () => {},
	},
}));
const {
	discardNextRuntime,
	prepareNextRuntime,
	prepareRuntime,
	removeOldRuntimes,
} = await import("./local-service");

const state = join(folder, "Local Workspace");
const bundle = join(folder, "Tedix.app");
const archive = join(bundle, "Contents/Resources/local-workspace.tar.gz");
const running = new AbortController().signal;

beforeEach(() => {
	fetchAsset.mockClear();
	for (const path of [state, bundle, process.resourcesPath])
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

function offerWorkspace(
	bytes: Buffer,
	response: Response,
	sha256 = createHash("sha256").update(bytes).digest("hex"),
) {
	const name = `Tedix-1.0.0-local-workspace-darwin-${process.arch}.tar.gz`;
	const release = "https://downloads.tedix.dev/desktop/releases/1.0.0";
	fetchAsset.mockImplementationOnce(async (url) => {
		expect(url).toBe(`${release}/manifest.json`);
		return Response.json({
			version: "1.0.0",
			assets: [{ name, size: bytes.length, sha256 }],
		});
	});
	fetchAsset.mockImplementationOnce(async (url) => {
		expect(url).toBe(`${release}/${name}`);
		return response;
	});
}

test("a workspace with the wrong checksum leaves no archive or runtime", async () => {
	rmSync(state, { recursive: true });
	const bytes = readFileSync(archive);
	offerWorkspace(bytes, new Response(bytes), "0".repeat(64));
	await expect(prepareRuntime(() => {})).rejects.toThrow("didn’t match");
	expect(readdirSync(state)).toEqual([]);
});

test("after an interrupted download the next start fetches a complete workspace", async () => {
	rmSync(state, { recursive: true });
	const bytes = readFileSync(archive);
	offerWorkspace(bytes, new Response(bytes.subarray(0, bytes.length / 2)));
	await expect(prepareRuntime(() => {})).rejects.toThrow();
	expect(readdirSync(state)).toEqual([]);

	offerWorkspace(bytes, new Response(bytes));
	const runtime = await prepareRuntime(() => {});
	expect(readFileSync(join(runtime, "bin/bun"), "utf8")).toBe("new");
	expect(await prepareRuntime(() => {})).toBe(runtime);
	expect(fetchAsset).toHaveBeenCalledTimes(4);
});

test("an app with its own archive opens it without a network request", async () => {
	mkdirSync(process.resourcesPath);
	copyFileSync(archive, join(process.resourcesPath, "local-workspace.tar.gz"));
	const runtime = await prepareRuntime(() => {});
	expect(readFileSync(join(runtime, "bin/bun"), "utf8")).toBe("new");
	expect(fetchAsset).not.toHaveBeenCalled();
});
