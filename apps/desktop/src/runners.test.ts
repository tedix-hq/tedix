/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editRunners } from "./runners-file";

test("refuses to edit an array runner entry", () => {
	expect(editRunners('{"runners":[[]]}', 0, "enabled", false)).toBeUndefined();
});

test("migrates the legacy pause file when the CLI config directory is missing", async () => {
	const temp = mkdtempSync(join(tmpdir(), "tedix-runners-"));
	const userData = join(temp, "user-data");
	const config = join(temp, "config");
	const legacyFile = join(userData, "runners-paused");
	const previousConfig = process.env.TEDIX_CONFIG_DIR;
	mock.module("electron", () => ({ app: { getPath: () => userData } }));
	try {
		process.env.TEDIX_CONFIG_DIR = config;
		mkdirSync(userData);
		writeFileSync(legacyFile, "");
		const { runnersPaused } = await import("./runner-state");

		expect(runnersPaused()).toBe(true);
		expect(existsSync(join(config, "runners-paused"))).toBe(true);
		expect(existsSync(legacyFile)).toBe(false);
	} finally {
		if (previousConfig === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previousConfig;
		rmSync(temp, { recursive: true, force: true });
	}
});
