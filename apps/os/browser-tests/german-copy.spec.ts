import assert from "node:assert/strict";
import { chromium, type Locator, type Page, type Route } from "playwright";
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
	const {
		data: [task],
	} = await rpc("workItems/list", { limit: 1 });
	const editorUrls = [];
	for (const editor of editors) {
		const { output, revision } = await rpc("osWorkspaces/outputs/create", {
			workspaceId: workspace.id,
			kind: editor.kind,
			title: authoredText,
			content: editor.content,
		});
		await installFixtureEditor(rpc, workspace.id, output.id, editor.kind);
		editorUrls.push({
			...editor,
			output,
			revision,
			url: `/workspace/${workspace.id}?workpiece=output%3A${output.id}&pane=workpiece`,
		});
	}

	for (const [locale, widths] of [
		["de-DE", [1280, 375]],
		["en-US", [1280, 375]],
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
				locale,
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
								name: german
									? "Schrift, Breite, Fußzeile und Erscheinungsbild"
									: "Typeface, width, page footer, company look",
								exact: true,
							})
							.waitFor({ state: "attached" });
						await frame
							.getByTitle(
								german
									? "Änderungen vorschlagen, statt sie direkt vorzunehmen"
									: "Suggest changes instead of making them",
							)
							.waitFor({ state: "attached" });
						await frame
							.getByRole("button", {
								name: german ? "Mehr" : "More",
								exact: true,
							})
							.click();
						await frame
							.getByText(german ? "2 Wörter" : "2 words", { exact: true })
							.waitFor();
						for (const name of [
							german
								? "Als Word mit Kommentaren exportieren"
								: "Export as Word with comments",
							german
								? "PDF-Vorschau mit Titel und Revision"
								: "PDF with title and revision preview",
						])
							await frame
								.getByRole("menuitem", { name, exact: true })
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
				await page.goto(`${server.origin}/account/settings/notifications`, {
					waitUntil: "domcontentloaded",
				});
				await fits(
					page.getByRole("heading", {
						name: german ? "Push-Benachrichtigungen" : "Push notifications",
					}),
					width,
				);
				await pageFits(page);

				await page.route("**/api/rpc/workItems/listActivity", async (route) => {
					const types = route.request().postDataJSON().json.eventTypes;
					if (!types?.includes("work.reopened")) return route.continue();
					await route.fulfill({
						json: {
							json: {
								events: [],
								insights: [],
								insightTotals: [
									{ eventType: "work.landed", count: 1 },
									{ eventType: "work.completed", count: 2 },
								],
							},
						},
					});
				});
				await page.goto(`${server.origin}/work?tab=insights`, {
					waitUntil: "domcontentloaded",
				});
				await fits(
					page.getByRole("combobox", { name: german ? "Zeitraum" : "Period" }),
					width,
				);
				await fits(
					page.getByRole("heading", {
						name: german
							? "Eine Änderung wurde gespeichert. 2 Aufgaben wurden abgeschlossen."
							: "One change was saved. 2 tasks closed.",
					}),
					width,
				);
				await pageFits(page);
				await page.goto(`${server.origin}/work?tab=updates`, {
					waitUntil: "domcontentloaded",
				});
				await fits(
					page.getByRole("region", {
						name: german ? "Aktivitäten" : "Activity",
						exact: true,
					}),
					width,
				);
				await pageFits(page);

				await page.goto(`${server.origin}/work/items/${task.id}`, {
					waitUntil: "domcontentloaded",
				});
				await page
					.getByRole("button", {
						name: german ? "Weitere Aufgabenaktionen" : "More task actions",
					})
					.click();
				await fits(
					page.getByRole("menuitem", {
						name: german ? "Aufgaben-ID kopieren" : "Copy task ID",
					}),
					width,
				);
				await page
					.getByRole("menuitem", {
						name: german ? "Aufgabenmeldungen …" : "Task updates…",
					})
					.click();
				await fits(
					page.getByRole("dialog", {
						name: german ? "Aufgabenmeldungen" : "Task updates",
					}),
					width,
				);
				await pageFits(page);

				await page.goto(`${server.origin}/?setup=1`, {
					waitUntil: "domcontentloaded",
				});
				const welcome = page
					.frameLocator(
						`iframe[title="${german ? "Einführung in Tedix" : "Tedix welcome"}"]`,
					)
					.frameLocator("iframe");
				await fits(
					welcome.getByRole("textbox", {
						name: german ? "Dein Name" : "Your name",
					}),
					width,
				);
				await fits(
					welcome.getByRole("button", { name: german ? "Weiter" : "Continue" }),
					width,
				);
				await pageFits(page);

				for (const editor of editorUrls) {
					const share = {
						organization: { name: "Example", locale },
						share: {
							id: "test-share",
							resourceType: "output",
							access: "anyone_with_link",
							role: "viewer",
							effectiveRole: "viewer",
							revisionMode: "living",
						},
						resource: {
							type: "output",
							output: editor.output,
							revision: editor.revision,
						},
						sessionToken: "b".repeat(43),
					};
					const fulfillShare = (route: Route) => route.fulfill({ json: share });
					await page.route("**/api/os-shared/{redeem,session}", fulfillShare);
					await page.goto(`${server.origin}/shared#token=${"a".repeat(43)}`, {
						waitUntil: "domcontentloaded",
					});
					const reader = page.locator("[data-shared-output]");
					await reader
						.getByText(authoredText, { exact: true })
						.first()
						.waitFor();
					if (editor.kind === "sheet")
						await fits(
							reader.getByText(
								german ? "1 Zeile · 1 Spalte" : "1 row · 1 column",
								{ exact: true },
							),
							width,
						);
					if (editor.kind === "presentation")
						await fits(
							reader.getByRole("button", {
								name: german ? "Nächste Folie" : "Next slide",
							}),
							width,
						);
					await pageFits(page);
					await page.unroute("**/api/os-shared/{redeem,session}", fulfillShare);
				}
				console.log(
					`${locale}, ${width}px: editor toolbars, Inbox, Chat, notifications, Insights, Updates, task actions, onboarding and guest readers fit; file content preserved.`,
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
