import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page, type Route } from "playwright";
import { fid, workspaceRow } from "../dev/local-fixtures/core";
import { tediChatConversationId } from "../src/lib/chat-tedi-conversations";
import { startFixtureServer } from "./fixture-server";

const privateTopic = {
	...workspaceRow(fid("30", 80), "Private notes", ""),
	visibility: "private" as const,
	ownerUserId: "test-reader",
};
const launch = workspaceRow(fid("30", 81), "Launch project", "");
const support = workspaceRow(fid("30", 82), "Support project", "");
const topics = [privateTopic, launch, support];
const date = new Date().toISOString();
const outcome = {
	id: "release-decision",
	title: "Release decision",
	updatedAt: date,
	lastTurnAt: date,
	tediId: null,
};
const note = {
	...outcome,
	id: "private-note",
	title: "Personal notes",
	pendingApprovals: 1,
};
const incident = {
	...outcome,
	id: "incident-review",
	title: "Incident review",
};
const fixtureConversations = new Map([
	[privateTopic.id, note],
	[launch.id, outcome],
	[support.id, incident],
]);
const outcomeAddress = tediChatConversationId(launch.id, outcome.id);
const freshPath = (workspaceId: string) => `/chat?workspace=${workspaceId}`;
const rpc = (route: Route, json: unknown) => route.fulfill({ json: { json } });

async function useFixture(page: Page) {
	const sent: unknown[] = [];
	let userId = privateTopic.ownerUserId;
	await page.route("**/api/rpc/osWorkspaces/workspaces/personal", (route) =>
		rpc(route, {
			workspace: { ...privateTopic, ownerUserId: userId },
			created: false,
			choices: [],
		}),
	);
	await page.route("**/api/rpc/osWorkspaces/workspaces/list", (route) =>
		rpc(route, { items: topics, truncated: false }),
	);
	await page.route("**/api/rpc/osWorkspaces/workspaces/get", (route) => {
		const { workspaceId } = route.request().postDataJSON().json;
		return rpc(route, {
			workspace: topics.find(({ id }) => id === workspaceId),
		});
	});
	await page.route(
		"**/api/rpc/osWorkspaces/workspacePreferences/list",
		(route) =>
			rpc(route, {
				items: [launch, support].map(({ id }) => ({
					workspaceId: id,
					favorite: true,
					lastOpenedAt: null,
					updatedAt: date,
				})),
			}),
	);
	await page.route("**/api/rpc/workspaceUnread/recentChats", (route) =>
		rpc(route, {
			chats: [launch, support].map(({ id, name }) => {
				const conversation = fixtureConversations.get(id)!;
				return {
					workspaceId: id,
					workspaceName: name,
					conversationId: conversation.id,
					title: conversation.title,
					lastMessageAt: date,
				};
			}),
		}),
	);
	await page.route("**/api/rpc/workspaceUnread/list", (route) =>
		rpc(route, {
			total: 1,
			groups: [
				{
					workspaceId: launch.id,
					workspaceName: launch.name,
					latestAt: date,
					items: [
						{
							id: "1",
							kind: "agent_reply",
							byAgent: true,
							actorId: "fixture-agent",
							occurredAt: date,
							conversationId: outcome.id,
						},
					],
				},
			],
		}),
	);
	await page.route("**/api/rpc/workspaceUnread/summary", (route) =>
		rpc(route, {
			total: 1,
			workspaces: [{ workspaceId: launch.id, chat: 1, files: 0, total: 1 }],
		}),
	);
	await page.routeWebSocket(/\/workspace\/[^/]+\/chat(?:\?|$)/, (socket) => {
		const workspaceId = new URL(socket.url()).pathname.split("/")[2]!;
		const conversation = fixtureConversations.get(workspaceId);
		socket.onMessage((data) => {
			const message = JSON.parse(String(data));
			if (message.type === "subscribe") {
				socket.send(
					JSON.stringify({
						type: "hello",
						cursor: 0,
						serverTime: date,
						conversations: conversation ? [conversation] : [],
						waiting: [],
						viewerId: userId,
					}),
				);
				socket.send(
					JSON.stringify({
						type: "caught_up",
						conversationId: message.conversationId,
					}),
				);
			} else if (message.type === "ping") {
				socket.send(JSON.stringify({ type: "pong" }));
			} else if (message.type === "send_turn") {
				sent.push({ workspaceId, message });
			}
		});
	});
	return {
		sent,
		switchAccount: (id: string) => {
			userId = id;
		},
	};
}

async function draftIs(page: Page, expected: string) {
	const field = page.getByRole("textbox", { name: "Message Tedix" });
	await field.waitFor();
	await page.waitForFunction(
		(value) =>
			document.querySelector<HTMLTextAreaElement>(
				'textarea[aria-label="Message Tedix"]',
			)?.value === value,
		expected,
	);
	return field;
}

async function openChat(page: Page, url?: string) {
	if (url) await page.goto(url, { waitUntil: "commit" });
	else await page.reload({ waitUntil: "commit" });
	await page
		.locator('[data-slot="chat-active-conversation"]')
		.waitFor({ timeout: 120_000 });
}

async function saveScreenshot(page: Page, name: string) {
	const folder = process.env.TEDIX_CHAT_TOPIC_EVIDENCE_DIR;
	if (!folder) return;
	await mkdir(folder, { recursive: true });
	await page.screenshot({ path: join(folder, name), animations: "disabled" });
}

