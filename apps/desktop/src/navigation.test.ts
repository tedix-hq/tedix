import { nativeThreads } from "@tedix/api-contract/utils/session-destinations";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isDesktopOauthHandoff,
	isOsPage,
	mainPageAllowed,
	recoveryPage,
	workLinkPage,
	isChatPopOut,
} from "./navigation";
import { taskNoticeDestination } from "./task-notifications";

test("recovery restores the organization and task without replaying sign-in data", () => {
	const org = "https://example.os.tedix.dev";
	assert.equal(
		recoveryPage(`${org}/work/items/one?source=test#detail`),
		`${org}/work/items/one`,
	);
	assert.equal(
		recoveryPage(`${org}/oauth/desktop#authorize=test`),
		`${org}/chat`,
	);
	assert.equal(recoveryPage("https://auth.tedix.dev/login"), undefined);
	assert.equal(
		recoveryPage("https://example.os.tedix.dev.example.test/work"),
		undefined,
	);
});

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
		"https://example.os.tedix.dev/oauth/desktop?intent=test#authorize=test",
	])
		assert.equal(isDesktopOauthHandoff(url, from), false, url);
	assert.equal(
		isDesktopOauthHandoff(
			"https://auth.tedix.dev/oauth/desktop#authorize=test",
			"https://auth.tedix.dev/login",
		),
		false,
	);
});

test("OS links stay in the main view; editors and other sites cannot replace it", () => {
	for (const url of [
		"https://os.tedix.dev/login",
		"https://example.os.tedix.dev/",
	])
		assert.equal(mainPageAllowed(url), true, url);
	for (const url of [
		"https://example.cms.tedix.dev/admin",
		"https://tedix.dev/",
		"https://os.tedix.dev.example.test/",
		"http://example.os.tedix.dev/",
		"not a URL",
	])
		assert.equal(mainPageAllowed(url), false, url);
	assert.equal(mainPageAllowed("https://auth.tedix.dev/login"), true);
	assert.equal(isOsPage("https://auth.tedix.dev/login"), false);
});

test("tedix://work links open only a Work Item or run page on Tedix OS", () => {
	const item = "31ace919-ea92-486c-92a7-72f703fe4c9c";
	const origin = "https://example.os.tedix.dev";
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
	assert.equal(
		workLinkPage(`tedix://work?item=${item}`, "tedix", "https://tedix.dev"),
		undefined,
	);
});

test("a task alert binds the runner organization regardless of the open organization", async () => {
	const itemId = "31ace919-ea92-486c-92a7-72f703fe4c9c";
	const notice = {
		itemId,
		organization: "org_acme",
		workspace: "connect",
		end: "landed" as const,
	};
	const directory = [{ descopeTenantId: "org_acme", slug: "acme" }];
	const destination = await taskNoticeDestination(
		notice,
		"tedix",
		async () => directory,
	);
	assert.ok(destination);
	const openOrganization = "https://another.os.tedix.dev";
	assert.equal(
		destination.page,
		`https://acme.os.tedix.dev/work/items/${itemId}`,
	);
	assert.equal(
		workLinkPage(destination.link, "tedix", openOrganization),
		destination.page,
	);
	assert.equal(
		await taskNoticeDestination(notice, "tedix", async () => [
			{ descopeTenantId: "org_another", slug: "another" },
		]),
		undefined,
	);
});

test("only the open organization's chat pops out into a window", () => {
	const opener = "https://acme.os.tedix.dev/chat";
	const chat = "/chat?conversation=ws%3Aw%3Ac&popout=1";
	assert.equal(isChatPopOut(`https://acme.os.tedix.dev${chat}`, opener), true);
	assert.equal(
		isChatPopOut(`https://other.os.tedix.dev${chat}`, opener),
		false,
	);
	assert.equal(isChatPopOut(`https://example.com${chat}`, opener), false);
	assert.equal(isChatPopOut("https://acme.os.tedix.dev/chat", opener), false);
});

test("only OS pages can hand off to a native thread", async () => {
	const { isSessionHandoff } = await import("./navigation");
	const origin = "https://example.os.tedix.dev/chat";
	const link = nativeThreads.t3.address("env", "mcp:one");
	assert.ok(isSessionHandoff(link, origin));
	assert.ok(!isSessionHandoff(link, "https://other.example"));
	for (const url of [
		link + "?prompt=run",
		new URL(link).protocol + "//new?prompt=run",
		link + "/extra",
	])
		assert.ok(!isSessionHandoff(url, origin));
});
