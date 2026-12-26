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

export async function screenshot(
	page: Page,
	name: string,
	{ screenshotDir, email }: { screenshotDir: string; email: string },
) {
	const path = `${screenshotDir}/${name}.png`;
	// The account's address appears in the sidebar; keep it out of evidence.
	await page.screenshot({
		path,
		fullPage: false,
		mask: [page.getByText(email, { exact: false })],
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
	// The session hand-off can stall on "Opening Tedix…", sometimes before the
	// load event; wait for the composer instead, and reload once.
	await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
	if (new URL(page.url()).pathname.includes("login"))
		throw new Error(`Tedix OS asked for sign-in at ${page.url()}`);
	const composer = page.getByPlaceholder("Ask this workspace…");
	if (
		!(await composer
			.waitFor({ timeout: 60_000 })
			.then(() => true)
			.catch(() => false))
	) {
		await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
		await composer.waitFor({ timeout: 90_000 });
	}
}

/** Delete the test chat that `page` shows. */
export async function deleteOpenChat(page: Page) {
	await page
		.getByRole("button", { name: "Delete conversation", exact: true })
		.first()
		.click();
	await page
		.getByRole("button", { name: "Delete", exact: true })
		.last()
		.click();
	await page.waitForTimeout(3000);
}

/** Fail inside the run, so the test chat is still deleted. */
export function stop(message: string): never {
	throw new Error(message);
}
