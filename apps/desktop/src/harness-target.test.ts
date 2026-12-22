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
		const candidate = join(fixtureHome, name);
		return accept(candidate) ? candidate : undefined;
	},
}));

test("harnessTarget uses bundled Antigravity when agy on PATH is dangling", async () => {
	fixtureHome = mkdtempSync(join(tmpdir(), "tedix-harness-target-"));
	try {
		const bundled = join(
			fixtureHome,
			"Applications",
			"Antigravity.app",
			"Contents",
			"Resources",
			"bin",
			"agy",
		);
		mkdirSync(dirname(bundled), { recursive: true });
		writeFileSync(bundled, "#!/bin/sh\n", { mode: 0o755 });
		symlinkSync("missing-agy", join(fixtureHome, "agy"));

		const { harnessTarget, locateDesktopApps } =
			await import("./harness-target");
		await locateDesktopApps();
		const target = harnessTarget("antigravity");
		expect(target.command).toBe(bundled);
		expect(target.standalone).toBeUndefined();
	} finally {
		rmSync(fixtureHome, { recursive: true, force: true });
	}
});
