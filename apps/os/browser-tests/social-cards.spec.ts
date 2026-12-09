import { waitForFixtureServer } from "../dev/fixture-server-readiness";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interactions";
import { DeckCardSchema } from "@tedix/api-contract/schemas/attention";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";

import { startFixtureServer } from "./fixture-server";

// Journey: with Inbox and Social factory sheets installed, a person on a phone browses the read-only card review without recording anything, decides and reopens a Social card, and finds the card in Activity's Apps timeline and the Deck; then a Deck verdict is saved into the factory sheet's own row, leaves Feed's needs-you links, and a failed verdict leaves the card and its cells unchanged.
// One phone pass: nothing in this journey depends on the theme, and the phone is where the review, Feed and Deck could overflow.

// Factory cards are app activity: the Apps chip in In progress's Latest
// updates shows their timeline. Since bbf04f888c that feed shows its chips
// directly instead of behind a Feed options disclosure.
async function openAppActivity(page: Page) {
	await page.goto(`${origin}/work?tab=in-progress`);
	await page.getByRole("button", { name: "Apps", exact: true }).click();
}

// The Deck keeps the first card it shows in place while factory sources are
// still loading, so the fresh native question can lead. Step to a card.
async function openDeckCard(page: Page, name: RegExp) {
	await page.goto(`${origin}/work?tab=needs-you&type=decisions`);
	const card = page.getByRole("region", { name });
	const next = page
		.getByRole("navigation", { name: "Move between cards" })
		.getByRole("button", { name: "Next", exact: true });
	const deadline = Date.now() + 30_000;
	while (!(await card.isVisible())) {
		assert(Date.now() < deadline, `Deck never showed ${name}`);
		if ((await next.isVisible()) && (await next.isEnabled()))
			await next.click();
		else await page.waitForTimeout(250);
	}
}
const externalOrigin = process.env.SOCIAL_CARDS_ORIGIN;
const server = externalOrigin
	? undefined
	: await startFixtureServer("/", { shared: false });
