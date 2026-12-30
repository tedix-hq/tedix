import {
	appSessions,
	nativeThreads,
} from "@tedix/api-contract/utils/session-destinations";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	browserChatDestination,
	isDesktopOauthHandoff,
	isOsPage,
	mainPageAllowed,
	recoveryPage,
	workLinkPage,
	chatReturnPage,
	isChatPopOut,
	isSpeakerWindow,
	showsChat,
} from "./navigation";
import {
	taskNoticeDestination,
	TaskNotifier,
	type TaskReceipt,
} from "./task-notifications";

test("browser notices return only to a Tedix conversation without replaying actions", () => {
	const origin = "https://example.os.tedix.dev";
	assert.equal(
		browserChatDestination(
			origin + "/workspace/w?conversation=c&chatFile=private#token",
		)?.href,
		origin + "/workspace/w?conversation=c",
	);
	assert.equal(
		browserChatDestination(
			origin + "/chat?workspace=w&conversation=c&popout=back",
		)?.href,
		origin + "/chat?conversation=c&workspace=w",
	);
	assert.equal(
		browserChatDestination("https://example.com/chat?conversation=c"),
		undefined,
	);
	assert.equal(
		browserChatDestination(origin + "/oauth?conversation=c"),
		undefined,
	);
});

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
	// A workspace on this Mac brings its own rule; Tedix Cloud never opens one.
	const local = "http://personal-1.localhost:3030";
	assert.equal(isChatPopOut(local + chat, `${local}/chat`), false);
	assert.equal(
		isChatPopOut(local + chat, `${local}/chat`, () => true),
		true,
	);
	assert.equal(
		isChatPopOut(local + chat, opener, () => true),
		false,
	);
});

test("only a Tedix page's speaker window opens blank", () => {
	const page = "https://acme.os.tedix.dev/files";
	const speaker = { url: "about:blank", frameName: "tedix-speaker-1" };
	assert.equal(isSpeakerWindow(speaker, page), true);
	assert.equal(isSpeakerWindow(speaker, "https://example.com"), false);
	assert.equal(isSpeakerWindow({ ...speaker, frameName: "" }, page), false);
	assert.equal(
		isSpeakerWindow({ ...speaker, url: "https://example.com" }, page),
		false,
	);
});

test("a chat's own window returns only its organization's chat", () => {
	const from =
		"https://acme.os.tedix.dev/chat?conversation=ws%3Aw%3Ac&popout=1";
	const back = "/chat?conversation=ws%3Aw%3Ac&popout=back";
	const page = chatReturnPage(`https://acme.os.tedix.dev${back}`, from);
	assert.equal(page, "https://acme.os.tedix.dev/chat?conversation=ws%3Aw%3Ac");
	assert.equal(
		chatReturnPage(`https://other.os.tedix.dev${back}`, from),
		undefined,
	);
	assert.equal(chatReturnPage(from, from), undefined);
	assert.ok(showsChat(`${page}&view=files`, page!));
	assert.ok(!showsChat("https://acme.os.tedix.dev/work", page!));
});

test("only OS pages can hand off to a native thread", async () => {
	const { isSessionHandoff } = await import("./navigation");
	const origin = "https://example.os.tedix.dev/chat";
	const id = "00000000-0000-4000-8000-000000000145";
	const link = nativeThreads.t3.address("env", "mcp:one");
	for (const url of [
		link,
		appSessions.claude.address(id)!,
		appSessions.chatgpt.address(id)!,
		appSessions.opencode.address("ses_abc")!,
	]) {
		assert.ok(isSessionHandoff(url, origin), url);
		assert.ok(!isSessionHandoff(url, "https://other.example"));
	}
	for (const url of [
		appSessions.claude.address(id) + "&prompt=run",
		"claude://code/new?q=run",
		"opencode://new-session?directory=/&prompt=run",
		link + "?prompt=run",
		new URL(link).protocol + "//new?prompt=run",
		link + "/extra",
	])
		assert.ok(!isSessionHandoff(url, origin));
});

test("a request for an answer survives a receipt that arrives one check late", () => {
	const receipts = new Map<string, TaskReceipt>();
	const notifier = new TaskNotifier((task) => receipts.get(task.itemId));
	const run = (itemId: string, receipt = `${itemId}-1.json`) => ({
		itemId,
		runnerKey: "runner",
		receipt,
		phase: "running" as const,
	});
	const waiting = { phase: "settled", outcome: "waiting_on_user" };
	notifier.observe(
		["late", "superseded", "gone", "overdue", "cancelled", "finished"].map(
			(id) => run(id),
		),
		0,
	);
	assert.deepEqual(notifier.observe([], 5_000), []);

	receipts.set("late", waiting);
	receipts.set("cancelled", { phase: "settled", outcome: "cancelled" });
	receipts.set("finished", { phase: "settled", outcome: "succeeded" });
	// A newer run starts before the older run's receipt is read.
	const newer = run("superseded", "superseded-2.json");
	receipts.set("superseded", waiting);
	receipts.set("untracked", waiting);
	assert.deepEqual(
		notifier
			.observe([newer], 10_000)
			.map((notice) => [notice.itemId, notice.end]),
		[["late", "needs-you"]],
	);
	assert.deepEqual(notifier.observe([newer], 15_000), []);

	// Skip receipts found after the grace period, even on the first overdue check.
	receipts.set("overdue", waiting);
	assert.deepEqual(notifier.observe([newer], 40_000), []);
	receipts.set("gone", waiting);
	assert.deepEqual(notifier.observe([newer], 45_000), []);
});
