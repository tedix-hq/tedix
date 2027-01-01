import { expect, test } from "bun:test";
import { controlMacKeys } from "./channel";
import { readHotkeyPrefs, registerHotkey } from "./hotkey";

test("each copy has a distinct default New Chat shortcut", () => {
	const defaults = (["stable", "nightly", "local"] as const).map(
		(channel) => readHotkeyPrefs(undefined, channel).accelerator,
	);
	expect(defaults[0]).toBe("Alt+Space");
	expect(new Set(defaults).size).toBe(3);
	expect(defaults).not.toContain(controlMacKeys.open);
});

test("Nightly preserves a saved shortcut and its disabled state", () => {
	const saved = readHotkeyPrefs(
		'{"accelerator":"Alt+Space","enabled":false}',
		"nightly",
	);
	expect(saved).toEqual({ accelerator: "Alt+Space", enabled: false });
	expect(readHotkeyPrefs('{"accelerator":"Space"}', "nightly")).toEqual(
		readHotkeyPrefs(undefined, "nightly"),
	);

	const requests: string[] = [];
	const register = (accelerator: string) => {
		requests.push(accelerator);
		return true;
	};
	expect(registerHotkey(saved, register, () => {})).toBeUndefined();
	expect(registerHotkey({ ...saved, enabled: true }, register, () => {})).toBe(
		"Alt+Space",
	);
	expect(requests).toEqual(["Alt+Space"]);
});
