import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentRequests, rememberRequest } from "./mac-recent";

const directory = mkdtempSync(join(tmpdir(), "mac-recent-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("never keeps text that went into a private field", () => {
	const file = join(directory, "recent.json");
	rememberRequest(file, "a", "Type Hunter2 into the note", true, []);
	rememberRequest(file, "a", "Open Calculator", true, []);
	rememberRequest(file, "a", "Sign in with hunter2", true, ["hunter2 "]);
	expect(recentRequests(file, "a")).toEqual(["Open Calculator"]);
	expect(recentRequests(file, "b")).toEqual([]);
});
