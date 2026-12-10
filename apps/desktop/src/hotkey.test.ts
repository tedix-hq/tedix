/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import {
	DEFAULT_HOTKEY,
	isValidAccelerator,
	readHotkeyPrefs,
	registerHotkey,
} from "./hotkey";

test("defaults to Alt+Space, on", () => {
	expect(readHotkeyPrefs(undefined)).toEqual({
		enabled: true,
		accelerator: DEFAULT_HOTKEY,
	});
	expect(DEFAULT_HOTKEY).toBe("Alt+Space");
});

test("keeps a valid saved accelerator and falls back on an invalid one", () => {
	expect(readHotkeyPrefs('{"accelerator":"Ctrl+Shift+K"}').accelerator).toBe(
		"Ctrl+Shift+K",
	);
	for (const bad of ["Space", "Alt+", "Alt+Shift", "Foo+K", "", 5]) {
		expect(isValidAccelerator(bad)).toBe(false);
		expect(
			readHotkeyPrefs(JSON.stringify({ accelerator: bad })).accelerator,
		).toBe(DEFAULT_HOTKEY);
	}
	expect(readHotkeyPrefs("not json").accelerator).toBe(DEFAULT_HOTKEY);
});

test("disabled registers nothing", () => {
	let calls = 0;
	const prefs = readHotkeyPrefs('{"enabled":false}');
	expect(
		registerHotkey(
			prefs,
			() => (calls++, true),
			() => {},
		),
	).toBeUndefined();
	expect(calls).toBe(0);
});

test("registers the accelerator when free", () => {
	const seen: string[] = [];
	const used = registerHotkey(
		readHotkeyPrefs(undefined),
		(accelerator) => (seen.push(accelerator), true),
		() => {},
	);
	expect(used).toBe("Alt+Space");
	expect(seen).toEqual(["Alt+Space"]);
});

test("an already-taken accelerator falls back quietly", () => {
	const prefs = readHotkeyPrefs(undefined);
	expect(
		registerHotkey(
			prefs,
			() => false,
			() => {},
		),
	).toBeUndefined();
	expect(
		registerHotkey(
			prefs,
			() => {
				throw new Error("refused");
			},
			() => {},
		),
	).toBeUndefined();
});
