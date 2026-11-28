import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
	runWrangler,
	wranglerCliEntrypoint,
	wranglerRuntimeExecutable,
} from "./wrangler-command";

describe("wranglerCliEntrypoint", () => {
	test("invokes wrangler-dist/cli.js directly when present to avoid double-spawning", () => {
		const entrypoint = wranglerCliEntrypoint(
			() => "/repo/node_modules/wrangler/package.json",
			(candidate) =>
				candidate === "/repo/node_modules/wrangler/wrangler-dist/cli.js",
		);
		expect(entrypoint).toBe("/repo/node_modules/wrangler/wrangler-dist/cli.js");
	});

	test("falls back to bin/wrangler.js when wrangler-dist/cli.js is absent", () => {
		const entrypoint = wranglerCliEntrypoint(
			() => "/repo/node_modules/wrangler/package.json",
			() => false,
		);
		expect(entrypoint).toBe("/repo/node_modules/wrangler/bin/wrangler.js");
	});

	test("resolves the bundled CLI in the installed wrangler package", () => {
		expect(wranglerCliEntrypoint()).toMatch(
			new RegExp(`wrangler-dist\\${path.sep}cli\\.js$`),
		);
	});
});

describe("wranglerRuntimeExecutable", () => {
	test("uses the current runtime by default", () => {
		expect(wranglerRuntimeExecutable({}, "/bin/bun")).toBe("/bin/bun");
	});

	test("preserves Bun when the migration gate itself runs in Node", () => {
		expect(
			wranglerRuntimeExecutable(
				{ TEDIX_BUN_EXEC_PATH: "/opt/bun" },
				"/opt/node",
			),
		).toBe("/opt/bun");
	});

	test("uses Bun from PATH when a standalone drift check runs in Node", () => {
		expect(wranglerRuntimeExecutable({}, "/opt/node")).toBe("bun");
	});
});

test("resolves the project-installed Wrangler from a fixture directory", () => {
	expect(
		runWrangler(["--version"], {
			cwd: tmpdir(),
			env: { WRANGLER_SEND_METRICS: "false" },
		}),
	).toMatch(/\d+\.\d+\.\d+/);
});

test("bounds a Wrangler child process by its caller deadline", () => {
	expect(() =>
		runWrangler(["--version"], {
			cwd: tmpdir(),
			timeoutMs: 1,
			env: { WRANGLER_SEND_METRICS: "false" },
		}),
	).toThrow("Unable to run project-installed Wrangler");
});
