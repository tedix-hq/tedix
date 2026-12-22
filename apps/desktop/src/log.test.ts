/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "tedix-desktop-log-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

mock.module("electron", () => ({ app: { getPath: () => folder } }));
const { log } = await import("./log");

test("each log call appends one timestamped line to tedix.log", () => {
	log("first entry");
	log("line\nbreak\rreturn\t\u001b\u007f\u0085\u2028\u2029 café");

	const lines = readFileSync(join(folder, "tedix.log"), "utf8").split("\n");
	expect(lines).toEqual([
		expect.stringMatching(/^\d{4}-\d\d-\d\dT\S+Z first entry$/),
		expect.stringMatching(
			/^\d{4}-\d\d-\d\dT\S+Z line\\nbreak\\rreturn[^\p{C}\p{Zl}\p{Zp}]+ café$/u,
		),
		"",
	]);
});
