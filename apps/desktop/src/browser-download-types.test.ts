/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	holdsProgram,
	isRefusedType,
	safeFileName,
} from "./browser-download-types";

test("apps, installers and scripts are refused by name or type", () => {
	for (const name of [
		"Setup.DMG",
		"invoice.pdf.exe",
		"run.sh",
		"tool.command",
		"app.js",
		"trailing.pkg. ",
		// Shows as “invoiceexe.pdf” with a right-to-left mark in it.
		"invoice\u202Efdp.exe",
	])
		expect([name, isRefusedType(name, "")]).toEqual([name, true]);
	expect(isRefusedType("report", "application/x-msdownload")).toBe(true);
	expect(isRefusedType("report", "text/javascript; charset=utf-8")).toBe(true);
	for (const [name, type] of [
		["report.pdf", "application/pdf"],
		["data.csv", "text/csv"],
		["photos.zip", "application/zip"],
		["page.html", "text/html"],
		["notes", "application/octet-stream"],
	] as const)
		expect([name, isRefusedType(name, type)]).toEqual([name, false]);
});

test("a name cannot leave its folder or hide its ending", () => {
	expect(safeFileName("../../.zshrc")).toBe("zshrc");
	expect(safeFileName("a/b\\c:d.txt")).toBe("abcd.txt");
	expect(safeFileName("\u0000. ")).toBe("download");
	expect(safeFileName(`${"x".repeat(400)}.xlsx`)).toEndWith(".xlsx");
	expect(safeFileName(`${"x".repeat(400)}.xlsx`)).toHaveLength(200);
});

test("a program is refused whatever its name says", async () => {
	const folder = mkdtempSync(join(tmpdir(), "download-types-"));
	const holds = (bytes: string | Buffer) => {
		const path = join(folder, "report.pdf");
		writeFileSync(path, bytes);
		return holdsProgram(path);
	};
	const image = Buffer.alloc(2048);
	image.write("koly", 1536);
	const windows = Buffer.alloc(256);
	windows.write("MZ");
	windows.writeUInt32LE(128, 60);
	windows.write("PE", 128);
	try {
		for (const bytes of [
			Buffer.from("cffaedfe0c000001", "hex"),
			"#!/bin/sh\necho hi",
			"xar!....",
			image,
			windows,
		])
			expect(await holds(bytes)).toBe(true);
		for (const text of ["%PDF-1.7", "", "MZ is a country code", "name,total"])
			expect(await holds(text)).toBe(false);
	} finally {
		rmSync(folder, { recursive: true });
	}
});
