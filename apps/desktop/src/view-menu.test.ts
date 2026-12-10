/// <reference types="bun-types" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { pageLinkItems } from "./view-menu";

test("rechecks the current page before opening or copying a sign-in handoff", () => {
	let page = "https://acme.os.tedix.dev/work/items/1";
	const open = () => assert.fail("opened a sign-in handoff");
	const copy = () => assert.fail("copied a sign-in handoff");
	const items = pageLinkItems(() => page, open, copy);
	assert.ok(items.every((item) => item.enabled));

	page = "https://os.tedix.dev/oauth/desktop#authorize=secret";
	assert.ok(
		pageLinkItems(() => page, open, copy).every((item) => !item.enabled),
	);
	for (const item of items) (item.click as () => void)();
});
