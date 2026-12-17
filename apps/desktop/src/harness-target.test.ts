/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const os = await import("node:os");
const shell = await import("./shell");
let fixtureHome: string;
mock.module("node:os", () => ({ ...os, homedir: () => fixtureHome }));
mock.module("./shell", () => ({
	...shell,
	run: async (command: string, args: string[]) => ({
		ok: true,
		output:
			command === "/usr/bin/mdfind" &&
			args[0]?.includes("com.google.antigravity")
				? join(fixtureHome, "Applications", "Antigravity.app")
				: "",
	}),
	// Model a PATH candidate whose target disappeared after the executable check.
	findCommand: (name: string, accept: (path: string) => boolean) => {
		if (name !== "agy") return undefined;
		const candidate = join(process.env.PATH!, name);
		return accept(candidate) ? candidate : undefined;
	},
}));

test("harnessTarget uses bundled Antigravity when agy on PATH is dangling", async () => {
	fixtureHome = mkdtempSync(join(tmpdir(), "tedix-harness-target-"));
	const path = process.env.PATH;
	try {
		const bin = join(fixtureHome, "bin");
		const bundled = join(
			fixtureHome,
			"Applications",
			"Antigravity.app",
			"Contents",
			"Resources",
			"bin",
			"agy",
		);
		mkdirSync(bin);
		mkdirSync(dirname(bundled), { recursive: true });
		writeFileSync(bundled, "#!/bin/sh\n", { mode: 0o755 });
		symlinkSync(join(bin, "missing-agy"), join(bin, "agy"));
		process.env.PATH = bin;

		const { harnessTarget, locateDesktopApps } =
			await import("./harness-target");
		await locateDesktopApps();
		expect(harnessTarget("antigravity").command).toBe(bundled);
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
		rmSync(fixtureHome, { recursive: true, force: true });
	}
});