const origin = externalOrigin ?? server!.origin;
async function rpc(path: string, input: unknown) {
	const response = await fetch(`${origin}/api/rpc/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ json: input }),
	});
	assert(response.ok, `${path}: ${await response.clone().text()}`);
	return (await response.json()).json;
}
let browser: Browser | undefined;
try {
	if (externalOrigin) await waitForFixtureServer(externalOrigin);
	browser = await chromium.launch({ headless: true });
	const { items: spaces } = await rpc("osWorkspaces/workspaces/list", {
		status: "active",
		limit: 100,
	});
	const workspaceId = spaces[0].id;
	const preferences = await rpc("userSettings/getPreferences", {});
	delete preferences.preferences.activityFeed;
	await rpc("userSettings/updatePreferences", {
		preferences: preferences.preferences,
		expectedRevision: preferences.revision,
	});
	const { data: projects } = await rpc("projects/list", { limit: 100 });
	const projectId = projects[0].id;
	const stamp = Date.now();
	const sources = ["Inbox", "Social"].map((label) => ({
		label,
		workspaceId,
		cardSheetPrefix: `Test ${stamp} ${label} cards `,
		maxRuns: 3,
		columns: {
			source: "Source",
			type: "Type",
			who: "Who",
			why: "Why",
			draft: "Draft",
			useful: "Useful?",
			reason: "Reason",
			done: "Done?",
		},
		doIt: "approve",
	}));
	const sheets = await Promise.all(
		sources.map((source) =>
			rpc("osWorkspaces/outputs/create", {
				workspaceId,
				kind: "sheet",
				title: `${source.cardSheetPrefix}today`,
				content: {
					kind: "sheet",
					columns: [
						"Type",
						"Source",
						"Who",
						"Why",
						"Draft",
						"Useful?",
						"Reason",
						"Done?",
					],
					rows: [
						[
							"opportunity",
							`https://example.com/${source.label.toLowerCase()}`,
							"Morgan Example",
							`Review the fictional ${source.label.toLowerCase()} opportunity.`,
							"A fictional draft for review.",
							"",
							"",
							"",
						],
					],
				},
			}),
		),
	);
	const installed = [];
	for (const role of ["feed", "deck"] as const) {
		const { gadget } = await rpc("osWorkspaces/gadgets/create", {
			workspaceId,
			name: `Test ${role} ${Date.now()}`,
		});
		const config =
			role === "feed"
				? {
						version: 1,
						scope: "organization",
						projects: [{ id: projectId, label: "Opportunities" }],
						factorySources: sources.map((source) => ({ projectId, source })),
					}
				: {
						version: 1,
						dailyAttentionBudget: 10,
						batchTimesUtc: ["00:00"],
						factorySources: sources,
					};
		const { gadget: current, revision } = await rpc(
			"osWorkspaces/gadgets/revise",
			{
				workspaceId,
				gadgetId: gadget.id,
				manifest: {
					entry:
						role === "feed"
							? "tedix:app/activity-feed"
							: "tedix:app/decision-deck",
					navigation: { work: role, workDefault: role === "feed" },
					capabilities: [],
					config,
				},
			},
		);
		installed.push({ gadget: current, currentRevision: revision });
	}
	const { gadget: browseGadget } = await rpc("osWorkspaces/gadgets/create", {
		workspaceId,
		name: `Test read-only review ${stamp}`,
	});
	await rpc("osWorkspaces/gadgets/revise", {
		workspaceId,
		gadgetId: browseGadget.id,
		manifest: {
			entry: "tedix:app/card-review",
			capabilities: [],
			config: { version: 1, sources },
		},
	});
	const native = WorkInteractionInboxRowSchema.parse({
		request: {
			id: "33333333-3333-4333-8333-333333333333",
			orgId: "44444444-4444-4444-8444-444444444444",
			workItemId: null,
			caseId: null,
			projectId: null,
			creatorSessionId: null,
			state: "open",
			// Keep the native ask fresh so age priority does not overtake the opportunities.
			requestedAt: new Date(stamp).toISOString(),
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			metadata: { decisionClass: "opportunity.delivery" },
			subject: "Review the fictional native question.",
			prompt: "Choose a fictional delivery date.",
			kind: "question",
			version: 1,
			creatorType: "user",
			creatorId: "fictional-asker",
			requestedFromType: "user",
			requestedFromId: "dev-operator",
		},
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		workItem: null,
		responseCount: 0,
	});
	let verdictPending = false;
	let rejectNextVerdict = false;
	async function fixture(page: Page) {
		await page.route("**/api/rpc/**", async (route) => {
			const path = new URL(route.request().url()).pathname;
			const json = (value: unknown, status = 200) =>
				route.fulfill({
					status,
					contentType: "application/json",
					body: JSON.stringify({ json: value }),
				});
			if (path.endsWith("/osWorkspaces/outputs/setSheetRange")) {
				if (rejectNextVerdict) {
					rejectNextVerdict = false;
					return json(
						{
							defined: false,
							code: "INTERNAL_SERVER_ERROR",
							message: "Fictional save failed",
						},
						500,
					);
				}
				verdictPending = true;
				await new Promise((resolve) => setTimeout(resolve, 600));
				verdictPending = false;
				return route.continue();
			}
			if (path.endsWith("/osWorkspaces/gadgets/workApps"))
				return json({ items: installed, truncated: false });
			const url = new URL(route.request().url());
			const input =
				route.request().method() === "GET"
					? (JSON.parse(url.searchParams.get("data") ?? "{}").json ?? {})
					: (route.request().postDataJSON()?.json ?? {});
			if (path.endsWith("/attention/getDeckCard")) {
				const index = sheets.findIndex(
					({ output }) => input.cardId === `factory:${output.id}:0`,
				);
				const factory = index >= 0;
				return json(
					DeckCardSchema.parse({
						id: input.cardId,
						kind: factory ? "decision" : "question",
						label: factory ? sources[index]!.label : native.request.subject,
						project: "Opportunities",
						urgency: "later",
						source: "/work",
						score: 0,
						requestedAt: native.request.requestedAt,
						dueAt: null,
						decision: null,
						...(factory
							? {
									factory: {
										outputId: sheets[index]!.output.id,
										sourceIndex: index,
										rowIndex: 0,
										revision: 1,
										draft: "A fictional draft for review.",
										why: "A fictional opportunity is ready.",
										sourceText: "Morgan Example",
									},
								}
							: { interaction: native }),
						presentation: {
							version: 2,
							title: factory
								? `Review the fictional ${sources[index]!.label.toLowerCase()} opportunity?`
								: "Review the fictional native question?",
							context: factory
								? "Morgan's opportunity is ready for review."
								: "Your supplier needs a delivery date.",
							body: factory
								? "Records whether it is useful; sends nothing."
								: "Saves your date for the reply draft; sends nothing.",
							recommendation:
								"Review first because only you know whether this helps.",
						},
					}),
				);
			}
			if (path.endsWith("/workInteractions/listInbox"))
				return json({
					data:
						input.decisionKind || input.states?.includes("resolved")
							? []
							: [native],
					hasMore: false,
					nextCursor: null,
					observedAt: new Date().toISOString(),
				});
			if (path.endsWith("/workInteractions/get"))
				return json({
					...native,
					responses: { data: [], hasMore: false, nextCursor: null },
				});
			if (path.endsWith("/tediApprovals/list"))
				return json({
					data: [],
					pagination: { limit: 50, offset: 0, total: 0, hasMore: false },
				});
			if (path.endsWith("/userProfile/getMine"))
				return json({ id: "dev-operator" });
			if (path.endsWith("/learningFeedback/model"))
				return json(
					learnDecisions({
						organizationId: "fictional",
						personId: "dev-operator",
						events: [],
						now: new Date(),
					}),
				);
			if (path.endsWith("/learningFeedback/listInteractions"))
				return json({ events: [] });
			if (path.endsWith("/learningFeedback/recordDeckRoutings"))
				return json({ recorded: 0 });
			if (path.endsWith("/learningFeedback/recordInteraction"))
				return json({ event: { id: crypto.randomUUID() } });
			if (path.endsWith("/learningFeedback/recordExposure"))
				return json({ id: crypto.randomUUID() });
			if (path.endsWith("/learningFeedback/correct")) return json({});
			if (
				[
					"/workApprovals/listInbox",
					"/workItems/listActivity",
					"/workItems/listAttemptProjection",
				].some((suffix) => path.endsWith(suffix))
			)
				return json({
					data: [],
					events: [],
					hasMore: false,
					nextCursor: null,
					observedAt: new Date().toISOString(),
				});
			if (path.endsWith("/externalAgentIdentity/listPrincipals"))
				return json([]);
			return route.continue();
		});
	}
	// Step: browse read-only, decide and reopen a card, then find it in Activity and the Deck.
	{
		const width = 390;
		const theme = "light";
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			colorScheme: theme,
		});
		await page.addInitScript((mode) => {
			localStorage.setItem("tedix-os-theme", mode);
		}, theme);
		await fixture(page);
		const screenshots = process.env.SOCIAL_CARDS_SCREENSHOTS;
		if (screenshots) await mkdir(screenshots, { recursive: true });
		// Baseline revisions: browsing must not add any.
		const revisions = await Promise.all(
			sheets.map(
				async (sheet) =>
					(
						await rpc("osWorkspaces/outputs/get", {
							outputId: sheet.output.id,
						})
					).currentRevision.revision,
			),
		);
		const decisionWrites: string[] = [];
		page.on("request", (request) => {
			if (
				/\/(?:osWorkspaces\/outputs\/setSheetRange|learningFeedback\/(?:recordInteraction|correct)|attention\/decideDeckCard|skills\/run)/.test(
					request.url(),
				)
			)
				decisionWrites.push(request.url());
		});
		await page.goto(
			`${origin}/workspace/${workspaceId}?workpiece=${encodeURIComponent(`gadget:${browseGadget.id}`)}&pane=workpiece`,
		);
		const review = page.locator("[data-card-review]");
		const overview = review.getByRole("button", {
			name: /See every open card:/,
		});
		await overview.waitFor();
		assert.equal(
			await overview.textContent(),
			"2 waiting · 0 decided · 2 total",
		);
		await overview.click();
		const waiting = review.locator("[data-card-review-waiting]");
		await waiting.waitFor();
		assert.equal(
			await waiting.getByRole("button").count(),
			4,
			"Back, read-only inspector and both open cards",
		);
		for (const shortcut of [
			"ArrowRight",
			"ArrowLeft",
			"u",
			"n",
			"d",
			"s",
			"k",
			"1",
			"z",
		])
			await review.press(shortcut);
		assert(
			await waiting.isVisible(),
			"decision shortcuts leave the overview open",
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			"read-only overview fits the phone",
		);
		if (screenshots)
			await page.screenshot({
				path: `${screenshots}/card-review-waiting-${width}-${theme}.png`,
				fullPage: true,
			});
		await waiting
			.getByRole("button", { name: "Inspect all cards", exact: true })
			.click();
		const inspector = review.getByRole("region", {
			name: "Inspect all cards",
			exact: true,
		});
		await inspector
			.getByRole("button")
			.filter({ hasText: /Social/ })
			.click();
		await inspector.getByRole("definition").first().waitFor();
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			"read-only details fit the viewport",
		);
		if (screenshots)
			await page.screenshot({
				path: `${screenshots}/card-review-details-${width}-${theme}.png`,
				fullPage: true,
			});
		for (const shortcut of [
			"ArrowRight",
			"ArrowLeft",
			"u",
			"n",
			"d",
			"s",
			"k",
			"1",
			"z",
		])
			await review.press(shortcut);
		assert.equal(
			await inspector.getByRole("button").count(),
			1,
			"details expose only local Back navigation",
		);
		await inspector
			.getByRole("button", { name: "Back to all cards", exact: true })
			.click();
		await inspector
			.getByRole("button", { name: "Back to waiting", exact: true })
			.click();
		await waiting
			.getByRole("button")
			.filter({ hasText: /Social/ })
			.click();
		await review.locator("[data-card-review-card]").waitFor();
		assert.equal(
			decisionWrites.length,
			0,
			"surveying and opening a card records no decision, skip, action or sheet write",
		);
		for (const [index, sheet] of sheets.entries()) {
			const unchanged = await rpc("osWorkspaces/outputs/get", {
				outputId: sheet.output.id,
			});
			assert.equal(
				unchanged.currentRevision.revision,
				revisions[index],
				"browsing preserves source revision",
			);
		}
		// Filter to Social, decide its only card, then reopen it from the
		// caught-up history so the later steps still find it open.
		await review.getByRole("button", { name: "Social", exact: true }).click();
		await review.getByRole("button", { name: "Useful", exact: true }).click();
		const decided = review.locator("[data-card-review-decided]");
		await decided.waitFor();
		assert.match(
			(await review.locator("[data-card-review-filtered]").textContent()) ?? "",
			/Showing only Social cards\. 1 more open card is filtered out\./,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			"caught-up history fits the phone",
		);
		if (screenshots)
			await page.screenshot({
				path: `${screenshots}/card-review-caught-up-${width}-${theme}.png`,
				fullPage: true,
			});
		const reopened = page.waitForResponse((response) =>
			response.url().includes("/osWorkspaces/outputs/setSheetRange"),
		);
		await decided.getByRole("button", { name: /^Reopen:/ }).click();
		await reopened;
		await review.locator("[data-card-review-card]").waitFor();
		await openAppActivity(page);
		await page
			.getByRole("link", {
				name: /Review the fictional social opportunity/,
			})
			.waitFor();
		const factoryRow = page.getByRole("article").filter({
			has: page.getByRole("link", {
				name: /Review the fictional social opportunity/,
			}),
		});
		assert(
			await factoryRow
				.locator(".ft-byline")
				.getByText("Opportunities", { exact: true })
				.isVisible(),
			"factory Activity names its project on the meta line",
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			"Feed fits the phone",
		);
		if (screenshots) {
			await mkdir(screenshots, { recursive: true });
			await page.screenshot({
				path: `${screenshots}/social-cards-feed-${width}-${theme}.png`,
				fullPage: true,
			});
		}
		// Open the ordinary batch, without a factory deep link.
		await openDeckCard(page, /Review the fictional (inbox|social) opportunity/);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			"Deck fits the phone",
		);
		if (screenshots)
			await page.screenshot({
				path: `${screenshots}/social-cards-deck-${width}-${theme}.png`,
				fullPage: true,
			});
		await page.close();
	}
	// Step: a Deck verdict persists in the sheet; a failed one changes nothing.
	const page = await browser.newPage();
	await fixture(page);
	await openAppActivity(page);
	await page
		.getByRole("link", {
			name: /Review the fictional social opportunity/,
		})
		.click();
	await page
		.getByRole("region", {
			name: /Review the fictional social opportunity/,
		})
		.waitFor();
	const savedResponse = page.waitForResponse((response) =>
		response.url().includes("/osWorkspaces/outputs/setSheetRange"),
	);
	await page.getByRole("button", { name: "Useful", exact: true }).click();
	await page
		.getByRole("region", {
			name: /Review the fictional inbox opportunity/,
		})
		.waitFor();
	// The Deck shows the next card without waiting for the save (f9b1c48c4f).
	assert(
		verdictPending,
		"the next factory card is visible before the previous verdict finishes saving",
	);
	await savedResponse;
	const saved = await rpc("osWorkspaces/outputs/get", {
		outputId: sheets[1].output.id,
	});
	assert.equal(
		saved.currentRevision.content.rows[0][
			saved.currentRevision.content.columns.indexOf("Useful?")
		],
		"yes",
		"Deck verdict persists in Social's original row",
	);
	assert.equal(
		saved.currentRevision.content.rows[0][
			saved.currentRevision.content.columns.indexOf("Done?")
		],
		"",
		"Useful does not authorize an action",
	);
	await openAppActivity(page);
	await page
		.getByRole("link", {
			name: /Review the fictional inbox opportunity/,
		})
		.waitFor();
	assert.equal(
		await page
			.locator(
				`[data-focus-row="factory:${sheets[1].output.id}:0"] .ft-chip-link`,
			)
			.count(),
		0,
		"decided Social row leaves Feed's needs-you links",
	);
	await openDeckCard(page, /Review the fictional inbox opportunity/);
	rejectNextVerdict = true;
	await page.getByRole("button", { name: "Useful", exact: true }).click();
	await page
		.getByText("The verdict was not saved", { exact: true })
		.first()
		.waitFor();
	await page
		.getByRole("region", { name: /Review the fictional inbox opportunity/ })
		.waitFor();
	const unchanged = await rpc("osWorkspaces/outputs/get", {
		outputId: sheets[0].output.id,
	});
	assert.equal(
		unchanged.currentRevision.content.rows[0][
			unchanged.currentRevision.content.columns.indexOf("Useful?")
		],
		"",
		"a failed verdict restores the factory card without changing its cells",
	);

	await page.close();
	console.log(
		"Social/Inbox card review, Feed, ordinary Deck batch, deep link and verdict readback passed.",
	);
} finally {
	try {
		await browser?.close();
	} finally {
		await server?.stop();
	}
}
