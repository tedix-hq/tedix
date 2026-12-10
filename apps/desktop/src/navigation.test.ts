import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isDesktopOauthHandoff,
	isOsPage,
	mainPageAllowed,
	workLinkPage,
} from "./navigation";

test("only an explicit same-origin account reconnect opens the browser handoff", () => {
	const from = "https://example.os.tedix.dev/account/settings";
	assert.equal(
		isDesktopOauthHandoff(
			"https://example.os.tedix.dev/oauth/desktop#authorize=test",
			from,
		),
		true,
	);
	for (const url of [
		"https://os.tedix.dev/oauth/desktop#authorize=test",
		"https://example.os.tedix.dev/oauth/desktop",
		"https://example.os.tedix.dev/oauth/callback#authorize=test",
		"https://auth.tedix.dev/tedix/session/authorize?intent=test",
		"https://accounts.google.com/o/oauth2/v2/auth",
	])
		assert.equal(isDesktopOauthHandoff(url, from), false);
});

test("OS links stay in the main view; editors and other sites cannot replace it", () => {
	for (const url of [
		"https://os.tedix.dev/login",
		"https://example.os.tedix.dev/",
	]) {
		assert.equal(isOsPage(url), true, url);
		assert.equal(mainPageAllowed(url), true, url);
	}
	for (const url of [
		"https://example.cms.tedix.dev/admin",
		"https://tedix.dev/",
		"https://os.tedix.dev.example.test/",
		"http://example.os.tedix.dev/",
		"not a URL",
	]) {
		assert.equal(isOsPage(url), false, url);
		assert.equal(mainPageAllowed(url), false, url);
	}
	assert.equal(mainPageAllowed("https://auth.tedix.dev/login"), true);
	assert.equal(isOsPage("https://auth.tedix.dev/login"), false);
});

test("tedix://work links open only a Work Item or run page on Tedix OS", () => {
	const item = "31ace919-ea92-486c-92a7-72f703fe4c9c";
	const origin = "https://example.os.tedix.dev";
	assert.equal(
		workLinkPage(`tedix://work?item=${item}&org=acme`, "tedix", origin),
		`https://acme.os.tedix.dev/work/items/${item}`,
	);
	assert.equal(
		workLinkPage("tedix://work?run=run_abc-1", "tedix", origin),
		"https://example.os.tedix.dev/work/runs/run_abc-1",
	);
	for (const link of [
		`tedix-nightly://work?item=${item}`,
		`tedix://setup?item=${item}`,
		`tedix://work/elsewhere?item=${item}`,
		"tedix://work?item=not-a-uuid",
		`tedix://work?item=${item}&run=run_1`,
		"tedix://work?run=../../admin",
		`tedix://work?item=${item}&org=evil.example.test%2F`,
		`tedix://work?item=${item}&org=`,
		"tedix://work",
	])
		assert.equal(workLinkPage(link, "tedix", origin), undefined, link);
	// A page outside Tedix OS never loads in the main window.
	assert.equal(
		workLinkPage(`tedix://work?item=${item}`, "tedix", "https://tedix.dev"),
		undefined,
	);
});
