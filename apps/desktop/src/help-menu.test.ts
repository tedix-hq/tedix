/// <reference types="bun-types" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import type { MenuItemConstructorOptions } from "electron";
import { DOCS_URL, helpMenu, RELEASE_NOTES_URL } from "./help-menu";

test("Help menu runs Get help and opens the docs and release notes", () => {
	const calls: string[] = [];
	const menu = helpMenu(
		() => calls.push("getHelp"),
		(url) => calls.push(url),
	);
	assert.equal(menu.label, "Help");
	const items = menu.submenu as MenuItemConstructorOptions[];
	const click = (label: string) =>
		(items.find((item) => item.label === label)!.click as () => void)();
	click("Get help…");
	click("Tedix Docs");
	click("Release Notes");
	assert.deepEqual(calls, ["getHelp", DOCS_URL, RELEASE_NOTES_URL]);
});
