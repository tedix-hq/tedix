import assert from "node:assert/strict";
import { chromium, type Locator, type Page } from "playwright";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

// The classic fixture includes pending approval requests without sending anything.
process.env.TEDIX_OS_FIXTURE_PACK = "classic";
const server = await startFixtureServer("/", { shared: false });
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const authoredText = "New slide";
const editors = [
	{
		kind: "document",
		content: {
			kind: "document",
			blocks: [],
			richText: {
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [{ type: "text", text: authoredText }],
					},
				],
			},
		},
		german: "Dokument formatieren",
		english: "Document formatting",
	},
	{
		kind: "sheet",
		content: { kind: "sheet", columns: ["Item"], rows: [[authoredText]] },
		german: "Tabellenwerkzeuge",
		english: "Sheet tools",
	},
	{
		kind: "presentation",
		content: {
			kind: "presentation",
			slides: [{ title: authoredText, bullets: [] }],
		},
		german: "Folienwerkzeuge",
		english: "Slide tools",
	},
] as const;

async function fits(target: Locator, width: number) {
	await target.waitFor({ timeout: 30_000 });
	const box = await target.boundingBox();
	assert(
		box && box.x >= -1 && box.x + box.width <= width + 1,
		JSON.stringify(box),
	);
}

async function pageFits(page: Page) {
	for (const context of page.frames()) {
		const { width, scrollWidth } = await context.evaluate(() => ({
			width: document.documentElement.clientWidth,
			scrollWidth: document.documentElement.scrollWidth,
		}));
		assert(
			scrollWidth <= width + 1,
			`${context.url()}: ${scrollWidth} > ${width}`,
		);
	}
}

try {
	browser = await chromium.launch();
	const rpc = async (method: string, input: unknown) => {
		const response = await fetch(`${server.origin}/api/rpc/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ json: input }),
		});
		if (!response.ok) throw new Error(`${method}: ${await response.text()}`);
		return (await response.json()).json;
	};
	const { workspace } = await rpc("osWorkspaces/workspaces/create", {
		name: "German copy browser test",
		visibility: "private",
	});
	const editorUrls = [];
	for (const editor of editors) {
		const { output } = await rpc("osWorkspaces/outputs/create", {
			workspaceId: workspace.id,
			kind: editor.kind,
			title: authoredText,
			content: editor.content,
		});
		await installFixtureEditor(rpc, workspace.id, output.id, editor.kind);
		editorUrls.push({
			...editor,
			url: `/workspace/${workspace.id}?workpiece=output%3A${output.id}&pane=workpiece`,
		});
	}

	for (const [locale, widths] of [
		["de-DE", [1280, 375]],
		["en-US", [1280]],
	] as const) {
		const german = locale === "de-DE";
		const { preferences, revision } = await rpc(
			"userSettings/getPreferences",
			{},
		);
		await rpc("userSettings/updatePreferences", {
			preferences: { ...preferences, locale },
			expectedRevision: revision,
		});
		for (const width of widths) {
			const context = await browser.newContext({
				viewport: { width, height: 844 },
				...(width === 375 ? { isMobile: true, hasTouch: true } : {}),
			});
			try {
				const page = await context.newPage();
				for (const editor of editorUrls) {
					await page.goto(server.origin + editor.url, {
						waitUntil: "domcontentloaded",
					});
					const frame = page
						.frameLocator("iframe[title]")
						.first()
						.frameLocator("iframe");
					await fits(
						frame.getByRole("toolbar", {
							name: german ? editor.german : editor.english,
						}),
						width,
					);
					await frame
						.getByText(authoredText, { exact: true })
						.first()
						.waitFor({ state: "attached" });
					await pageFits(page);
					if (editor.kind === "document") {
						await frame
							.getByRole("button", {
								name: german ? "Mehr" : "More",
								exact: true,
							})
							.click();
						await frame
							.getByText(german ? "2 Wörter" : "2 words", { exact: true })
							.waitFor();
					}
					if (editor.kind === "sheet") {
						await frame
							.getByRole("button", {
								name: german ? "Weitere Aktionen" : "More actions",
								exact: true,
							})
							.click();
						await fits(
							frame.getByRole("menu", {
								name: german ? "Weitere Aktionen" : "More actions",
							}),
							width,
						);
					}
				}
				await page.goto(`${server.origin}/inbox`, {
					waitUntil: "domcontentloaded",
				});
				await fits(
					page.getByRole("heading", {
						name: german ? "Posteingang" : "Inbox",
						exact: true,
					}),
					width,
				);
				await fits(
					page.getByRole("heading", {
						name: german ? "Ungelesene Mitteilungen" : "Unread notices",
						exact: true,
					}),
					width,
				);
				await pageFits(page);
				await page
					.getByRole("button", {
						name: german
							? /^Aktivitäten und Freigaben:/
							: /^Activity and approvals:/,
					})
					.click();
				const approvals = page.locator("[data-approvals-popover]");
				const review = approvals.getByRole("tab", {
					name: german ? /^Für dich/ : /^Needs you/,
				});
				await fits(review, width);
				await review.click();
				await approvals
					.getByRole("button", {
						name: german ? /^Offene Anfragen/ : /^Waiting requests/,
					})
					.click();
				await fits(
					approvals
						.getByRole("button", {
							name: german ? "Genehmigen" : "Approve",
							exact: true,
						})
						.first(),
					width,
				);
				await pageFits(page);

				await page.goto(`${server.origin}/chat`, {
					waitUntil: "domcontentloaded",
				});
				await fits(
					page.getByRole("textbox", {
						name: german ? "Nachricht an Tedix" : "Message Tedix",
					}),
					width,
				);
				await fits(
					page.getByRole("button", {
						name: german ? "Senden" : "Send",
						exact: true,
					}),
					width,
				);
				await pageFits(page);
				console.log(
					`${locale}, ${width}px: editor toolbars, Inbox with approvals, and Chat fit; file content preserved.`,
				);
			} finally {
				await context.close();
			}
		}
	}
} finally {
	await browser?.close();
	await server.stop();
}
