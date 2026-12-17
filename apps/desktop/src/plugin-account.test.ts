import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	codexPluginAccounts,
	saveAccount,
	preferredAccount,
} from "./plugin-account";

function fakeCodex(t: TestContext, page: object, startupLines: string[] = []) {
	const directory = mkdtempSync(join(tmpdir(), "tedix-fake-codex-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const command = join(directory, "codex.js");
	writeFileSync(
		command,
		`#!${process.execPath}
const { createInterface } = require("node:readline");
for (const line of ${JSON.stringify(startupLines)}) console.log(line);
const results = {
	initialize: {},
	"thread/start": { thread: { id: "test-thread" } },
	"mcpServerStatus/list": ${JSON.stringify(page)},
};
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method } = JSON.parse(line);
	if (id !== undefined) console.log(JSON.stringify({ id, result: results[method] }));
});
`,
		{ mode: 0o700 },
	);
	return command;
}

test("Codex plugin accounts are returned after non-protocol stdout lines", async (t) => {
	const command = fakeCodex(
		t,
		{
			data: [
				{
					name: "codex_apps",
					tools: {
						"tedix.get_profile": {
							inputSchema: {
								properties: {
									link_id: {
										description:
											'Select an account:\n[{"link_id":"first","profile_email":"first@example.com"}]',
									},
								},
							},
						},
					},
				},
			],
		},
		["Starting Codex app-server", "null"],
	);
	assert.deepEqual(await codexPluginAccounts(command), [
		{ email: "first@example.com", key: "first" },
	]);
});

test("Codex plugin account check gives setup guidance when the page has no data", async (t) => {
	const command = fakeCodex(t, {});
	await assert.rejects(codexPluginAccounts(command), {
		name: "Error",
		message: "Connect the Tedix plugin in Codex first.",
	});
});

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
