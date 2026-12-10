import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as module from "../../../plugins/tedix/.opencode-plugin/index.js";

const SESSION = "ses_ea08bec38ffeGv2rruD2pzxAuC";
let directory: string;
let path: string | undefined;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "tedix-opencode-plugin-"));
	path = process.env.PATH;
});
afterEach(() => {
	process.env.PATH = path;
	rmSync(directory, { recursive: true, force: true });
});

/** A fake `tedix` that logs each call and prints a context for it. */
function fakeCli(script = "") {
	const bin = join(directory, "bin");
	const stub = join(bin, "tedix");
	mkdirSync(bin);
	writeFileSync(
		stub,
		`#!/bin/sh
input=$(cat)
printf '%s\\t%s\\n' "$*" "$input" >> "${join(directory, "calls")}"
${script}
printf '{"hookSpecificOutput":{"additionalContext":"context from %s"}}\\n' "$2"
`,
	);
	chmodSync(stub, 0o700);
	process.env.PATH = `${bin}:/usr/bin:/bin`;
}

const plugin = (options?: Record<string, unknown>) =>
	module.default.server({ directory } as never, options);

const message = (sessionID = SESSION) => ({
	message: { id: "msg_1" },
	parts: [{ type: "text", text: "Find the Work for this task", id: "prt_1" }],
	sessionID,
});

test("a tedix found only through a project-relative PATH entry never runs", async () => {
	fakeCli();
	const cwd = process.cwd();
	process.chdir(directory);
	try {
		// Relative entries resolve inside the opened project folder.
		process.env.PATH = `bin:.:/usr/bin:/bin`;
		const hooks = await plugin();
		const output = message();
		await hooks["chat.message"]!(
			{ sessionID: SESSION } as never,
			output as never,
		);
		expect(output.parts).toHaveLength(1);
		expect(readdirSync(directory)).not.toContain("calls");
	} finally {
		process.chdir(cwd);
	}
});
