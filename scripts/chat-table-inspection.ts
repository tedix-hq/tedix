import type { Frame, Page, WebSocket } from "playwright";

type Frames = { sent: string[]; received: string[]; caughtUp: boolean };

/** Record chat socket frame types; generation shows as frames after catch-up. */
export function watchChatSocket(page: Page): Frames {
	const frames: Frames = { sent: [], received: [], caughtUp: false };
	const type = (payload: string | Buffer) => {
		try {
			return String(JSON.parse(String(payload)).type ?? "");
		} catch {
			return "";
		}
	};
	page.on("websocket", (socket: WebSocket) => {
		socket.on("framesent", ({ payload }) => {
			const t = type(payload);
			if (t) frames.sent.push(t);
		});
		socket.on("framereceived", ({ payload }) => {
			const t = type(payload);
			if (t === "caught_up") frames.caughtUp = true;
			else if (t && frames.caughtUp) frames.received.push(t);
		});
	});
	return frames;
}

/**
 * Every place the page shows the account's address, to keep it out of
 * evidence. A page locator does not look inside frames, and the welcome shows
 * the address in one.
 */
export const addressIn = (page: Page, email: string) =>
	page.frames().map((frame) => frame.getByText(email, { exact: false }));

export async function screenshot(
	page: Page,
	name: string,
	{ screenshotDir, email }: { screenshotDir: string; email: string },
) {
	const path = `${screenshotDir}/${name}.png`;
	await page.screenshot({
		path,
		fullPage: false,
		mask: addressIn(page, email),
	});
	return path;
}

/** Rows of the table inside the view's sandboxed frames, header excluded. */
export async function tableRows(page: Page): Promise<string[][] | null> {
	const read = async (frame: Frame) =>
		frame
			.locator("table tr, [role=row]")
			.evaluateAll((rows) =>
				rows
					.map((row) =>
						[...row.querySelectorAll("td, [role=cell], [role=gridcell]")].map(
							(cell) => (cell.textContent ?? "").trim(),
						),
					)
					.filter((cells) => cells.length > 0),
			)
			.catch(() => [] as string[][]);
	for (let i = 0; i < 40; i++) {
		for (const frame of page.frames()) {
			if (frame === page.mainFrame()) continue;
			const rows = await read(frame);
			if (rows.length) return rows;
		}
		await page.waitForTimeout(500);
	}
	return null;
}

export async function turnIds(page: Page) {
	return page
		.locator("article.workspace-chat-turn")
		.evaluateAll((nodes) =>
			nodes.map((node) => node.getAttribute("data-chat-turn-id")),
		);
}

export const workspaceMessageBox = (page: Page) =>
	page.getByLabel("Message the workspace", { exact: true });

/** Open the workspace chat, closing the welcome a new account sees first. */
export async function openChat(
	page: Page,
	{
		organizationUrl,
		workspaceId,
	}: { organizationUrl: string; workspaceId: string },
	conversationId?: string,
) {
	const url = new URL(`/workspace/${workspaceId}`, organizationUrl);
	url.searchParams.set("pane", "chat");
	if (conversationId) url.searchParams.set("conversation", conversationId);
	// The welcome covers the chat and blocks its buttons. Closing it leaves for
	// Home, so close it before the chat starts and open the workspace again.
	const isNew = await loadChat(page, url);
	if (!isNew) return;
	await closeWelcome(page);
	if (await loadChat(page, url))
		throw new Error("The welcome was closed, but Tedix OS still shows it.");
}

/** Load the chat; tells whether the account still has to see the welcome. */
async function loadChat(page: Page, url: URL) {
	const profile = page
		.waitForResponse(
			(response) =>
				response.ok() &&
				new URL(response.url()).pathname === "/api/rpc/userProfile/getMine",
			{ timeout: 160_000 },
		)
		.then((response) => response.json())
		.then(
			(body: { json?: { welcomeCompleted?: boolean } }) =>
				body.json?.welcomeCompleted,
			() => undefined,
		);
	// The session hand-off can stall on "Opening Tedix…", sometimes before the
	// load event; wait for the composer instead, and reload once.
	await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
	if (new URL(page.url()).pathname.includes("login"))
		throw new Error(`Tedix OS asked for sign-in at ${page.url()}`);
	const composer = workspaceMessageBox(page);
	if (
		!(await composer
			.waitFor({ timeout: 60_000 })
			.then(() => true)
			.catch(() => false))
	) {
		await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
		await composer.waitFor({ timeout: 90_000 });
	}
	const welcomeCompleted = await profile;
	if (welcomeCompleted === undefined)
		throw new Error("Could not read whether the account finished its welcome.");
	return !welcomeCompleted;
}

/** Skip the first-run welcome with its own Close button, as a person would. */
async function closeWelcome(page: Page) {
	const welcome = page.getByRole("dialog", { name: "Welcome to Tedix" });
	const close = welcome.getByRole("button", { name: "Close", exact: true });
	await close.waitFor({ timeout: 30_000 });
	// It closes only after Tedix saved that it was seen. A click can be lost
	// while the page still loads, and a save can fail, so try again.
	for (let attempt = 0; attempt < 5; attempt++) {
		await close.click({ timeout: 5_000 }).catch(() => {});
		const closed = await welcome
			.waitFor({ state: "hidden", timeout: 6_000 })
			.then(
				() => true,
				() => false,
			);
		if (!closed) continue;
		// Let it finish going to Home, or it would replace the next page.
		await page.waitForURL((url) => url.pathname === "/chat", {
			timeout: 30_000,
			waitUntil: "commit",
		});
		return;
	}
	throw new Error("The welcome did not close.");
}

/**
 * Delete the test chat that `page` shows, and wait until it is gone. The page
 * leaves the chat only when the workspace reports it deleted; a chat that is
 * still replying is not deleted, and this throws.
 */
export async function deleteOpenChat(page: Page) {
	if (!new URL(page.url()).searchParams.has("conversation"))
		throw new Error("The page shows no saved chat to delete.");
	await page.getByRole("button", { name: "Chat actions", exact: true }).click();
	await page.getByRole("menuitem", { name: "Delete…", exact: true }).click();
	await page
		.getByRole("alertdialog", { name: "Delete chat", exact: true })
		.getByRole("button", { name: "Delete", exact: true })
		.click();
	await page.waitForURL((url) => !url.searchParams.has("conversation"), {
		timeout: 30_000,
		waitUntil: "commit",
	});
}

/** Fail inside the run, so the test chat is still deleted. */
export function stop(message: string): never {
	throw new Error(message);
}
