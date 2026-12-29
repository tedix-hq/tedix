import { expect, test } from "bun:test";
import { localCertificateUrl } from "./browser-tab-questions";
import { tabShortcut } from "./browser-tab-shortcuts";

test("browser shortcuts distinguish tab actions from unhandled app and editing keys", () => {
	const key = (
		value: string,
		modifiers: Partial<Electron.Input> = {},
		mac = true,
	) =>
		tabShortcut(
			{
				type: "keyDown",
				key: value,
				code: "",
				isAutoRepeat: false,
				isComposing: false,
				modifiers: [],
				meta: mac,
				control: !mac,
				shift: false,
				alt: false,
				location: 0,
				...modifiers,
			},
			mac,
		);
	expect(key("w")).toBe("close");
	expect(key("r")).toBe("reload");
	expect(key("R", { shift: true })).toBe("hardReload");
	expect(key("9", { code: "Digit9" })).toBe(9);
	expect(key("Tab", { meta: false, control: true, shift: true })).toBe(
		"previous",
	);
	expect(key("ArrowLeft", { alt: true })).toBe("previous");
	expect(key("[")).toBe("back");
	expect(key("r", {}, false)).toBe("reload");
	expect(key("v")).toBeUndefined();
	expect(key("W", { shift: true })).toBeUndefined();
	expect(key("r", { control: true })).toBeUndefined();
});

test("certificate exceptions apply to local names and private literals only", () => {
	for (const url of [
		"https://localhost:3000",
		"https://dev.localhost",
		"https://127.2.3.4",
		"https://192.168.0.1",
		"https://[::ffff:10.0.0.1]",
		"https://[fd01::1]",
	])
		expect(localCertificateUrl(url)).toBe(true);
	for (const url of [
		"https://localhost.example.org",
		"https://host.local",
		"https://8.8.8.8",
		"https://[2606:4700::1]",
		"http://localhost",
	])
		expect(localCertificateUrl(url)).toBe(false);
});
