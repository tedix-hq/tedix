/// <reference types="bun-types" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import { pageLinkItems, shareablePageUrl } from "./view-menu";

test("View menu opens and copies hosted pages only", () => {
	let page: string | undefined =
		"https://acme.os.tedix.dev/work/items/1?tab=a#b";
	const calls: string[] = [];
	const items = () =>
		pageLinkItems(
			() => page,
			(url) => calls.push(`open ${url}`),
			(text) => calls.push(`copy ${text}`),
		);
	const click = (label: string) =>
		(items().find((item) => item.label === label)!.click as () => void)();

	assert.deepEqual(
		items().map((item) => item.enabled),
		[true, true],
	);
	click("Open in Browser");
	click("Copy Page Link");
	assert.deepEqual(calls, [
		"open https://acme.os.tedix.dev/work/items/1?tab=a#b",
		"copy https://acme.os.tedix.dev/work/items/1?tab=a#b",
	]);

	for (const local of [
		"http://localhost:3030/chat",
		"file:///app/setup.html",
		"https://auth.tedix.dev/login",
		"https://os.tedix.dev/oauth/desktop#authorize=secret",
		undefined,
	]) {
		page = local;
		assert.equal(shareablePageUrl(local), undefined, String(local));
		assert.deepEqual(
			items().map((item) => item.enabled),
			[false, false],
		);
		click("Open in Browser");
		click("Copy Page Link");
	}
	assert.equal(calls.length, 2);
});
