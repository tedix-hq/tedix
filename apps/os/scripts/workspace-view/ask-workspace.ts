import { mkdir } from "node:fs/promises";
import type { Page } from "playwright";
import {
	deleteOpenChat,
	openChat,
	screenshot,
	watchChatSocket,
	workspaceMessageBox,
} from "../../../../scripts/chat-table-inspection";
import { readBrowserSession } from "../../dev/test-email-sign-in";

/**
 * Asks one question in a new chat of a workspace the signed-in test account
 * can open, prints what the reply shows, then deletes that chat. It answers no
 * approval: a reply that waits for one is reported as still running.
 */
export async function askWorkspace(
	page: Page,
	osUrl: string,
	workspaceId: string,
	question: string,
	screenshotDir: string,
) {
	const organizationUrl = new URL(osUrl).origin;
	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize({ width: 1440, height: 1000 });
	const session = await readBrowserSession(page, organizationUrl);
	const email = session.user?.email;
	if (!session.authenticated || !email)
		throw new Error("The browser was not signed in on the OS host.");

	const frames = watchChatSocket(page);
	await openChat(page, { organizationUrl, workspaceId });
	const box = workspaceMessageBox(page);
	await box.fill(question);
	await box.press("Enter");
	const turns = page.locator("article.workspace-chat-turn");
	await turns.first().waitFor({ timeout: 60_000 });
	const finished = page.locator(
		"article.workspace-chat-turn[data-status]:not([data-status=running]):not([data-status=retrying])",
	);
	const turn = await finished
		.first()
		.waitFor({ timeout: 240_000 })
		.then(
			() => finished.first(),
			() => turns.first(),
		);
	// The agent's steps are folded away; open them so they are reported too.
	for (const steps of await turn
		.locator(".workspace-chat-activity-summary")
		.all())
		await steps.click({ timeout: 5_000 }).catch(() => {});
	const conversationId = new URL(page.url()).searchParams.get("conversation");
	const result = {
		workspaceId,
		conversationId,
		turnId: await turn.getAttribute("data-chat-turn-id"),
		status: await turn.getAttribute("data-status"),
		shown: (await turn.innerText()).replaceAll(email, "<test account>"),
		receivedFrames: [...new Set(frames.received)],
		signedInSubject: session.subject,
		tenantId: session.tenantId,
		screenshot: await screenshot(page, "chat", { screenshotDir, email }),
	};
	const chatDeleted = await deleteOpenChat(page).then(
		() => true,
		() => false,
	);
	return { ...result, chatDeleted };
}
