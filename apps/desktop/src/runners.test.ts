/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editRunners } from "./runners-file";

test("refuses to edit an array runner entry", () => {
	expect(editRunners('{"runners":[[]]}', 0, "enabled", false)).toBeUndefined();
});

test("a legacy pause migrates to a new CLI config directory and stays cleared after resume", async () => {
	const temp = mkdtempSync(join(tmpdir(), "tedix-runners-"));
	const userData = join(temp, "user-data");
	const config = join(temp, "config");
	const previousConfig = process.env.TEDIX_CONFIG_DIR;
	mock.module("electron", () => ({ app: { getPath: () => userData } }));
	try {
		process.env.TEDIX_CONFIG_DIR = config;
		mkdirSync(userData);
		writeFileSync(join(userData, "runners-paused"), "");
		const { runnersPaused } = await import("./runner-state");

		expect(runnersPaused()).toBe(true);
		rmSync(join(config, "runners-paused"));
		expect(runnersPaused()).toBe(false);
	} finally {
		if (previousConfig === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previousConfig;
		rmSync(temp, { recursive: true, force: true });
	}
});