const server = await startFixtureServer("/chat");
try {
	const browser = await chromium.launch();
	try {
		const desktop = await browser.newPage({
			viewport: { width: 1400, height: 900 },
		});
		const { sent, switchAccount } = await useFixture(desktop);
		const shortcut = (name: string) =>
			desktop
				.getByRole("region", { name: "Chat topics" })
				.getByRole("button", { name: new RegExp(name) });
		const recents = (name: string) =>
			desktop
				.getByRole("navigation", { name: "Conversations" })
				.getByRole("region", { name, exact: true });
		const openOutcome = () =>
			recents(launch.name)
				.getByRole("button", { name: /^Release decision/ })
				.click();

		await openChat(desktop, server.origin + freshPath(privateTopic.id));
		await shortcut(privateTopic.name)
			.getByText("Private · owner and invited people")
			.waitFor();
		await shortcut(launch.name).getByText("Shared with organization").waitFor();
		await recents(privateTopic.name)
			.getByText("Needs you", { exact: true })
			.waitFor();
		await recents(launch.name).locator('[aria-label="1 unread"]').waitFor();
		await recents(support.name)
			.getByRole("button", { name: "Incident review", exact: true })
			.waitFor();
		await saveScreenshot(desktop, "chat-topics-desktop.png");
		console.log(
			"PASS grouped recents, private and shared scope, unread and needs-you indicators",
		);

		await (await draftIs(desktop, "")).fill("Private unsent text");
		const launchButton = shortcut(launch.name);
		await launchButton.focus();
		await desktop.keyboard.press("Enter");
		await desktop.waitForURL(`**${freshPath(launch.id)}`);
		assert.equal(await launchButton.getAttribute("aria-pressed"), "true");
		await desktop.waitForFunction(() =>
			document.activeElement?.matches('[data-chat-topic][aria-pressed="true"]'),
		);
		await (await draftIs(desktop, "")).fill("Shared unsent text");
		await openChat(desktop);
		await draftIs(desktop, "Shared unsent text");
		await shortcut(privateTopic.name).click();
		await draftIs(desktop, "Private unsent text");
		console.log(
			"PASS keyboard topic selection and fresh draft restoration across topics and reload",
		);

		await openOutcome();
		await desktop.waitForURL(
			(url) => url.searchParams.get("conversation") === outcomeAddress,
		);
		await (
			await draftIs(desktop, "")
		).fill("Unsent follow-up in the original conversation");
		await shortcut(support.name).click();
		await (await draftIs(desktop, "")).fill("Support unsent text");
		await openOutcome();
		await draftIs(desktop, "Unsent follow-up in the original conversation");
		await openChat(
			desktop,
			`${server.origin}/chat?conversation=${encodeURIComponent(outcomeAddress)}`,
		);
		await draftIs(desktop, "Unsent follow-up in the original conversation");
		await desktop
			.getByRole("button", { name: `New chat in ${launch.name}` })
			.click();
		await desktop.waitForURL(`**${freshPath(launch.id)}`);
		await draftIs(desktop, "Shared unsent text");
		assert.deepEqual(sent, []);
		console.log(
			"PASS cross-project resumption of one conversation, deep links, and isolated fresh chat with no sends",
		);

		switchAccount("another-fixture-reader");
		const accountRead = desktop.waitForResponse(
			"**/api/rpc/osWorkspaces/workspaces/personal",
		);
		await openChat(desktop, server.origin + freshPath(privateTopic.id));
		await accountRead;
		await draftIs(desktop, "");
		console.log(
			"PASS fresh drafts isolated between two accounts in the same browser tab",
		);

		const phone = await browser.newPage({
			viewport: { width: 390, height: 844 },
			isMobile: true,
			hasTouch: true,
		});
		await useFixture(phone);
		await openChat(phone, server.origin + freshPath(privateTopic.id));
		const toggle = phone.getByRole("button", {
			name: "Toggle conversation list",
		});
		await toggle.click();
		const back = phone.getByRole("button", { name: "Return to conversation" });
		assert.ok(
			await back.evaluate((element) => element === document.activeElement),
		);
		const panel = phone.getByRole("region", { name: "Active conversation" });
		assert.equal(await panel.isVisible(), false);
		const directory = phone.locator("#chat-conversation-directory");
		const phoneTopic = directory
			.getByRole("region", { name: "Chat topics" })
			.getByRole("button", { name: /Launch project/ });
		await phone.keyboard.press("Tab");
		assert.ok(
			await directory.evaluate((element) =>
				element.contains(document.activeElement),
			),
		);
		await phoneTopic.focus();
		await phone.keyboard.press("Enter");
		await phone.waitForURL(`**${freshPath(launch.id)}`);
		assert.equal(await phoneTopic.getAttribute("aria-pressed"), "true");
		assert.ok(
			await directory.evaluate(
				(element) => element.scrollWidth <= element.clientWidth,
			),
		);
		await saveScreenshot(phone, "chat-topics-phone.png");
		await phone.keyboard.press("Escape");
		await toggle.waitFor();
		await phone.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") ===
				"Toggle conversation list",
		);
		assert.equal(await directory.isVisible(), false);
		await draftIs(phone, "");
		console.log(
			"PASS 390px phone directory, keyboard focus, Escape and return to composer",
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
