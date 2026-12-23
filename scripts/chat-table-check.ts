#!/usr/bin/env bun
/**
 * Live check of a table view in workspace chat, run as the designated test
 * account in a fresh headless browser:
 *   1. First render: a new reply's table view shows without Retry.
 *   2. Reopen: opening the same chat again shows the view and starts no
 *      second generation (no send or retry frame, no new turn).
 *   3. Genuine failure: when the widget load really fails (the test browser
 *      drops that request), the view says it could not be loaded and Retry
 *      shows it once the load works again.
 * Then it deletes the test chat.
 *
 * Use a disposable workspace reserved for this check; the account signs in
 * with the email code and leaves before consent, so it creates no sign-in.
 * Only for the dedicated test account whose owner allows agents to use it.
 * See docs/engineering/platform/connect-signin-check.md.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Page } from "playwright";
import * as z from "zod";
import {
	openChat,
	screenshot,
	stop,
	tableRows,
	turnIds,
	watchChatSocket,
} from "./chat-table-inspection";
import {
	discover,
	fail,
	log,
	type SignInOptions,
	signInWithoutConsent,
} from "./lib/test-account-sign-in";

const { values: flags } = parseArgs({
	options: {
		email: { type: "string" },
		workspace: { type: "string" },
		"connect-url": {
			type: "string",
			default: "https://connect.mcp.tedix.dev/mcp",
		},
		"organization-url": {
			type: "string",
			default: "https://tedix.os.tedix.dev",
		},
		prompt: {
			type: "string",
			default:
				"A customer wants to pay one invoice in two parts. Show the four follow-up steps to accept that split payment as a table view with the columns Step, Owner, Due and Status. Use example values only; do not change, send or save anything.",
		},
		debug: { type: "boolean", default: false },
		"screenshot-dir": { type: "string" },
	},
});

const workspaceId = z
	.uuid()
	.parse(flags.workspace, { error: () => "pass --workspace <uuid>" });
const organizationUrl = flags["organization-url"] as string;
const chatLocation = { organizationUrl, workspaceId };
const screenshotDir =
	flags["screenshot-dir"] ?? `/tmp/tedix-chat-table-check-${Date.now()}`;
mkdirSync(screenshotDir, { recursive: true });
const options = {
	email:
		(flags.email ?? process.env.TEDIX_TEST_SIGNIN_EMAIL)?.trim() ||
		fail("set TEDIX_TEST_SIGNIN_EMAIL to the designated test account address"),
	connectUrl: flags["connect-url"] as string,
	organizationName: "",
	debug: flags.debug as boolean,
	screenshotDir,
} satisfies SignInOptions;

const UNAVAILABLE = "This view could not be loaded.";
const REPLY_TIMEOUT = 240_000;

const GENERATION = new Set([
	"turn.model",
	"assistant.delta",
	"step.started",
	"view.shown",
	"turn.retrying",
]);

async function main() {
	const { chromium } = await import("playwright");
	const d = await discover(options.connectUrl);
	const browser = await chromium.launch({ headless: true });
	const context = await browser.newContext({
		viewport: { width: 1440, height: 1000 },
		serviceWorkers: "block",
	});
	const result: Record<string, unknown> = { workspaceId, screenshotDir };
	let conversationId: string | undefined;
	let page: Page | undefined;
	try {
		log("signing in the test account with an email code, without consent");
		await signInWithoutConsent(context, d, options);

		// 1. First render of a fresh reply.
		page = await context.newPage();
		const first = watchChatSocket(page);
		const widgetLoads: number[] = [];
		page.on("response", (response) => {
			if (new URL(response.url()).pathname === "/widgets/resource")
				widgetLoads.push(response.status());
		});
		await openChat(page, chatLocation);
		const box = page.getByPlaceholder("Ask this workspace…");
		await box.fill(flags.prompt as string);
		await box.press("Enter");
		const view = page.getByTestId("workspace-chat-view").first();
		const approval = page.getByTestId("workspace-chat-approval");
		await Promise.race([
			view.waitFor({ timeout: REPLY_TIMEOUT }),
			approval.waitFor({ timeout: REPLY_TIMEOUT }).then(() => {
				throw new Error(
					"the reply asked for an approval; this check approves nothing",
				);
			}),
		]);
		conversationId =
			new URL(page.url()).searchParams.get("conversation") ?? undefined;
		await page
			.getByTestId("workspace-chat-working")
			.waitFor({ state: "detached", timeout: REPLY_TIMEOUT });
		const rows = await tableRows(page);
		const firstTurns = await turnIds(page);
		const firstUnavailable = await page.getByText(UNAVAILABLE).count();
		result.firstRender = {
			conversationId,
			turnIds: firstTurns,
			tableRows: rows,
			unavailableShown: firstUnavailable > 0,
			widgetLoadStatuses: widgetLoads,
			sentFrames: [...first.sent],
			screenshot: await screenshot(page, "1-first-render", options),
		};
		if (!conversationId) stop("the chat address carries no conversation");
		if (firstUnavailable || !rows || rows.length !== 4)
			stop(
				`first render: unavailable=${firstUnavailable}, rows=${JSON.stringify(rows)}`,
			);
		await page.close();

		// 2. Reopen the same chat in a new page: no second generation.
		page = await context.newPage();
		const reopen = watchChatSocket(page);
		await openChat(page, chatLocation, conversationId);
		await page
			.getByTestId("workspace-chat-view")
			.first()
			.waitFor({ timeout: 60_000 });
		const reopenRows = await tableRows(page);
		await page.waitForTimeout(20_000);
		const reopenTurns = await turnIds(page);
		const generation = reopen.received.filter((t) => GENERATION.has(t));
		const resent = reopen.sent.filter((t) => /send|retry|turn/.test(t));
		const reopenUnavailable = await page.getByText(UNAVAILABLE).count();
		result.reopen = {
			turnIds: reopenTurns,
			tableRows: reopenRows,
			unavailableShown: reopenUnavailable > 0,
			caughtUp: reopen.caughtUp,
			generationFramesAfterCatchUp: generation,
			sentFrames: [...reopen.sent],
			screenshot: await screenshot(page, "2-reopen", options),
		};
		if (
			reopenUnavailable ||
			reopenRows?.length !== 4 ||
			generation.length ||
			resent.length ||
			JSON.stringify(reopenTurns) !== JSON.stringify(firstTurns)
		)
			stop(`reopen: ${JSON.stringify(result.reopen)}`);
		await page.close();

		// 3. A genuine widget load failure keeps Retry, and Retry recovers.
		page = await context.newPage();
		const failure = watchChatSocket(page);
		let dropped = 0;
		await page.route("**/widgets/resource?**", (route) => {
			dropped++;
			return route.abort("connectionfailed");
		});
		await openChat(page, chatLocation, conversationId);
		const unavailable = page.getByText(UNAVAILABLE).first();
		await unavailable.waitFor({ timeout: 60_000 });
		const failedShot = await screenshot(page, "3-load-failed", options);
		await page.unroute("**/widgets/resource?**");
		const retry = page
			.getByTestId("workspace-chat-view")
			.first()
			.getByRole("button", { name: "Retry", exact: true });
		await retry.click();
		const retriedRows = await tableRows(page);
		const afterRetryUnavailable = await page.getByText(UNAVAILABLE).count();
		result.genuineFailure = {
			droppedWidgetLoads: dropped,
			unavailableShown: true,
			retryShownTable: retriedRows,
			unavailableAfterRetry: afterRetryUnavailable > 0,
			sentFrames: [...failure.sent],
			generationFramesAfterCatchUp: failure.received.filter((t) =>
				GENERATION.has(t),
			),
			screenshots: [
				failedShot,
				await screenshot(page, "4-after-retry", options),
			],
		};
		if (afterRetryUnavailable || retriedRows?.length !== 4)
			stop(`retry: ${JSON.stringify(result.genuineFailure)}`);
		result.pass = true;
	} catch (error) {
		result.pass = false;
		result.error = String(error);
		if (page && !page.isClosed())
			result.failureScreenshot = await screenshot(
				page,
				"failure",
				options,
			).catch(() => null);
		process.exitCode = 1;
	} finally {
		if (conversationId) {
			// A failed step can leave its page stuck; delete from a fresh one.
			if (page && !page.isClosed()) await page.close();
			const cleanup = await context.newPage();
			await openChat(cleanup, chatLocation, conversationId)
				.then(() =>
					cleanup
						.getByRole("button", { name: "Delete conversation", exact: true })
						.first()
						.click(),
				)
				.then(() =>
					cleanup
						.getByRole("button", { name: "Delete", exact: true })
						.last()
						.click(),
				)
				.then(() => cleanup.waitForTimeout(3000))
				.then(() => (result.chatDeleted = true))
				.catch((error) => {
					result.chatDeleted = false;
					console.error(`test chat ${conversationId} not deleted: ${error}`);
				});
		}
		writeFileSync(
			`${screenshotDir}/result.json`,
			JSON.stringify(result, null, 2),
		);
		console.log(JSON.stringify(result, null, 2));
		await browser.close();
	}
}

await main();
