/// <reference types="bun-types" />
import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { dockMenuItems } from "./dock-menu";

mock.module("electron", () => ({ BaseWindow: class {}, screen: {} }));
const { trayStatus } = await import("./tray-menu");

const defaultLabels = ["New Chat…", "Tedix Home", "Settings…"];

test("the Dock menu shows its shortcuts and opens the waiting decisions list", () => {
	const calls: string[] = [];
	const items = dockMenuItems(
		{ label: "New Chat…", click: () => calls.push("chat") },
		async (path) => {
			calls.push(path);
		},
		() => calls.push("settings"),
		trayStatus(false, "3").menuLabel,
	);
	const visible = items.filter((item) => item.visible !== false);
	assert.deepEqual(
		visible.map((item) => item.label),
		[...defaultLabels, "3 waiting for you"],
	);
	for (const item of visible) (item.click as () => void)();
	assert.deepEqual(calls, [
		"chat",
		"/",
		"settings",
		"/work?tab=needs-you&type=decisions",
	]);
});

test("the Dock menu only shows a valid waiting count when signed in", () => {
	for (const [needsSignIn, count] of [
		[false, undefined],
		[false, "0"],
		[false, "-3"],
		[false, "invalid"],
		[false, 3],
		[true, "3"],
	] as const) {
		const items = dockMenuItems(
			{ label: "New Chat…" },
			async () => {},
			() => {},
			trayStatus(needsSignIn, count).menuLabel,
		);
		assert.deepEqual(
			items.filter((item) => item.visible !== false).map((item) => item.label),
			defaultLabels,
		);
	}
});
