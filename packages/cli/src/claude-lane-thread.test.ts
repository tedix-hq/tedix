import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeLaneThread } from "./claude-lane-thread";

it.each([
	["missing", undefined],
	["partially written", "{"],
	["null", "null"],
] as const)(
	"rejects a %s native session record before launching a model turn",
	async (_label, record) => {
		const directory = mkdtempSync(join(tmpdir(), "claude-lane-thread-"));
		try {
			const executable = join(directory, "claude");
			writeFileSync(
				executable,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const record = ${JSON.stringify(record)};
if (record !== undefined) {
	mkdirSync("sessions");
	writeFileSync("sessions/" + process.pid + ".json", record);
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
	const { request_id, request } = JSON.parse(line);
	if (request?.subtype !== "initialize") process.exit(1);
	console.log(JSON.stringify({
		type: "control_response",
		response: { request_id, response: { pid: process.pid, claude_code_version: "2.0.0" } },
	}));
});
`,
				{ mode: 0o755 },
			);
			await expect(
				createClaudeLaneThread(directory, executable, {
					CLAUDE_CONFIG_DIR: directory,
				}),
			).rejects.toThrow(
				"Claude did not expose a verified native PID/session record; no model turn launched",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
