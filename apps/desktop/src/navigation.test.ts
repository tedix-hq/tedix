import assert from "node:assert/strict";
import { test } from "node:test";
import { isDesktopOauthHandoff, isOsPage, mainPageAllowed } from "./navigation";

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
