import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveAccount, preferredAccount } from "./plugin-account";

test("switching accounts preserves the user's other Codex instructions", () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-account-test-"));
	const previous = process.env.CODEX_HOME;
	try {
		process.env.CODEX_HOME = directory;
		const file = join(directory, "AGENTS.md");
		writeFileSync(file, "Keep these project rules.\n");
		saveAccount("codex", { email: "first@example.com", key: "first" });
		saveAccount("codex", { email: "second@example.com", key: "second" });
		assert.equal(preferredAccount("codex"), "second@example.com");
		assert.ok(
			readFileSync(file, "utf8").startsWith("Keep these project rules.\n"),
		);
		assert.ok(!readFileSync(file, "utf8").includes("first@example.com"));
	} finally {
		if (previous === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});
