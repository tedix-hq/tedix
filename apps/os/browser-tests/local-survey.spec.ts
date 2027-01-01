import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const columns = ["Score", "Team", "Comment"];
const handovers = "I lose the thread when a case changes hands.";
const search = "I search twice before I find the right guide.";
const approvals = "A small purchase can wait three days for approval.";
const initialRows = [
	{ team: "Support", counts: [12, 5, 3] },
	{ team: "Product", counts: [4, 11, 5] },
	{ team: "Operations", counts: [6, 4, 10] },
].flatMap(({ team, counts }) =>
	counts.flatMap((count, index) =>
		Array.from({ length: count }, (_, row) => [
			3,
			team,
			row === 0 && index === ["Support", "Product", "Operations"].indexOf(team)
				? [handovers, search, approvals][index]!
				: [
						"The handover needs more context.",
						"Search needs better filters.",
						"Approval takes too long.",
					][index]!,
		]),
	),
);
const lateRows = [
	[4, "Support", "A clearer handover would help."],
	[3, "Support", "Search still takes too long."],
	[2, "Product", "Finding a guide is difficult."],
	[3, "Operations", "The handoff needs more context."],
	[2, "Operations", "We waited for approval again."],
] as const;

const fixture = await startFixtureServer("/", { shared: false });
try {
	const mock = Bun.spawn(
		[
			process.execPath,
			new URL("../dev/mock-workspace-object.ts", import.meta.url).pathname,
		],
		{
			env: {
				...process.env,
				TEDIX_LOCAL_OS_PORT: new URL(fixture.origin).port,
				WORKSPACE_MOCK_PORT: "0",
				WORKSPACE_MOCK_TOKEN_GAP_MS: "0",
			},
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	try {
		const startup = await mock.stdout.getReader().read();
		const port = /localhost:(\d+)/.exec(
			new TextDecoder().decode(startup.value),
		)?.[1];
		assert(port, "The local workspace chat stand-in must start.");
		const browser = await chromium.launch({ headless: true });
		try {
			for (const width of [1440, 375]) {
				const context = await browser.newContext({
					viewport: { width, height: 900 },
					isMobile: width === 375,
					hasTouch: width === 375,
				});
				try {
					const rpc = async (method: string, input: unknown) => {
						const response = await context.request.post(
							`${fixture.origin}/api/rpc/osWorkspaces/${method}`,
							{ data: { json: input } },
						);
						assert(response.ok(), `${method}: ${await response.text()}`);
						return (await response.json()).json;
					};
					const { workspace } = await rpc("workspaces/create", {
						name: "Fictional survey",
						visibility: "private",
					});
					const { output } = await rpc("outputs/create", {
						workspaceId: workspace.id,
						kind: "sheet",
						title: "Survey responses",
						content: {
							kind: "sheet",
							columns,
							rows: [columns, ...initialRows],
						},
					});
					const page = await context.newPage();
					await page.routeWebSocket(
						/\/workspace\/[^/]+\/chat(?:\?|$)/,
						(socket) => {
							const { pathname, search } = new URL(socket.url());
							const upstream = new WebSocket(
								`ws://localhost:${port}${pathname}${search}`,
							);
							const ready = new Promise<void>((resolve) =>
								upstream.addEventListener("open", () => resolve(), {
									once: true,
								}),
							);
							upstream.onmessage = ({ data }) => socket.send(String(data));
							upstream.onclose = () => void socket.close();
							socket.onClose(() => upstream.close());
							socket.onMessage(async (message) => {
								await ready;
								upstream.send(message);
							});
						},
					);
					await page.goto(
						`${fixture.origin}/workspace/${workspace.id}?pane=chat`,
					);
					const ask = async (
						version: number,
						total: number,
						counts: number[],
					) => {
						await page
							.getByRole("textbox", { name: "Message the workspace" })
							.fill(
								`Analyze the survey ${fixture.origin}/outputs/${output.id}`,
							);
						await page
							.getByRole("button", { name: "Send", exact: true })
							.click();
						const reply = page
							.locator(
								'[data-testid="workspace-chat-turn"][data-status="done"] .workspace-chat-prose',
							)
							.filter({ hasText: `Survey summary · version ${version}` });
						await reply.getByText(new RegExp(`Analyzed ${total} `)).waitFor();
						for (const [index, theme] of [
							"Handovers",
							"Search",
							"Approvals",
						].entries())
							await reply
								.getByText(new RegExp(`${theme}: ${counts[index]} \\(`))
								.first()
								.waitFor();
						return reply;
					};
					const first = await ask(1, 60, [22, 20, 18]);
					await first.getByText(/Support: 20 /).waitFor();
					const citation = first.getByRole("link", { name: "C2", exact: true });
					const href = await citation.getAttribute("href");
					assert(href);
					const sheet = await context.newPage();
					await sheet.goto(new URL(href, fixture.origin).href);
					await sheet.getByText("Version 1", { exact: true }).waitFor();
					await sheet
						.getByRole("link", { name: "Open current version" })
						.click();
					const frame = sheet
						.frameLocator('iframe[title]:not([title=""])')
						.first()
						.frameLocator("iframe");
					const range = frame.getByRole("textbox", { name: "Cell or range" });
					await range.fill("A62");
					await range.press("Enter");
					const firstMissingRow = frame.getByRole("gridcell", {
						name: /^A62:/,
					});
					if (width === 375) await firstMissingRow.tap();
					else await firstMissingRow.click();
					const saved = sheet.waitForResponse(
						(response) =>
							response.url().endsWith("/api/rpc/osWorkspaces/outputs/patch") &&
							response.ok(),
					);
					await firstMissingRow.evaluate(
						(cell, values) => {
							const clipboardData = new DataTransfer();
							clipboardData.setData("text/plain", values);
							cell.dispatchEvent(
								new ClipboardEvent("paste", { bubbles: true, clipboardData }),
							);
						},
						lateRows.map((row) => row.join("\t")).join("\n"),
					);
					await saved;
					await sheet.close();
					const second = await ask(2, 65, [24, 22, 19]);
					await second.getByText(/Support: 22 /).waitFor();
					const lateCitation = second
						.getByRole("link", { name: "C65", exact: true })
						.first();
					const quoteCitations = [
						{ row: 2, quote: handovers },
						{ row: 26, quote: search },
						{ row: 52, quote: approvals },
					].map(({ row, quote }) => ({
						link: first
							.locator("li")
							.filter({ hasText: `“${quote}”` })
							.getByRole("link", { name: `C${row}`, exact: true }),
						quote,
					}));
					for (const { link, quote, version } of [
						...quoteCitations.map((citation) => ({ ...citation, version: 1 })),
						{ link: lateCitation, quote: lateRows[3][2], version: 2 },
					]) {
						const href = await link.getAttribute("href");
						assert(href);
						const source = await context.newPage();
						try {
							await source.goto(new URL(href, fixture.origin).href);
							await source
								.getByText(`Version ${version}`, { exact: true })
								.waitFor();
							await source
								.locator("td:focus")
								.filter({ hasText: quote })
								.waitFor();
						} finally {
							await source.close();
						}
					}
					console.log(
						`PASS ${width}px: 60 → 65 answers; all three old quote links and a new count link opened their exact saved cells.`,
					);
				} finally {
					await context.close();
				}
			}
		} finally {
			await browser.close();
		}
	} finally {
		mock.kill();
		await mock.exited;
	}
} finally {
	await fixture.stop();
}
