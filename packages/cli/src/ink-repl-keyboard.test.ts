import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { createElement } from "react";
import { InkReplBridge } from "./ink-bridge";
import { InkRepl } from "./ink-repl";
import { useReplHistory } from "./ink-repl-history";
import { useReplHistory as keyboardHistoryHook } from "./ink-repl-keyboard";
import { appendReplHistory } from "./repl-history";

test("the keyboard module still exports the extracted hook", () => {
	expect(keyboardHistoryHook).toBe(useReplHistory);
});

test("Ctrl-R searches persisted command history from the REPL", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-ink-repl-keyboard-"));
	const previousConfigDir = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = configDir;
	const controller = new InkReplBridge({
		getRegistryCount: () => 0,
		getRegistryList: () => [],
		waitAll: async () => {},
		dispatch: async () => "handled",
		getPanelStates: () => [],
		cancel: async () => {},
	});
	const stdin = Object.assign(new PassThrough(), {
		isTTY: true,
		setRawMode() {},
		ref() {},
		unref() {},
	});
	const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24 });
	let output = "";
	stdout.setEncoding("utf8").on("data", (chunk) => {
		output += chunk;
	});
	try {
		appendReplHistory("find older");
		appendReplHistory("find newer");
		const app = render(
			createElement(InkRepl, {
				controller,
				greeting: [],
				initialInput: "find",
			}),
			{ stdin, stdout, debug: true, patchConsole: false },
		);
		try {
			await app.waitUntilRenderFlush();
			stdin.write("\x12");
			await app.waitUntilRenderFlush();
			expect(output).toContain("find newer");

			stdin.write("\x12");
			await app.waitUntilRenderFlush();
			expect(output).toContain("find older");
		} finally {
			app.unmount();
			await app.waitUntilExit();
		}
	} finally {
		controller.stop();
		stdin.destroy();
		stdout.destroy();
		if (previousConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previousConfigDir;
		rmSync(configDir, { recursive: true, force: true });
	}
});
