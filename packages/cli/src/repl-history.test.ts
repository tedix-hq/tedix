import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendReplHistory,
	HISTORY_LIMIT,
	loadReplHistory,
	replHistoryPath,
} from "./repl-history";

let root: string;
let configDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "tedix-repl-history-"));
	configDir = join(root, ".tedix");
	previousConfigDir = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = configDir;
});

afterEach(() => {
	if (previousConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = previousConfigDir;
	rmSync(root, { recursive: true, force: true });
});

test("creates owner-only history and its directory", () => {
	appendReplHistory("first prompt");

	expect(statSync(configDir).mode & 0o777).toBe(0o700);
	expect(statSync(replHistoryPath()).mode & 0o777).toBe(0o600);
	expect(loadReplHistory()).toEqual(["first prompt"]);
});

test("fixes existing permissions and retains only the newest entries on disk", () => {
	mkdirSync(configDir);
	const path = replHistoryPath();
	writeFileSync(path, "hand-edited prompt");
	chmodSync(path, 0o644);

	const prompts = Array.from(
		{ length: 1_500 },
		(_, index) => `prompt ${index}`,
	);
	prompts[1_499] = "newest prompt\nwith a second line";
	const firstPrompt = prompts[0]!;
	appendReplHistory(firstPrompt);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(loadReplHistory()).toEqual(["hand-edited prompt", firstPrompt]);

	for (const prompt of prompts.slice(1)) appendReplHistory(prompt);

	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(
		HISTORY_LIMIT,
	);
	expect(loadReplHistory()).toEqual(prompts.slice(-HISTORY_LIMIT));
}, 60_000);
