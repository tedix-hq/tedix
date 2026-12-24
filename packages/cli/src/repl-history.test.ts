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
});

test("fixes existing permissions and retains only the newest entries on disk", () => {
	mkdirSync(configDir);
	const path = replHistoryPath();
	const legacy = Array.from(
		{ length: HISTORY_LIMIT - 1 },
		(_, i) => `old ${i}`,
	);
	writeFileSync(path, legacy.join("\n"));
	chmodSync(path, 0o644);

	const multiline = "prompt\nwith a second line";
	appendReplHistory(multiline);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(loadReplHistory()).toEqual([...legacy, multiline]);

	appendReplHistory("newest");

	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(
		HISTORY_LIMIT,
	);
	expect(loadReplHistory()).toEqual([...legacy.slice(1), multiline, "newest"]);
});
