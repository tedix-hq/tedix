import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileWorkAttemptStore } from "./work-attempt-store";

const KEY = {
	workspace: "tedix",
	actor: "credential",
	agentSession: "codex:session-a",
	workItemId: "11111111-2222-3333-4444-555555555555",
};

describe("work attempt store", () => {
	test("writes private attempt state", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-work-attempt-mode-"));
		const store = createFileWorkAttemptStore({ configDir: dir });
		store.set(KEY, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
		const stateDir = join(dir, "work-attempts");
		const [file] = readdirSync(stateDir);
		expect(statSync(stateDir).mode & 0o777).toBe(0o700);
		expect(statSync(join(stateDir, file!)).mode & 0o777).toBe(0o600);
	});
});
